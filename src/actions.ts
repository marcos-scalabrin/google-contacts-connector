/**
 * As mudanças, com proteção. Tudo que altera um contato passa por aqui:
 * cópia antes, gravação uma de cada vez, conferência depois.
 */
import type { Change, Saved } from "./backup.ts";
import { UNCONFIRMED, reviewer, undoCreation, undoEdits, whatToRestore } from "./batch.ts";
import { undoPhoto } from "./change-photo.ts";
import { sameList } from "./compare.ts";
import {
	createContact,
	deleteContact,
	groupOf,
	identity,
	items,
	nameOf,
	pick,
	readContact,
	readContacts,
	recentContacts,
	writableItems,
	writeFields,
} from "./contact.ts";
import { type Edit, editFields } from "./edit.ts";
import { GoogleError, UserError, messageOf } from "./errors.ts";
import * as labels from "./labels.ts";
import { acceptsMembers, planMerge } from "./merge.ts";
import { FIELDS, type Fields, type Item, type Person } from "./people-api.ts";
import { photoUrl, removePhoto, setPhoto } from "./photo.ts";
import { type RuleSet, sameRules } from "./rules.ts";
import { type Context, arrived, arrivedExactly, copy, deletion, fieldsOf, follow, guarded, pause, reread, version } from "./safe.ts";

export type { Context } from "./safe.ts";

/* ---------- Editar ---------- */

async function write(ctx: Context, current: Person, fields: Fields, summary: string) {
	const { change, result } = await guarded(
		ctx,
		summary,
		{
			kind: "edit",
			contact: current.resourceName,
			contact_id: identity(current).id,
			before: pick(current, fieldsOf(fields)),
			after: fields,
		},
		() => writeFields(ctx.api, current, fields),
	);
	await follow(ctx, change, result);
	return { change, after: result };
}

export async function editContact(ctx: Context, name: string, edit: Edit) {
	const before = await readContact(ctx.api, name);
	const fields = editFields(before, edit);
	const { change, after } = await write(ctx, before, fields, `Editar ${nameOf(before)}`);
	const [{ now, good }, look] = await Promise.all([
		reread(() => readContact(ctx.api, after.resourceName), (person) => arrivedExactly(person, fields)),
		reviewer(ctx),
	]);
	return { before, after: now ?? after, change, confirmed: good, warnings: [...(good ? [] : [UNCONFIRMED]), ...look(now ?? after, before)] };
}

/* ---------- Apagar ---------- */

export async function previewDelete(ctx: Context, name: string) {
	const copied = await copy(await readContact(ctx.api, name));
	return { ...copied, token: await ctx.confirmer.issue(deletion(copied), Date.now()) };
}

export async function confirmDelete(ctx: Context, name: string, token: string) {
	ctx.confirmer.timeOf(token); // código malformado nem chega a chamar o Google
	const copied = await copy(await readContact(ctx.api, name));
	await ctx.confirmer.check(token, deletion(copied));
	const { person, photo } = copied;
	const { change } = await guarded(
		ctx,
		`Apagar ${nameOf(person)}`,
		{ kind: "delete", deleted: [{ person, photo }] },
		() => deleteContact(ctx.api, person.resourceName),
	);
	return { person, change };
}

/* ---------- Juntar ---------- */

async function prepareMerge(ctx: Context, keepName: string, otherNames: string[], at: number) {
	const names = [keepName, ...otherNames];
	const people = await Promise.all(names.map((name) => readContact(ctx.api, name)));
	const ids = people.map((person) => identity(person).id);
	if (new Set(ids).size < ids.length) throw new UserError("O pedido repete o mesmo contato. Não há o que juntar.");

	const [keep, ...others] = people as [Person, ...Person[]];
	const plan = planMerge(keep, others, new Date(at).toISOString().slice(0, 10));
	const copies = await Promise.all(others.map(copy));
	for (const { person, photo_lost } of copies) {
		if (!photo_lost) continue;
		plan.left_out.push(`foto de ${nameOf(person)}: não consegui baixar, então nem o desfazer traz de volta`);
		if (plan.photo_from === person.resourceName) plan.photo_from = undefined;
	}
	const donor = copies.find((c) => c.person.resourceName === plan.photo_from);
	if (donor) plan.added.push(`foto de ${nameOf(donor.person)}`);
	return { keep, others, copies, plan, photo: donor?.photo, operation: ["merge", people.map(version), inOrder(plan)] };
}

/** O Google não garante a ordem dos itens, então a assinatura não pode depender dela. */
function inOrder(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((v) => JSON.stringify(inOrder(v))).sort();
	if (typeof value !== "object" || value === null) return value;
	return Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, inOrder(v)]).sort(([a], [b]) => (a! < b! ? -1 : 1));
}

export async function previewMerge(ctx: Context, keepName: string, otherNames: string[]) {
	const at = Date.now();
	const { keep, others, plan, operation } = await prepareMerge(ctx, keepName, otherNames, at);
	const result: Person = { ...keep, ...plan.fields };
	return { keep, others, plan, result, token: await ctx.confirmer.issue(operation, at) };
}

export type MergeResult = {
	contact: Person;
	change: Change;
	deleted: string[];
	/** duplicados que continuam lá, e por quê */
	kept: { resource_name: string; why: string }[];
};

export async function confirmMerge(ctx: Context, keepName: string, otherNames: string[], token: string): Promise<MergeResult> {
	const at = ctx.confirmer.timeOf(token);
	const { keep, others, copies, plan, photo, operation } = await prepareMerge(ctx, keepName, otherNames, at);
	await ctx.confirmer.check(token, operation);

	// 1. Grava tudo no contato que fica.
	const keepId = identity(keep).id;
	const fields = fieldsOf(plan.fields);
	const { change, result: written } = await guarded(
		ctx,
		`Juntar ${others.map(nameOf).join(", ")} em ${nameOf(keep)}`,
		{
			kind: "merge",
			contact: keep.resourceName,
			contact_id: keepId,
			before: pick(keep, fields),
			after: plan.fields,
			deleted: copies.map(({ person, photo }) => ({ person, photo })),
		},
		async () => (fields.length ? writeFields(ctx.api, keep, plan.fields) : keep),
	);
	await follow(ctx, change, written);
	const name = written.resourceName;
	const stop = (why: string): MergeResult => ({
		contact: written,
		change,
		deleted: [],
		kept: others.map((o) => ({ resource_name: o.resourceName, why })),
	});
	if (photo) {
		try {
			await setPhoto(ctx.api, name, photo);
		} catch (err) {
			return stop(`o Google não aceitou a foto (${messageOf(err)}), então parei antes de apagar`);
		}
	}

	// 2. Relê e confere. Sem prova de que tudo chegou, ninguém é apagado.
	const contact = await confirmArrival(ctx, name, keepId, plan.fields, !!photo).catch(() => undefined);
	if (!contact) return stop("não consegui confirmar que os dados chegaram, então parei antes de apagar");

	// 3. Apaga um de cada vez, conferindo cada um na hora.
	const result: MergeResult = { contact, change, deleted: [], kept: [] };
	for (const other of others) {
		const why = await deleteUnchanged(ctx, other, keepId);
		if (why) result.kept.push({ resource_name: other.resourceName, why });
		else result.deleted.push(other.resourceName);
	}
	if (photo && change.kind === "merge") {
		change.photo_url = photoUrl(contact);
		await pause(1100); // o KV aceita uma gravação por segundo na mesma chave
		await ctx.backups.update(change).catch(() => {});
	}
	return result;
}

async function confirmArrival(ctx: Context, name: string, id: string, fields: Fields, photo: boolean) {
	const { now, good } = await reread(
		() => readContact(ctx.api, name),
		(person) => identity(person).id === id && arrived(person, fields) && (!photo || !!photoUrl(person)),
	);
	return good ? now : undefined;
}

/** Apaga o duplicado se ele ainda é exatamente o que foi lido. Devolve o motivo se não apagou. */
async function deleteUnchanged(ctx: Context, other: Person, keepId: string): Promise<string | undefined> {
	try {
		const before = identity(other);
		const now = identity(await readContact(ctx.api, other.resourceName));
		// Com o mesmo e-mail, o Google pode passar a apontar os dois endereços para uma pessoa só.
		if (now.id === keepId || now.id !== before.id) return "este endereço passou a apontar para outro contato";
		if (now.etag !== before.etag) return "ele mudou durante a junção";
		await deleteContact(ctx.api, other.resourceName);
		return undefined;
	} catch (err) {
		return messageOf(err);
	}
}

/* ---------- Marcadores ---------- */

export async function renameLabel(ctx: Context, wanted: string, name: string) {
	const label = await labels.findLabel(ctx.api, wanted);
	if (!labels.isOwn(label)) throw new UserError("Este grupo é do próprio Google e não muda de nome.");
	const { change, result } = await guarded(
		ctx,
		`Renomear o marcador ${label.name} para ${name}`,
		{ kind: "rename_label", label: label.resourceName, before: label.name, after: name },
		() => labels.renameLabel(ctx.api, label, name),
	);
	return { change, label: result };
}

export async function changeLabelMembers(ctx: Context, wanted: string, add: string[], remove: string[]) {
	if (add.some((name) => remove.includes(name))) throw new UserError("O mesmo contato está para entrar e para sair.");
	const label = await labels.findLabel(ctx.api, wanted);
	if (label.resourceName === labels.MY_CONTACTS) throw new UserError("Este é o grupo de todos os contatos salvos. Para tirar alguém, apague o contato.");
	if (!acceptsMembers(label.resourceName)) throw new UserError("Neste grupo antigo do Google quem sai não volta, então não mexo nele. Faça isso em contacts.google.com.");

	const members = new Set(await labels.membersOf(ctx.api, label));
	const added = [...new Set(add)].filter((name) => !members.has(name));
	const removed = [...new Set(remove)].filter((name) => members.has(name));
	if (!added.length && !removed.length) return { label, added, removed, missing: [], stuck: [] };

	const { change, result } = await guarded(
		ctx,
		`Marcador ${label.name}: entram ${added.length}, saem ${removed.length}`,
		{ kind: "label_members", label: label.resourceName, added, removed },
		() => labels.changeMembers(ctx.api, label.resourceName, added, removed),
	);
	const missing = result.notFoundResourceNames ?? [];
	const stuck = result.canNotRemoveLastContactGroupResourceNames ?? [];
	return {
		label,
		change,
		added: added.filter((name) => !missing.includes(name)),
		removed: removed.filter((name) => !missing.includes(name) && !stuck.includes(name)),
		missing,
		stuck,
	};
}

async function prepareLabelDeletion(ctx: Context, wanted: string) {
	const label = await labels.findLabel(ctx.api, wanted);
	if (!labels.isOwn(label)) throw new UserError("Este grupo é do próprio Google e não pode ser apagado.");
	const members = await labels.membersOf(ctx.api, label);

	// A documentação não diz o que o Google faz com um contato que fica sem grupo nenhum.
	// Quem só tem este marcador vai antes para Meus contatos.
	const mine = members.length ? (await labels.allLabels(ctx.api)).find((l) => l.resourceName === labels.MY_CONTACTS) : undefined;
	const safe = new Set(mine ? await labels.membersOf(ctx.api, mine) : []);
	const alone = await labels.onlyIn(ctx.api, label.resourceName, members.filter((name) => !safe.has(name)));

	const operation = ["delete_label", label.resourceName, label.name, [...members].sort(), [...alone].sort()];
	return { label, members, alone, operation };
}

export async function previewLabelDeletion(ctx: Context, wanted: string) {
	const { operation, ...preview } = await prepareLabelDeletion(ctx, wanted);
	return { ...preview, token: await ctx.confirmer.issue(operation, Date.now()) };
}

/** Apaga o marcador. Os contatos dele ficam todos. */
export async function confirmLabelDeletion(ctx: Context, wanted: string, token: string) {
	ctx.confirmer.timeOf(token);
	const { label, members, alone, operation } = await prepareLabelDeletion(ctx, wanted);
	await ctx.confirmer.check(token, operation);
	const { change } = await guarded(
		ctx,
		`Apagar o marcador ${label.name} (${members.length} contatos ficam)`,
		{ kind: "delete_label", label: label.resourceName, name: label.name, members, rescued: alone },
		async () => {
			if (alone.length) {
				await labels.addMembers(ctx.api, labels.MY_CONTACTS, alone);
				// Sem prova de que todos têm outro grupo, o marcador fica.
				const loose = await labels.onlyIn(ctx.api, label.resourceName, alone);
				if (loose.length) {
					throw new UserError(`${loose.length} contato(s) ainda só têm este marcador, então não o apaguei. Tente de novo em um minuto.`);
				}
			}
			await labels.deleteLabel(ctx.api, label.resourceName);
		},
	);
	return { label, members, alone, change };
}

/* ---------- Padrão de cadastro ---------- */

/** A marca muda a cada gravação: um código usado não vale de novo, nem depois de desfazer. */
const ruleOperation = (stamp: string, after: RuleSet | undefined) => ["rules", stamp, after ?? null];

/** Sem `after`, volta ao exemplo que vem com o conector. */
export async function previewRules(ctx: Context, after: RuleSet | undefined) {
	const { rules: before, unreadable, stamp } = await ctx.rules.state();
	if (!unreadable && sameRules(before, after)) throw new UserError("O padrão já é este. Não há o que mudar.");
	return { before, unreadable, token: await ctx.confirmer.issue(ruleOperation(stamp, after), Date.now()) };
}

export async function confirmRules(ctx: Context, after: RuleSet | undefined, token: string) {
	ctx.confirmer.timeOf(token);
	const { rules: before, stamp } = await ctx.rules.state();
	await ctx.confirmer.check(token, ruleOperation(stamp, after), "esta mudança no padrão");
	return writeRules(ctx, before, after, after ? "Mudar o padrão de cadastro" : "Tirar o padrão de cadastro");
}

async function writeRules(ctx: Context, before: RuleSet | undefined, after: RuleSet | undefined, summary: string): Promise<Change> {
	const { change } = await guarded(ctx, summary, { kind: "rules", before, after }, () => ctx.rules.save(after));
	return change;
}

/* ---------- Desfazer ---------- */

export type UndoResult = { change: Change; restored: string[]; notes: string[]; redo?: string };

/** `force` volta mesmo que o contato tenha mudado de novo depois. */
export async function undo(ctx: Context, id: string, force: boolean): Promise<UndoResult> {
	const change = await ctx.backups.get(id);
	if (change.undone) throw new UserError("Esta mudança já foi desfeita.");
	const result: UndoResult = { change, restored: [], notes: [] };

	switch (change.kind) {
		case "create":
			result.redo = await undoCreation(ctx, change.created, force, result.notes);
			break;
		case "edit_many":
			result.redo = await undoEdits(ctx, change.edited, change.summary, force, result.notes);
			break;
		case "photo":
			result.redo = await undoPhoto(ctx, change, force);
			break;
		case "rules": {
			const { rules: now, unreadable } = await ctx.rules.state();
			if ((unreadable || !sameRules(now, change.after)) && !force) {
				throw new UserError("O padrão de cadastro mudou de novo depois. Não desfiz nada. Para voltar ao de antes assim mesmo, use force.");
			}
			result.redo = (await writeRules(ctx, now, change.before, `Desfazer: ${change.summary}`)).id;
			break;
		}
		case "rename_label": {
			const label = await labels.findLabel(ctx.api, change.label);
			if (label.name !== change.after && !force) {
				throw new UserError(`O marcador agora se chama "${label.name}". Para voltar a "${change.before}" assim mesmo, use force.`);
			}
			result.redo = (await renameLabel(ctx, change.label, change.before)).change.id;
			break;
		}
		case "label_members": {
			const back = await changeLabelMembers(ctx, change.label, change.removed, change.added);
			result.redo = back.change?.id;
			if (back.missing.length) result.notes.push(`${back.missing.length} contato(s) não existem mais.`);
			break;
		}
		case "delete_label":
			await restoreLabel(ctx, change, force, result.notes);
			break;
		case "edit":
			result.redo = await restoreFields(ctx, change, force, result.notes);
			break;
		case "merge":
			await undoMerge(ctx, change, force, result);
			break;
		case "delete":
			await restoreDeleted(ctx, change, result);
			break;
		default:
			// Quem voltou para uma versão antiga do conector tem cópias que ela não conhece.
			change satisfies never;
			throw new UserError("Esta mudança foi feita por uma versão mais nova do conector, que esta não sabe desfazer. Não alterei nada.");
	}

	await ctx.backups.update({ ...change, undone: true }).catch(() => {
		result.notes.push("Não consegui marcar a mudança como desfeita: não repita o desfazer dela.");
	});
	return result;
}

/** O marcador volta com o mesmo nome e as mesmas pessoas, mas com endereço novo. */
async function restoreLabel(ctx: Context, change: Extract<Change, { kind: "delete_label" }>, force: boolean, notes: string[]) {
	const { name, members, rescued } = change;
	const all = await labels.allLabels(ctx.api);
	if (all.some((l) => l.resourceName === change.label)) {
		notes.push(`O marcador ${name} ainda existe, não precisei recriar.`);
		await leaveMyContacts(ctx, rescued, notes);
		return;
	}
	const namesake = all.find((l) => labels.isOwn(l) && l.name === name);
	if (namesake && !force && !change.attempted) {
		throw new UserError(`Já existe outro marcador "${name}". Não desfiz nada. Para pôr as pessoas nele assim mesmo, use force.`);
	}
	try {
		const { resourceName } = namesake ?? (await labels.createLabel(ctx.api, name));
		const missing = await labels.addMembers(ctx.api, resourceName, members);
		if (missing.length) notes.push(`${missing.length} contato(s) não existem mais ou mudaram de endereço.`);
		await leaveMyContacts(ctx, rescued.filter((r) => !missing.includes(r)), notes);
	} catch (err) {
		// Pôr quem já está não muda nada, então repetir continua sem risco.
		const noted = await ctx.backups.update({ ...change, attempted: true }).then(() => true, () => false);
		const next = noted ? "Pode repetir o desfazer, que ele continua daqui." : "Para continuar, repita com force.";
		throw new UserError(`O marcador ${name} não voltou inteiro: ${messageOf(err)}. ${next}`);
	}
}

/** Tira de Meus contatos quem só entrou lá por causa da exclusão. O Google não deixa ninguém sair do último grupo. */
async function leaveMyContacts(ctx: Context, names: string[], notes: string[]) {
	await labels.removeMembers(ctx.api, labels.MY_CONTACTS, names).catch(() => {
		notes.push(`${names.length} contato(s) continuam também em Meus contatos.`);
	});
}

/**
 * Primeiro recria os apagados, só depois tira os dados deles do contato que
 * ficou. Se o Google recusar alguém, os dados continuam à vista em algum lugar.
 */
async function undoMerge(ctx: Context, change: Extract<Change, { kind: "merge" }>, force: boolean, result: UndoResult) {
	try {
		await planRestore(ctx, change, force);
	} catch (err) {
		// O contato que ficou pode ter sumido depois. Os duplicados voltam mesmo assim.
		if (!isGone(err)) throw err;
		result.notes.push("O contato que recebeu os dados não existe mais neste endereço, então só recriei os que tinham sido apagados.");
		await restoreDeleted(ctx, change, result);
		return;
	}
	const progress = await restoreDeleted(ctx, change, result);
	const next = await noteProgress(ctx, { ...change, ...progress }); // antes de limpar: se cair aqui, ninguém volta em dobro
	try {
		result.redo = await restoreFields(ctx, change, force, result.notes);
	} catch (err) {
		throw new UserError(`Os apagados voltaram, mas o contato que ficou ainda tem os dados deles: ${messageOf(err)} ${next}`);
	}
}

class Gone extends UserError {}
const isGone = (err: unknown) => err instanceof Gone || (err instanceof GoogleError && err.status === 404);

/** O que precisa voltar no contato. Só lê: recusa se ele mudou depois. */
async function planRestore(ctx: Context, change: Extract<Change, { kind: "edit" | "merge" }>, force: boolean) {
	const now = await readContact(ctx.api, change.contact);
	if (identity(now).id !== change.contact_id) throw new Gone("Este endereço hoje é de outro contato. Não desfiz nada.");

	const { back, changed: touched } = whatToRestore(now, change);
	if (touched.length && !force) {
		throw new UserError(
			`O contato mudou de novo depois (${touched.join(", ")}). Não desfiz nada. Para voltar assim mesmo e perder a mudança mais nova, use force.`,
		);
	}
	return { now, back };
}

async function restoreFields(
	ctx: Context,
	change: Extract<Change, { kind: "edit" | "merge" }>,
	force: boolean,
	notes: string[],
): Promise<string | undefined> {
	const { now, back } = await planRestore(ctx, change, force);
	if (back.memberships) {
		const still = new Set(items(now, "memberships").map(groupOf));
		const usable = await usableLabels(lookups(ctx, 0), back.memberships, still);
		if (usable.length < back.memberships.length) notes.push(`${nameOf(now)}: um marcador de antes não existe mais.`);
		// Um contato salvo precisa estar em ao menos um grupo.
		if (usable.length) back.memberships = usable;
		else delete back.memberships;
	}

	let name = now.resourceName;
	let redo: string | undefined;
	if (fieldsOf(back).length) {
		const written = await write(ctx, now, back, `Desfazer: ${change.summary}`);
		name = written.after.resourceName;
		redo = written.change.id;
	}
	if (change.kind === "merge" && change.photo_url) {
		// Só tira a foto que a junção trouxe. Se já é outra, fica.
		const removed = photoUrl(now) === change.photo_url && (await removePhoto(ctx.api, name).then(() => true, () => false));
		if (!removed && photoUrl(now)) notes.push(`${nameOf(now)}: a foto atual ficou como está.`);
	}
	return redo;
}

/** Marcadores que ainda existem e aceitam gente, ou em que o contato já está. */
async function usableLabels(google: Lookups, memberships: Item[], already = new Set<string | undefined>()): Promise<Item[]> {
	const existing = await google.groups();
	return memberships.filter((m) => {
		const group = groupOf(m) ?? "";
		return existing.has(group) && (already.has(group) || acceptsMembers(group));
	});
}

/** Anota até onde foi: repetir o desfazer continua daqui, sem criar ninguém em dobro. */
async function noteProgress(ctx: Context, change: Change): Promise<string> {
	return ctx.backups.update(change).then(
		() => "Pode repetir o desfazer, que ele continua daqui.",
		() => "Não consegui anotar até onde fui: antes de repetir, veja em contacts.google.com quem já voltou.",
	);
}

type Progress = { restored: string[]; recreated: string[] };

/** Recria quem falta e devolve quem já voltou. */
async function restoreDeleted(ctx: Context, change: Extract<Change, { kind: "delete" | "merge" }>, result: UndoResult): Promise<Progress> {
	const retry = !!change.restored;
	const done = [...(change.restored ?? [])];
	const recreated = [...(change.recreated ?? [])];
	// Podem ser iguais a um apagado, mas não são ele: quem ficou na junção e quem a exclusão não apagou.
	const others = new Set([...(change.kind === "merge" ? [change.contact_id] : (change.spared ?? [])), ...recreated]);
	const failed: string[] = [];
	const refused: string[] = [];
	if (!retry) await ctx.backups.start({ ...change, restored: [] });
	const pending = change.deleted.filter(({ person }) => !done.includes(person.resourceName));
	// Todos, e não só os que faltam: quem ainda existe também pode ser igual a um que não voltou.
	const alive = await stillThere(ctx, change.deleted);
	for (const { person } of change.deleted) if (alive.has(person.resourceName)) others.add(idOf(person));
	const google = lookups(ctx, pending.length);
	for (const saved of pending) {
		const { person } = saved;
		try {
			if (alive.has(person.resourceName)) result.notes.push(`${nameOf(person)} ainda existe, não precisei recriar.`);
			else {
				const { name, id } = await recreate(ctx, google, saved, retry ? others : undefined, result.notes);
				result.restored.push(name);
				recreated.push(id);
				others.add(id);
			}
			done.push(person.resourceName);
		} catch (err) {
			failed.push(`${nameOf(person)} falhou: ${messageOf(err)}.`);
			// Dado recusado é problema deste contato: os outros ainda podem voltar. O resto (rede, cota) pararia todos.
			if (!(err instanceof GoogleError && err.status === 400)) break;
			refused.push(nameOf(person));
		}
	}
	if (!failed.length) return { restored: done, recreated };
	const next = await noteProgress(ctx, { ...change, restored: done, recreated });
	const parts = [`Voltaram ${done.length} de ${change.deleted.length}.`, ...failed];
	if (change.kind === "merge") parts.push("O contato que ficou não foi mexido e ainda tem o que recebeu na junção.");
	if (refused.length) {
		parts.push(
			`O Google não aceitou os dados de ${refused.join(", ")} como estavam. Eles continuam guardados: show_change mostra tudo. ` +
				"Repetir não resolve: recrie em contacts.google.com com o que ela mostra.",
		);
	}
	if (failed.length > refused.length) parts.push(next);
	throw new UserError(parts.join(" "));
}

/** Quais destes contatos ainda existem no mesmo endereço. */
async function stillThere(ctx: Context, saved: Saved[]): Promise<Set<string>> {
	const now = await readContacts(ctx.api, saved.map(({ person }) => person.resourceName));
	return new Set(saved.map((s) => s.person).filter((p) => now.get(p.resourceName)?.metadata?.sources?.some((s) => s.type === "CONTACT" && s.id === idOf(p))).map((p) => p.resourceName));
}

/** O que serve para todos os contatos de um desfazer, buscado uma vez só. */
function lookups(ctx: Context, size: number) {
	let groups: Promise<Set<string>> | undefined;
	let recent: Promise<Person[]> | undefined;
	return {
		groups: () => (groups ??= labels.allLabels(ctx.api).then((all) => new Set(all.map((l) => l.resourceName)))),
		recent: () => (recent ??= recentContacts(ctx.api, 20 + size)),
	};
}
type Lookups = ReturnType<typeof lookups>;

/** O id do contato, sem reclamar se a pessoa reúne mais de um. */
const idOf = (person: Person) => person.metadata?.sources?.find((s) => s.type === "CONTACT")?.id ?? person.resourceName;

/** Um contato recente idêntico a este, fora os que já se sabe que são outros. */
async function recentTwin(google: Lookups, fields: Fields, others: Set<string>): Promise<Person | undefined> {
	const same = (person: Person) =>
		!others.has(idOf(person)) &&
		FIELDS.every((f) => f === "memberships" || sameList(f, writableItems(person, f), fields[f] ?? []));
	return (await google.recent()).find(same);
}

/**
 * O contato volta com todos os dados, mas com endereço novo: o Google não devolve o antigo.
 * `others` só vem numa repetição: são os contatos que não podem ser confundidos com este.
 */
async function recreate(ctx: Context, google: Lookups, { person, photo }: Saved, others: Set<string> | undefined, notes: string[]) {
	const fields: Fields = {};
	for (const field of FIELDS) {
		const list = writableItems(person, field);
		if (list.length) fields[field] = list;
	}
	if (fields.memberships) {
		const usable = await usableLabels(google, fields.memberships);
		const lost = fields.memberships.length - usable.length;
		if (lost) notes.push(`${nameOf(person)}: ${lost} marcador(es) não existem mais ou não aceitam ninguém.`);
		if (usable.length) fields.memberships = usable;
		else delete fields.memberships;
	}

	// Na tentativa anterior a conexão pode ter caído depois de o Google criar o contato.
	const back = (others && (await recentTwin(google, fields, others))) ?? (await createContact(ctx.api, fields));
	const name = back.resourceName;
	if (photo) await setPhoto(ctx.api, name, photo).catch(() => notes.push(`${nameOf(person)}: a foto não voltou.`));
	return { name, id: idOf(back) };
}
