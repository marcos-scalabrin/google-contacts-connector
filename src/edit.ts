/** Traduz um pedido de criar ou editar para os campos da People API. */
import { blank, fold, phoneForms, samePhone } from "./compare.ts";
import { items, writable, writableItems } from "./contact.ts";
import { UserError } from "./errors.ts";
import type { Field, Fields, GoogleDate, Item, Person } from "./people-api.ts";

export type Typed = { value: string; type?: string };
type Custom = { key: string; value: string };
/** Cada parte do nome no pedido e na People API. */
const NAME = {
	prefix: "honorificPrefix",
	given_name: "givenName",
	middle_name: "middleName",
	family_name: "familyName",
	suffix: "honorificSuffix",
} as const;
type NamePart = keyof typeof NAME;
const NAME_PARTS = Object.keys(NAME) as NamePart[];

type Basics = Partial<Record<NamePart, string>> & {
	nickname?: string;
	company?: string;
	job_title?: string;
	department?: string;
	birthday?: string;
	notes?: string;
};
export type NewContact = Basics & {
	emails?: Typed[];
	phones?: Typed[];
	addresses?: Typed[];
	urls?: Typed[];
	custom_fields?: Custom[];
};
export const CLEARABLE = ["prefix", "middle_name", "family_name", "suffix", "nickname", "organization", "birthday", "notes"] as const;
export type Clearable = (typeof CLEARABLE)[number];
export type Edit = Basics & {
	append_notes?: string;
	add_emails?: Typed[];
	remove_emails?: string[];
	add_phones?: Typed[];
	remove_phones?: string[];
	add_addresses?: Typed[];
	remove_addresses?: string[];
	add_urls?: Typed[];
	remove_urls?: string[];
	set_custom_fields?: Custom[];
	remove_custom_fields?: string[];
	clear?: Clearable[];
};

/** AAAA-MM-DD, ou --MM-DD quando não se sabe o ano. */
export function parseDate(text: string): GoogleDate {
	const [, year, month, day] = /^(\d{4}|-)-(\d\d)-(\d\d)$/.exec(text) ?? [];
	const known = year !== "-";
	// 2000 é bissexto: aceita 29 de fevereiro sem ano.
	const date = new Date(`${known ? year : "2000"}-${month}-${day}T00:00:00Z`);
	if (Number.isNaN(date.getTime()) || date.getUTCDate() !== Number(day) || year === "0000") {
		throw new UserError(`Data inválida: "${text}". Use AAAA-MM-DD, ou --MM-DD sem o ano.`);
	}
	return { ...(known && { year: Number(year) }), month: Number(month), day: Number(day) };
}

const typed = ({ value, type }: Typed): Item => ({ value, ...(type && { type }) });
const address = ({ value, type }: Typed): Item => ({ formattedValue: value, ...(type && { type }) });
const note = (value: string): Item => ({ value, contentType: "TEXT_PLAIN" });

export function newContactFields(input: NewContact): Fields {
	const fields: Fields = {};
	const name = Object.fromEntries(NAME_PARTS.filter((part) => input[part]).map((part) => [NAME[part], input[part]]));
	// Só "Dra." ou só "Acme, Gerente" não diz quem é.
	if (name.givenName || name.middleName || name.familyName) fields.names = [name];
	if (input.company || input.job_title || input.department) {
		fields.organizations = [
			{ name: input.company, title: input.job_title, department: input.department, current: true },
		];
	}
	if (input.emails?.length) fields.emailAddresses = input.emails.map(typed);
	if (input.phones?.length) fields.phoneNumbers = input.phones.map(typed);
	if (!Object.keys(fields).length) {
		throw new UserError("Para criar um contato, diga ao menos o nome, a empresa, um e-mail ou um telefone.");
	}
	if (!fields.names && !blank(name)) fields.names = [name];
	if (input.nickname) fields.nicknames = [{ value: input.nickname }];
	if (input.birthday) fields.birthdays = [{ date: parseDate(input.birthday) }];
	if (input.notes) fields.biographies = [note(input.notes)];
	if (input.addresses?.length) fields.addresses = input.addresses.map(address);
	if (input.urls?.length) fields.urls = input.urls.map(typed);
	if (input.custom_fields?.length) fields.userDefined = input.custom_fields.map(({ key, value }) => ({ key, value }));
	return fields;
}

const CLEAR: Record<Exclude<Clearable, NamePart>, { field: Field; inputs: (keyof Edit)[] }> = {
	nickname: { field: "nicknames", inputs: ["nickname"] },
	organization: { field: "organizations", inputs: ["company", "job_title", "department"] },
	birthday: { field: "birthdays", inputs: ["birthday"] },
	notes: { field: "biographies", inputs: ["notes", "append_notes"] },
};

/** Só os campos que mudam, cada um com a lista completa. */
export function editFields(person: Person, edit: Edit): Fields {
	const fields: Fields = {};

	if (edit.notes !== undefined && edit.append_notes !== undefined) {
		throw new UserError("Use notes para trocar as notas ou append_notes para acrescentar, não os dois.");
	}
	const isNamePart = (what: Clearable): what is NamePart & Clearable => what in NAME;
	for (const what of edit.clear ?? []) {
		const inputs = isNamePart(what) ? [what] : CLEAR[what].inputs;
		if (inputs.some((i) => edit[i] !== undefined)) throw new UserError(`O pedido grava e limpa "${what}" ao mesmo tempo.`);
		if (!isNamePart(what)) fields[CLEAR[what].field] = [];
	}

	const newParts = NAME_PARTS.filter((part) => edit[part] !== undefined);
	const goneParts = (edit.clear ?? []).filter(isNamePart);
	if (newParts.length || goneParts.length) {
		// Parte do nome inteiro que está lá, inclusive a pronúncia: o que não foi pedido continua.
		const [name = {}] = writableItems(person, "names");
		// Contato antigo pode ter só o nome livre: ele vira o primeiro nome, para não sumir.
		if (NAME_PARTS.every((part) => !name[NAME[part]])) name.givenName = name.unstructuredName;
		delete name.unstructuredName;
		for (const part of newParts) name[NAME[part]] = edit[part];
		for (const part of goneParts) delete name[NAME[part]];
		fields.names = blank(name) ? [] : [name];
	}
	if (edit.nickname !== undefined) {
		const [first, ...rest] = writableItems(person, "nicknames");
		fields.nicknames = [{ ...first, value: edit.nickname }, ...rest];
	}
	if (edit.company !== undefined || edit.job_title !== undefined || edit.department !== undefined) {
		const all = writableItems(person, "organizations");
		let job = all.find((o) => o.current) ?? all[0];
		if (!job) all.push((job = { current: true }));
		if (edit.company !== undefined) job.name = edit.company;
		if (edit.job_title !== undefined) job.title = edit.job_title;
		if (edit.department !== undefined) job.department = edit.department;
		fields.organizations = all;
	}
	if (edit.birthday !== undefined) fields.birthdays = [{ date: parseDate(edit.birthday) }];
	if (edit.notes !== undefined) fields.biographies = [note(edit.notes)];
	if (edit.append_notes !== undefined) {
		const [old] = writableItems(person, "biographies");
		fields.biographies = [old?.value ? { ...old, value: `${old.value}\n${edit.append_notes}` } : note(edit.append_notes)];
	}

	type Same = (a: Item, b: Item) => boolean;
	const by =
		(key: string): Same =>
		(a, b) =>
			fold(a[key]) === fold(b[key]);
	const change = (field: Field, same: Same, add: Item[], remove: Item[], what: string) => {
		if (!add.length && !remove.length) return;
		// Compara com o item original: a forma internacional do telefone só existe nele.
		let list = items(person, field).map((original) => ({ original, item: writable(field, original) }));
		for (const item of remove) {
			// Escrito igual ganha de parecido: tirar o ramal 12 não leva o 34 junto.
			const exact = list.filter((e) => fold(e.item.value ?? e.item.formattedValue) === fold(item.value ?? item.formattedValue));
			const gone = exact.length ? exact : list.filter((e) => same(e.original, item));
			if (!gone.length) throw new UserError(`Este contato não tem ${what} "${item.value ?? item.formattedValue}". Não alterei nada.`);
			list = list.filter((e) => !gone.includes(e));
		}
		for (const item of add) {
			const there = list.find((e) => same(e.original, item));
			if (!there) list.push({ original: item, item });
			else if (item.type) there.item.type = item.type; // já existe: só acerta a etiqueta
		}
		fields[field] = list.map((e) => e.item);
	};
	const values = (list: string[] = []) => list.map((value): Item => ({ value }));
	const addresses = (list: string[] = []) => list.map((value): Item => ({ formattedValue: value }));
	change("emailAddresses", by("value"), (edit.add_emails ?? []).map(typed), values(edit.remove_emails), "o e-mail");
	const phone: Same = (a, b) => samePhone(a, b) || phoneForms(a).some((form) => phoneForms(b)[0] === form);
	change("phoneNumbers", phone, (edit.add_phones ?? []).map(typed), values(edit.remove_phones), "o telefone");
	change("urls", by("value"), (edit.add_urls ?? []).map(typed), values(edit.remove_urls), "o site");
	change(
		"addresses",
		by("formattedValue"),
		(edit.add_addresses ?? []).map(address),
		addresses(edit.remove_addresses),
		"o endereço",
	);

	if (edit.set_custom_fields?.length || edit.remove_custom_fields?.length) {
		let list = writableItems(person, "userDefined");
		const has = (key: string) => (item: Item) => fold(item.key) === fold(key);
		for (const key of edit.remove_custom_fields ?? []) {
			if (!list.some(has(key))) throw new UserError(`Este contato não tem o campo "${key}". Não alterei nada.`);
			list = list.filter((item) => !has(key)(item));
		}
		for (const { key, value } of edit.set_custom_fields ?? []) {
			const [first, second] = list.filter(has(key));
			if (second) throw new UserError(`Há mais de um campo "${key}" neste contato. Tire com remove_custom_fields e grave de novo.`);
			if (first) first.value = value;
			else list.push({ key, value });
		}
		fields.userDefined = list;
	}

	if (!Object.keys(fields).length) throw new UserError("O pedido não diz o que mudar.");
	return fields;
}
