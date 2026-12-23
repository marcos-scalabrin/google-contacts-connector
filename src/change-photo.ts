/** Trocar ou tirar a foto de um contato, com prévia, cópia da antiga e desfazer. */
import type { Change } from "./backup.ts";
import { identity, nameOf, readContact } from "./contact.ts";
import { UserError } from "./errors.ts";
import type { Person } from "./people-api.ts";
import { downloadPhoto, photoUrl, publicPhoto, removePhoto, setPhoto, typedPhoto } from "./photo.ts";
import { type Context, guarded, reread, version } from "./safe.ts";
import { hash } from "./secrets.ts";

/** A foto nova: um endereço num site liberado, o arquivo em base64, ou nada para tirar a atual. */
export type NewPhoto = { url: string } | { base64: string } | undefined;

async function prepare(ctx: Context, name: string, wanted: NewPhoto) {
	const person = await readContact(ctx.api, name);
	const url = photoUrl(person);
	if (!wanted && !url) throw new UserError(`${nameOf(person)} não tem foto própria. Não há o que tirar.`);
	const before = url && (await downloadPhoto(url));
	const photo = !wanted ? undefined : "url" in wanted ? await publicPhoto(wanted.url, ctx.photoSites) : typedPhoto(wanted.base64);
	const lost = !!url && !before;
	return { person, photo, before, lost, operation: ["photo", version(person), photo ? await hash(photo) : "remove", lost] };
}

export async function previewPhoto(ctx: Context, name: string, wanted: NewPhoto) {
	const { operation, ...preview } = await prepare(ctx, name, wanted);
	return { ...preview, token: await ctx.confirmer.issue(operation, Date.now()) };
}

export async function confirmPhoto(ctx: Context, name: string, wanted: NewPhoto, token: string) {
	ctx.confirmer.timeOf(token);
	const { person, photo, before, lost, operation } = await prepare(ctx, name, wanted);
	await ctx.confirmer.check(token, operation, "este contato com esta foto");
	return apply(ctx, person, photo, { before, lost }, `${photo ? "Trocar" : "Tirar"} a foto de ${nameOf(person)}`);
}

async function apply(ctx: Context, person: Person, photo: string | undefined, old: { before?: string; lost: boolean }, summary: string) {
	const name = person.resourceName;
	const had = photoUrl(person);
	const { change } = await guarded(
		ctx,
		summary,
		{ kind: "photo", contact: name, contact_id: identity(person).id, name: nameOf(person), before: old.before, ...(old.lost && { before_lost: true }) },
		() => (photo ? setPhoto(ctx.api, name, photo) : removePhoto(ctx.api, name)),
	);
	const { now, good } = await reread(
		() => readContact(ctx.api, name),
		(p) => (photo ? !!photoUrl(p) && photoUrl(p) !== had : !photoUrl(p)),
	);
	// O endereço da foto nova diz, no desfazer, se alguém trocou de novo.
	const saved = await ctx.backups.update({ ...change, photo_url: now && photoUrl(now) } as Change).then(() => true, () => false);
	return { change, confirmed: good && saved, person: now ?? person };
}

export async function undoPhoto(ctx: Context, change: Extract<Change, { kind: "photo" }>, force: boolean): Promise<string> {
	if (change.before_lost) throw new UserError("A foto antiga não pôde ser copiada antes da troca, então não há como voltar a ela.");
	const now = await readContact(ctx.api, change.contact);
	if (identity(now).id !== change.contact_id) throw new UserError("Este endereço hoje é de outro contato. Não desfiz nada.");
	const url = photoUrl(now);
	if (url !== change.photo_url && !force) {
		throw new UserError("A foto parece ter mudado de novo depois. Não desfiz nada. Para voltar à antiga assim mesmo, use force.");
	}
	if (!url && !change.before) throw new UserError("O contato já está sem foto, como era antes.");
	const before = url && (await downloadPhoto(url));
	const undone = await apply(ctx, now, change.before, { before, lost: !!url && !before }, `Desfazer: ${change.summary}`);
	return undone.change.id;
}
