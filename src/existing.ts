/** A pessoa já está nos contatos? Serve para avisar antes de criar em dobro. */
import { fold } from "./compare.ts";
import { nameOf, plainName } from "./contact.ts";
import type { Fields, PeopleApi, Person } from "./people-api.ts";
import { SUMMARY, search } from "./search.ts";

export type Match = {
	resource_name: string;
	name: string;
	same: string[];
	/** o mesmo e-mail, ou o mesmo telefone com o mesmo primeiro nome. Só o telefone não basta: colegas dividem o da empresa */
	likely: boolean;
};

const plain = (fields: Fields) => fold(plainName({ resourceName: "", ...fields }));
/** Aqui basta desconfiar: o número sem o código do país bate com o completo. */
const digits = (value: unknown) => String(value ?? "").replace(/\D/g, "").replace(/^0+/, "");
const alike = (a: string, b: string) => Math.min(a.length, b.length) >= 8 && (a.endsWith(b) || b.endsWith(a));
const first = (name: string) => name.split(" ")[0];

export function matches(fields: Fields, saved: Iterable<Person>): Match[] {
	const emails = new Set((fields.emailAddresses ?? []).map((e) => fold(e.value)));
	const phones = (fields.phoneNumbers ?? []).map((p) => digits(p.value));
	const name = plain(fields);
	const found: Match[] = [];
	for (const person of saved) {
		const theirs = fold(plainName(person));
		const email = person.emailAddresses?.find((e) => emails.has(fold(e.value)));
		const phone = phones.length ? person.phoneNumbers?.find((p) => phones.some((mine) => alike(mine, digits(p.value)))) : undefined;
		const sameName = name.includes(" ") && name === theirs;
		if (!email && !phone && !sameName) continue;
		found.push({
			resource_name: person.resourceName,
			name: nameOf(person),
			same: [email && `e-mail ${email.value}`, phone && `telefone ${phone.value}`, sameName && "nome"].filter((s): s is string => !!s),
			likely: !!email || (!!phone && !!name && first(name) === first(theirs)),
		});
	}
	return found.sort((a, b) => Number(b.likely) - Number(a.likely)).slice(0, 5);
}

/** Um contato só: pergunta à busca do Google, que é leve mas pode estar alguns minutos atrasada. */
export async function searchExisting(api: PeopleApi, fields: Fields): Promise<Person[]> {
	const queries = [
		...(fields.emailAddresses ?? []).slice(0, 2).map((e) => e.value),
		...(fields.phoneNumbers ?? []).slice(0, 2).map((p) => p.value),
		plainName({ resourceName: "", ...fields }),
	].filter((q): q is string => !!q);
	const results = await search(api, "people:searchContacts", queries, SUMMARY, 10);
	return [...new Map(results.map((person) => [person.resourceName, person])).values()];
}
