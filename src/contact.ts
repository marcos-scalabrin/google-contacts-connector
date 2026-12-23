/**
 * Um contato salvo: ler inteiro, gravar campos, apagar.
 *
 * Três regras da People API mandam aqui:
 * - updateContact TROCA cada campo citado, então sempre vai a lista completa;
 * - o etag da leitura vai junto, e o Google recusa se o contato mudou no meio;
 * - names, birthdays, biographies e genders aceitam um item só.
 */
import { UserError } from "./errors.ts";
import { FIELDS, type Field, type Fields, type GoogleDate, type Item, type PeopleApi, type Person } from "./people-api.ts";

/** Lê só o que é do contato, sem o que o Google mistura do perfil público da pessoa. */
const WHOLE = { personFields: [...FIELDS, "photos", "skills", "metadata"].join(","), sources: "READ_SOURCE_TYPE_CONTACT" };

export const readContact = (api: PeopleApi, name: string) => api.get<Person>(name, WHOLE);

/** Lê vários de uma vez, até 200. Quem não existe mais não aparece no resultado, que usa o endereço pedido. */
export async function readContacts(api: PeopleApi, names: string[]): Promise<Map<string, Person>> {
	if (!names.length) return new Map();
	const { responses = [] } = await api.get<{ responses?: { person?: Person; requestedResourceName?: string }[] }>("people:batchGet", {
		...WHOLE,
		resourceNames: names,
	});
	return new Map(responses.flatMap(({ person, requestedResourceName }) => (person ? [[requestedResourceName ?? person.resourceName, person] as const] : [])));
}

/** Os últimos contatos criados ou mudados, inteiros. */
export async function recentContacts(api: PeopleApi, pageSize: number): Promise<Person[]> {
	const query = { ...WHOLE, pageSize, sortOrder: "LAST_MODIFIED_DESCENDING" };
	return (await api.get<{ connections?: Person[] }>("people/me/connections", query)).connections ?? [];
}

/** O contato por trás da pessoa. O id não muda; o endereço (resourceName) pode mudar. */
export function identity(person: Person): { id: string; etag: string } {
	const contacts = (person.metadata?.sources ?? []).filter((s) => s.type === "CONTACT");
	const [only] = contacts;
	if (contacts.length > 1) {
		throw new UserError(
			`${person.resourceName} reúne mais de um contato salvo. Por segurança não mexo nele: ajuste em contacts.google.com.`,
		);
	}
	if (!only?.id || !only.etag) throw new UserError(`${person.resourceName} não é um contato salvo nesta conta.`);
	return { id: only.id, etag: only.etag };
}

/** Itens do campo que pertencem ao contato. */
export function items(person: Person, field: Field): Item[] {
	return (person[field] ?? []).filter((item) => {
		const source = item.metadata?.source?.type;
		if (source && source !== "CONTACT") return false;
		return field !== "memberships" || !!groupOf(item);
	});
}

export const groupOf = (membership: Item): string | undefined =>
	(membership.contactGroupMembership as { contactGroupResourceName?: string } | undefined)?.contactGroupResourceName;

/** O que o Google calcula e devolve, mas não aceita de volta. */
const COMPUTED = new Set(["metadata", "formattedType", "formattedProtocol", "canonicalForm", "displayNameLastFirst"]);

/**
 * Item pronto para gravar. `own` diz que ele já era deste contato, e aí a marca
 * de principal continua; o que vem de outro contato entra sem ela.
 */
export function writable(field: Field, item: Item, own = true): Item {
	const out: Item = Object.fromEntries(Object.entries(item).filter(([key]) => !COMPUTED.has(key)));
	if (field === "names") {
		delete out.displayName;
		// Com nome e sobrenome separados, o nome livre só atrapalha.
		if (out.givenName || out.middleName || out.familyName) delete out.unstructuredName;
	}
	if (field === "genders") delete out.formattedValue;
	if (field === "memberships") out.contactGroupMembership = { contactGroupResourceName: groupOf(item) };
	if (own && item.metadata?.sourcePrimary) out.metadata = { sourcePrimary: true };
	return out;
}

export const writableItems = (person: Person, field: Field) => items(person, field).map((i) => writable(field, i));

/** Só os campos citados, como estão agora. */
export const pick = (person: Person, fields: Field[]): Fields =>
	Object.fromEntries(fields.map((f) => [f, writableItems(person, f)]));

export function writeFields(api: PeopleApi, current: Person, fields: Fields): Promise<Person> {
	const { id, etag } = identity(current);
	return api.send<Person>(
		"PATCH",
		`${current.resourceName}:updateContact`,
		{ ...WHOLE, updatePersonFields: Object.keys(fields).join(",") },
		{
			resourceName: current.resourceName,
			etag: current.etag,
			metadata: { sources: [{ type: "CONTACT", id, etag }] },
			...fields,
		},
	);
}

export const createContact = (api: PeopleApi, fields: Fields) =>
	api.send<Person>("POST", "people:createContact", WHOLE, fields);

export const deleteContact = (api: PeopleApi, name: string) => api.send("DELETE", `${name}:deleteContact`);

/* ---------- Mostrar ---------- */

export function dateText(date?: GoogleDate): string | undefined {
	if (!date) return undefined;
	const two = (n = 0) => String(n).padStart(2, "0");
	if (!date.month) return date.year ? String(date.year) : undefined;
	const day = date.day ? `-${two(date.day)}` : "";
	return `${date.year ? String(date.year).padStart(4, "0") : "-"}-${two(date.month)}${day}`;
}

export function nameOf(person: Person): string {
	const [name] = person.names ?? [];
	const full = name && [name.givenName, name.middleName, name.familyName].filter(Boolean).join(" ");
	return String(
		name?.displayName ||
			full ||
			name?.unstructuredName ||
			person.organizations?.[0]?.name ||
			person.emailAddresses?.[0]?.value ||
			person.phoneNumbers?.[0]?.value ||
			"(sem nome)",
	);
}

/** O nome sem prefixo nem sufixo, para comparar pessoas: "Ana Souza" e "Dra. Ana Souza, Acme" são a mesma. */
export function plainName(person: Person): string {
	const [name] = person.names ?? [];
	return [name?.givenName, name?.middleName, name?.familyName].filter(Boolean).join(" ") || String(name?.unstructuredName ?? name?.displayName ?? "");
}

const lastChange = (person: Person) =>
	person.metadata?.sources
		?.map((s) => s.updateTime ?? "")
		.sort()
		.at(-1) || undefined;

/** Linha de resultado de busca. */
export function brief(person: Person) {
	const job = person.organizations?.find((o) => o.current) ?? person.organizations?.[0];
	return {
		resource_name: person.resourceName,
		name: nameOf(person),
		emails: person.emailAddresses?.map((e) => e.value),
		phones: person.phoneNumbers?.map((p) => p.canonicalForm ?? p.value),
		company: job?.name,
		job_title: job?.title,
		updated: lastChange(person),
	};
}

/** Ficha completa, só com o que existe. */
export function full(person: Person) {
	const [name] = person.names ?? [];
	const list = <T>(field: Field, show: (item: Item) => T) => {
		const all = (person[field] ?? []).map(show).filter(Boolean);
		return all.length ? all : undefined;
	};
	const typed = (field: Field, key = "value") => list(field, (i) => ({ value: i[key], type: i.type }));
	return {
		resource_name: person.resourceName,
		name: nameOf(person),
		prefix: name?.honorificPrefix,
		given_name: name?.givenName,
		middle_name: name?.middleName,
		family_name: name?.familyName,
		suffix: name?.honorificSuffix,
		nicknames: list("nicknames", (i) => i.value),
		emails: typed("emailAddresses"),
		phones: list("phoneNumbers", (i) => ({ value: i.value, type: i.type, international: i.canonicalForm })),
		organizations: list("organizations", (i) => ({
			company: i.name,
			job_title: i.title,
			department: i.department,
			current: i.current,
		})),
		addresses: typed("addresses", "formattedValue"),
		birthday: list("birthdays", (i) => dateText(i.date as GoogleDate) ?? (i.text as string))?.[0],
		events: list("events", (i) => ({ date: dateText(i.date as GoogleDate), type: i.type })),
		urls: typed("urls"),
		relations: typed("relations", "person"),
		messengers: list("imClients", (i) => ({ username: i.username, protocol: i.protocol })),
		custom_fields: list("userDefined", (i) => ({ key: i.key, value: i.value })),
		notes: list("biographies", (i) => i.value)?.[0],
		labels: list("memberships", groupOf),
		has_photo: person.photos?.some((p) => !p.default) || undefined,
		updated: lastChange(person),
	};
}
