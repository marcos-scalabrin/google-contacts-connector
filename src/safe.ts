/** O que toda mudança usa: cópia antes, uma gravação de cada vez, conferência depois. */
import type { Backups, Change, Operation, Saved } from "./backup.ts";
import { coversAll } from "./compare.ts";
import type { Confirmer } from "./confirm.ts";
import { identity, items } from "./contact.ts";
import { GoogleError } from "./errors.ts";
import type { Field, Fields, PeopleApi, Person } from "./people-api.ts";
import { downloadPhoto, photoUrl } from "./photo.ts";
import type { Rules } from "./rules.ts";

export type Context = {
	api: PeopleApi;
	account: string;
	email: string;
	/** versão do conector em que a pessoa conectou */
	connectedWith: string | undefined;
	scopes: string[];
	backups: Backups;
	confirmer: Confirmer;
	rules: Rules;
	/** sites de onde quem publicou deixa baixar foto. Vazio: nenhum */
	photoSites: string[];
};

export const fieldsOf = (fields: Fields) => Object.keys(fields) as Field[];
export const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** O Google recusou, então com certeza nada mudou. */
export const wasRefused = (err: unknown) => err instanceof GoogleError && err.refused;

/** Cópia, mudança e, só se o Google recusou, descarte da cópia. */
export async function guarded<T>(ctx: Context, summary: string, operation: Operation, run: () => Promise<T>) {
	const change = await ctx.backups.save(summary, operation);
	try {
		return { change, result: await run() };
	} catch (err) {
		if (wasRefused(err)) await ctx.backups.discard(change.id);
		throw err;
	}
}

/** Um e-mail novo pode ligar o contato a um perfil, e aí o endereço dele muda. A cópia acompanha. */
export async function follow(ctx: Context, change: Change, written: Person) {
	if (!("contact" in change) || !written.resourceName || written.resourceName === change.contact) return;
	change.contact = written.resourceName;
	await pause(1100); // o KV aceita uma gravação por segundo na mesma chave
	await ctx.backups.update(change).catch(() => {});
}

/** Relê até os dados aparecerem: a leitura do Google pode atrasar um ou dois segundos. */
export async function reread<T>(read: () => Promise<T>, good: (now: T) => boolean): Promise<{ now: T | undefined; good: boolean }> {
	let now: T | undefined;
	for (const delay of [0, 1000, 2000]) {
		await pause(delay);
		now = await read().catch(() => now);
		if (now !== undefined && good(now)) return { now, good: true };
	}
	return { now, good: false };
}

/** Tudo o que foi gravado está lá. */
export const arrived = (now: Person, fields: Fields) => fieldsOf(fields).every((f) => coversAll(items(now, f), fields[f] ?? []));
/** E nada além: o que saiu, saiu. */
export const arrivedExactly = (now: Person, fields: Fields) =>
	arrived(now, fields) && fieldsOf(fields).every((f) => items(now, f).length === (fields[f] ?? []).length);

/* ---------- Cópia de um contato inteiro, para apagar ---------- */

export type Copied = Saved & { photo_lost: boolean };

export async function copy(person: Person): Promise<Copied> {
	const url = photoUrl(person);
	const photo = url && (await downloadPhoto(url));
	return { person, photo, photo_lost: !!url && !photo };
}

/** A versão exata de um contato, para prender a confirmação a ela. */
export const version = (person: Person) => {
	const { id, etag } = identity(person);
	return [person.resourceName, id, etag];
};
export const deletion = (c: Copied) => ["delete", version(c.person), c.photo_lost];
