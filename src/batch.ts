/**
 * Vários contatos de uma vez. Um lote é uma mudança só: uma cópia, um change_id,
 * um desfazer. Dentro dele as gravações vão uma por uma, e cada contato tem o seu
 * resultado: um que falha não derruba os outros.
 */
import type { Change, Created, Edited } from "./backup.ts";
import { sameList } from "./compare.ts";
import { createContact, deleteContact, identity, nameOf, pick, readContacts, writableItems, writeFields } from "./contact.ts";
import { allContacts } from "./duplicates.ts";
import { type Edit, type NewContact, editFields, newContactFields } from "./edit.ts";
import { GoogleError, UserError, explain, messageOf } from "./errors.ts";
import { type Match, matches, searchExisting } from "./existing.ts";
import { FIELDS, type Fields, type Person } from "./people-api.ts";
import { review } from "./rules.ts";
import { type Context, type Copied, arrivedExactly, copy, deletion, fieldsOf, reread, wasRefused } from "./safe.ts";

/**
 * O plano grátis da Cloudflare deixa o Worker fazer 50 pedidos para fora por
 * chamada. Apagar com foto gasta dois por contato, mais a leitura.
 */
export const BATCH = 20;
/** Cifrar a cópia de muitas fotos passaria do tempo de processamento do plano grátis. Conta em base64. */
const MAX_PHOTOS = 1_500_000;

export type Outcome = {
	status: "done" | "failed" | "skipped" | "unknown" | "not_tried";
	name: string;
	resource_name?: string;
	why?: string;
	warnings?: string[];
	already_exists?: Match[];
	contact?: Person;
};

const NOT_TRIED = "parei antes deste, por causa do erro anterior";
/** Dado recusado é problema de um contato só. Rede, cota e acesso parariam todos. */
const onlyThis = (err: unknown) => err instanceof UserError || (err instanceof GoogleError && [400, 404, 409].includes(err.status));
const failure = (err: unknown): Pick<Outcome, "status" | "why"> => ({
	status: err instanceof UserError || wasRefused(err) ? "failed" : "unknown",
	why: explain(err),
});
const some = (names: string[]) => (names.length > 3 ? `${names.slice(0, 3).join(", ")} e mais ${names.length - 3}` : names.join(", "));
const total = (n: number) => `${n} contato${n === 1 ? "" : "s"}`;

function noRepeats(names: string[]) {
	if (new Set(names).size < names.length) throw new UserError("O pedido repete o mesmo contato. Não alterei nada.");
}

/** Os avisos do padrão de cadastro. Sem o padrão, a gravação vale do mesmo jeito. */
export async function reviewer(ctx: Context) {
	const rules = await ctx.rules.load().catch((err) => ({ text: "", checks: [], problem: messageOf(err) }));
	return (after: Person, before?: Person) => [
		...review(rules?.checks ?? [], after, before),
		...(rules && "problem" in rules ? [`Não conferi o padrão de cadastro: ${rules.problem}`] : []),
	];
}

export const UNCONFIRMED = "Gravei, mas a releitura ainda não mostrou os dados. Abra o contato daqui a um minuto para conferir.";

/* ---------- Criar ---------- */

export type IfExists = "warn" | "skip" | "ignore";

export async function createMany(ctx: Context, inputs: NewContact[], ifExists: IfExists) {
	const plans = inputs.map((input) => {
		const name = [input.given_name, input.middle_name, input.family_name].filter(Boolean).join(" ") || input.company || input.emails?.[0]?.value || "(sem nome)";
		try {
			return { name, fields: newContactFields(input) };
		} catch (err) {
			return { name, problem: messageOf(err) };
		}
	});
	const usable = plans.flatMap((p) => (p.fields ? [p.fields] : []));
	if (!usable.length) return { outcomes: plans.map((p): Outcome => ({ status: "failed", name: p.name, why: p.problem })), change: undefined };

	// A busca do Google serve para um. Para vários, sai mais barato ler a lista toda uma vez.
	let saved: Person[] | undefined;
	if (ifExists !== "ignore") {
		saved = await (usable.length === 1 ? searchExisting(ctx.api, usable[0]!) : allContacts(ctx.api)).catch(() => undefined);
	}
	const checked = ifExists === "ignore" || !!saved;
	if (!checked && ifExists === "skip") {
		throw new UserError("Não consegui conferir quem já existe, então não criei ninguém. Tente de novo daqui a pouco.");
	}

	const outcomes: Outcome[] = [];
	const created: Created[] = [];
	const written = new Map<string, Fields>();
	let stopped = false;
	for (const { name, fields, problem } of plans) {
		if (!fields) {
			outcomes.push({ status: "failed", name, why: problem });
			continue;
		}
		if (stopped) {
			outcomes.push({ status: "not_tried", name, why: NOT_TRIED });
			continue;
		}
		const found = matches(fields, saved ?? []);
		const already = found.length ? { already_exists: found } : {};
		if (ifExists === "skip" && found[0]?.likely) {
			outcomes.push({ status: "skipped", name, why: "a pessoa parece já existir", ...already });
			continue;
		}
		try {
			const person = await createContact(ctx.api, fields);
			outcomes.push({ status: "done", name: nameOf(person), resource_name: person.resourceName, contact: person, ...already });
			created.push(asCreated(person));
			written.set(person.resourceName, fields);
			saved?.push(person); // o próximo do lote também não pode repetir este
		} catch (err) {
			outcomes.push({ name, ...failure(err), ...already });
			stopped = !onlyThis(err);
		}
	}
	await confirmAll(ctx, outcomes, written);
	const change = await logCreation(ctx, created, outcomes);
	if (!checked) for (const o of outcomes) if (o.status === "done") (o.warnings ??= []).push("Não consegui conferir se a pessoa já existia.");
	return { outcomes, change };
}

function asCreated(person: Person): Created {
	const fields = Object.fromEntries(FIELDS.map((f) => [f, writableItems(person, f)]).filter(([, list]) => list!.length));
	return { contact: person.resourceName, contact_id: identity(person).id, name: nameOf(person), fields };
}

/** Só dá para anotar depois, porque o endereço nasce na criação. Sem a anotação, o contato vale, mas não entra no histórico. */
async function logCreation(ctx: Context, created: Created[], outcomes: Outcome[]): Promise<Change | undefined> {
	if (!created.length) return undefined;
	const summary = created.length === 1 ? `Criar ${created[0]!.name}` : `Criar ${total(created.length)}: ${some(created.map((c) => c.name))}`;
	return ctx.backups.save(summary, { kind: "create", created }).catch(() => {
		for (const o of outcomes) if (o.status === "done") (o.warnings ??= []).push("Não consegui anotar no histórico: para desfazer, apague o contato.");
		return undefined;
	});
}

/** Relê tudo o que foi gravado, de uma vez, e acrescenta os avisos do padrão. */
async function confirmAll(ctx: Context, outcomes: Outcome[], written: Map<string, Fields>, before = new Map<string, Person>()) {
	if (!written.size) return;
	const names = [...written.keys()];
	const [{ now }, look] = await Promise.all([
		reread(
			() => readContacts(ctx.api, names),
			(people) => names.every((name) => people.has(name) && arrivedExactly(people.get(name)!, written.get(name)!)),
		),
		reviewer(ctx),
	]);
	for (const o of outcomes) {
		const fields = o.resource_name && written.get(o.resource_name);
		if (!fields) continue;
		const person = now?.get(o.resource_name!);
		if (person) o.contact = person;
		const warnings = [
			...(person && arrivedExactly(person, fields) ? [] : [UNCONFIRMED]),
			...look(o.contact!, before.get(o.resource_name!)),
		];
		if (warnings.length) o.warnings = [...(o.warnings ?? []), ...warnings];
	}
}

/** Copia alguém de "Outros contatos" para os contatos salvos. A API só leva nome, e-mail e telefone. */
export async function saveOther(ctx: Context, other: string) {
	const person = await ctx.api.send<Person>("POST", `${other}:copyOtherContactToMyContactsGroup`, {}, {
		copyMask: "names,emailAddresses,phoneNumbers",
		readMask: [...FIELDS, "photos", "metadata"].join(","),
		sources: ["READ_SOURCE_TYPE_CONTACT"],
	});
	const created = asCreated(person);
	const outcome: Outcome = { status: "done", name: created.name, resource_name: person.resourceName, contact: person };
	const others = await searchExisting(ctx.api, created.fields).catch(() => undefined);
	if (!others) outcome.warnings = ["Não consegui conferir se a pessoa já existia."];
	const found = matches(created.fields, (others ?? []).filter((p) => p.resourceName !== person.resourceName));
	if (found.length) outcome.already_exists = found;
	const look = await reviewer(ctx);
	outcome.warnings = [...(outcome.warnings ?? []), ...look(person)];
	return { outcome, change: await logCreation(ctx, [created], [outcome]) };
}

/** Desfaz uma criação: apaga, se ninguém mexeu no contato depois. */
export async function undoCreation(ctx: Context, created: Created[], force: boolean, notes: string[]): Promise<string | undefined> {
	const now = await readContacts(ctx.api, created.map((c) => c.contact));
	const still = created.flatMap((c) => {
		const person = now.get(c.contact);
		if (person && identity(person).id === c.contact_id) return [{ person, created: c }];
		notes.push(`${c.name} já não existe.`);
		return [];
	});
	const touched = still.filter(({ person, created: { fields } }) =>
		FIELDS.some((f) => f !== "memberships" && !sameList(f, writableItems(person, f), fields[f] ?? [])),
	);
	if (touched.length && !force) {
		throw new UserError(
			`Mudou depois de criado: ${touched.map((t) => nameOf(t.person)).join(", ")}. Não apaguei ninguém. Para apagar assim mesmo, use force.`,
		);
	}
	if (!still.length) return undefined;
	const copies = await Promise.all(still.map(({ person }) => copy(person)));
	const { change, outcomes } = await deleteCopies(ctx, copies, `Desfazer: criar ${some(still.map((s) => nameOf(s.person)))}`);
	const left = outcomes.filter((o) => o.status !== "done");
	if (left.length) throw new UserError(`Não apaguei ${left.map((o) => `${o.name} (${o.why})`).join("; ")}. Pode repetir o desfazer, que ele continua daqui.`);
	return change?.id;
}

/* ---------- Editar ---------- */

type Plan = { current: Person; fields: Fields };

/** Grava uma lista de edições já calculadas, com uma cópia só para todas. */
async function writeAll(ctx: Context, summary: string, plans: Plan[]) {
	const edited = plans.map(({ current, fields }): Edited => ({
		contact: current.resourceName,
		contact_id: identity(current).id,
		name: nameOf(current),
		before: pick(current, fieldsOf(fields)),
		after: fields,
	}));
	const change = await ctx.backups.save(summary, { kind: "edit_many", edited });
	const outcomes: Outcome[] = [];
	const kept: Edited[] = [];
	let stopped = false;
	let moved = false;
	for (const [i, { current, fields }] of plans.entries()) {
		const entry = edited[i]!;
		const who = { name: entry.name, resource_name: current.resourceName };
		if (stopped) {
			outcomes.push({ ...who, status: "not_tried", why: NOT_TRIED });
			continue;
		}
		try {
			const after = await writeFields(ctx.api, current, fields);
			moved ||= after.resourceName !== current.resourceName;
			kept.push({ ...entry, contact: after.resourceName });
			outcomes.push({ status: "done", name: nameOf(after), resource_name: after.resourceName, contact: after });
		} catch (err) {
			const failed = failure(err);
			outcomes.push({ ...who, ...failed });
			if (failed.status === "unknown") kept.push(entry); // pode ter gravado: a cópia fica
			stopped = !onlyThis(err);
		}
	}
	if (!kept.length) await ctx.backups.discard(change.id);
	else if (moved || kept.length < edited.length) await ctx.backups.update({ ...change, edited: kept } as Change).catch(() => {});
	return { outcomes, change: kept.length ? change : undefined };
}

export async function editMany(ctx: Context, edits: { name: string; edit: Edit }[]) {
	noRepeats(edits.map((e) => e.name));
	const people = await readContacts(ctx.api, edits.map((e) => e.name));
	const plans = edits.map(({ name, edit }): Plan | Outcome => {
		const current = people.get(name);
		if (!current) return { status: "failed", name, resource_name: name, why: "o Google não achou este contato" };
		try {
			identity(current);
			return { current, fields: editFields(current, edit) };
		} catch (err) {
			return { status: "failed", name: nameOf(current), resource_name: name, why: messageOf(err) };
		}
	});
	const good = plans.filter((p): p is Plan => "fields" in p);
	if (!good.length) return { outcomes: plans as Outcome[], change: undefined };

	const { outcomes, change } = await writeAll(ctx, `Editar ${total(good.length)}: ${some(good.map((p) => nameOf(p.current)))}`, good);
	const written = new Map<string, Fields>();
	const before = new Map<string, Person>();
	for (const [i, o] of outcomes.entries()) {
		if (o.status !== "done") continue;
		written.set(o.resource_name!, good[i]!.fields);
		before.set(o.resource_name!, good[i]!.current);
	}
	await confirmAll(ctx, outcomes, written, before);
	// Na ordem do pedido, com as recusas de antes no lugar delas.
	const rest = [...outcomes];
	return { outcomes: plans.map((p) => ("fields" in p ? rest.shift()! : p)), change };
}

export async function undoEdits(ctx: Context, edited: Edited[], summary: string, force: boolean, notes: string[]): Promise<string | undefined> {
	const people = await readContacts(ctx.api, edited.map((e) => e.contact));
	const plans: Plan[] = [];
	const touched: string[] = [];
	for (const e of edited) {
		const current = people.get(e.contact);
		if (!current || current.metadata?.sources?.find((s) => s.type === "CONTACT")?.id !== e.contact_id) {
			notes.push(`${e.name} não existe mais neste endereço.`);
			continue;
		}
		const { back, changed } = whatToRestore(current, e);
		if (changed.length) touched.push(`${nameOf(current)} (${changed.join(", ")})`);
		if (fieldsOf(back).length) plans.push({ current, fields: back });
	}
	if (touched.length && !force) {
		throw new UserError(`Mudou de novo depois: ${touched.join("; ")}. Não desfiz nada. Para voltar assim mesmo e perder a mudança mais nova, use force.`);
	}
	if (!plans.length) return undefined;
	const { outcomes, change } = await writeAll(ctx, `Desfazer: ${summary}`, plans);
	const left = outcomes.filter((o) => o.status !== "done");
	if (left.length) {
		throw new UserError(
			`Voltaram ${outcomes.length - left.length} de ${outcomes.length}. Faltou ${left.map((o) => `${o.name}: ${o.why}`).join("; ")} Pode repetir o desfazer, que ele continua daqui.`,
		);
	}
	return change?.id;
}

/** O que falta para o contato voltar ao que era, e o que alguém mudou depois. */
export function whatToRestore(now: Person, { before, after }: Pick<Edited, "before" | "after">) {
	const back: Fields = {};
	const changed: string[] = [];
	for (const field of fieldsOf(after)) {
		const current = writableItems(now, field);
		const old = before[field] ?? [];
		if (sameList(field, old, current)) continue; // já está como era
		if (!sameList(field, after[field] ?? [], current)) changed.push(field);
		back[field] = old;
	}
	return { back, changed };
}

/* ---------- Apagar ---------- */

async function copyAll(ctx: Context, names: string[]) {
	noRepeats(names);
	const people = await readContacts(ctx.api, names);
	const missing = names.filter((name) => !people.has(name));
	if (missing.length) throw new UserError(`O Google não achou ${missing.join(", ")}. Não apaguei ninguém. Busque de novo.`);
	const copies = await Promise.all(names.map((name) => copy(people.get(name)!)));
	const weight = copies.reduce((sum, c) => sum + (c.photo?.length ?? 0), 0);
	if (weight > MAX_PHOTOS) throw new UserError("As fotos destes contatos são grandes demais para uma cópia só. Mande menos contatos por vez.");
	return { copies, operation: ["delete_many", copies.map(deletion)] };
}

export async function previewDeleteMany(ctx: Context, names: string[]) {
	const { copies, operation } = await copyAll(ctx, names);
	return { copies, token: await ctx.confirmer.issue(operation, Date.now()) };
}

export async function confirmDeleteMany(ctx: Context, names: string[], token: string) {
	ctx.confirmer.timeOf(token);
	const { copies, operation } = await copyAll(ctx, names);
	await ctx.confirmer.check(token, operation);
	return deleteCopies(ctx, copies, `Apagar ${total(copies.length)}: ${some(copies.map((c) => nameOf(c.person)))}`);
}

async function deleteCopies(ctx: Context, copies: Copied[], summary: string) {
	const deleted = copies.map(({ person, photo }) => ({ person, photo }));
	const change = await ctx.backups.save(summary, { kind: "delete", deleted });
	const outcomes: Outcome[] = [];
	const kept: typeof deleted = [];
	const spared: string[] = [];
	let stopped = false;
	for (const saved of deleted) {
		const who = { name: nameOf(saved.person), resource_name: saved.person.resourceName };
		if (stopped) {
			spared.push(identity(saved.person).id);
			outcomes.push({ ...who, status: "not_tried", why: NOT_TRIED });
			continue;
		}
		try {
			await deleteContact(ctx.api, saved.person.resourceName);
			kept.push(saved);
			outcomes.push({ ...who, status: "done" });
		} catch (err) {
			const failed = failure(err);
			outcomes.push({ ...who, ...failed });
			if (failed.status === "unknown") kept.push(saved); // pode ter apagado: a cópia fica
			else spared.push(identity(saved.person).id);
			stopped = !onlyThis(err);
		}
	}
	if (!kept.length) await ctx.backups.discard(change.id);
	else if (kept.length < deleted.length) await ctx.backups.update({ ...change, deleted: kept, spared } as Change).catch(() => {});
	return { outcomes, change: kept.length ? change : undefined };
}

/** Lê vários, na ordem do pedido. */
export async function readMany(ctx: Context, names: string[]) {
	const unique = [...new Set(names)];
	const people = await readContacts(ctx.api, unique);
	return { people: unique.flatMap((n) => people.get(n) ?? []), missing: unique.filter((n) => !people.has(n)) };
}
