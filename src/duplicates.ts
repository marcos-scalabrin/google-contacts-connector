/**
 * Procura duplicados. A sugestão "Mesclar e corrigir" do site do Google não vem
 * pela API, então o conector lê todos os contatos e compara e-mail, telefone e nome.
 */
import { fold, phoneForms } from "./compare.ts";
import { brief, plainName } from "./contact.ts";
import type { PeopleApi, Person } from "./people-api.ts";

/** Mais gente que isso com o mesmo telefone é recepção ou lista: aí só conta quem também tem o mesmo nome. */
const CROWD = 5;

/** Lê todos os contatos, pedindo ao Google só o que a comparação usa. */
export async function allContacts(api: PeopleApi): Promise<Person[]> {
	const all: Person[] = [];
	let pageToken: string | undefined;
	do {
		const page = await api.get<{ connections?: Person[]; nextPageToken?: string }>("people/me/connections", {
			personFields: "names,emailAddresses,phoneNumbers,organizations",
			sources: "READ_SOURCE_TYPE_CONTACT",
			pageSize: 1000,
			pageToken,
			fields:
				"nextPageToken,connections(resourceName,names(displayName,givenName,middleName,familyName),emailAddresses/value,phoneNumbers(value,canonicalForm),organizations(name,title,current))",
		});
		all.push(...(page.connections ?? []));
		pageToken = page.nextPageToken;
	} while (pageToken);
	return all;
}

export type DuplicateGroup = {
	/** strong: e-mail ou telefone igual. weak: só o nome, pode ser homônimo. */
	strength: "strong" | "weak";
	same: string[];
	contacts: ReturnType<typeof brief>[];
};

export function findDuplicates(people: Person[]): DuplicateGroup[] {
	const strong = new Map<string, Set<Person>>();
	const weak = new Map<string, Set<Person>>();
	const index = (map: typeof strong, key: string, person: Person) => {
		const set = map.get(key) ?? new Set();
		map.set(key, set.add(person));
	};
	for (const person of people) {
		for (const { value } of person.emailAddresses ?? []) if (value) index(strong, `e-mail ${fold(value)}`, person);
		for (const phone of person.phoneNumbers ?? []) {
			const form = (phone.canonicalForm as string | undefined) ?? phoneForms(phone)[0];
			// Ramal e número curto não identificam ninguém.
			if (form && form.replace(/\D/g, "").length >= 8) index(strong, `telefone ${form}`, person);
		}
		const name = fold(plainName(person));
		if (name.includes(" ")) index(weak, `nome ${name}`, person);
	}
	for (const [key, people] of [...strong]) {
		if (people.size <= CROWD) continue;
		strong.delete(key);
		for (const person of people) index(strong, `${key} e nome ${fold(plainName(person))}`, person);
	}
	const strongGroups = cluster(strong);
	const already = (g: { members: Set<Person> }) =>
		strongGroups.some((s) => [...g.members].every((person) => s.members.has(person)));
	const show = (strength: DuplicateGroup["strength"]) => (g: { members: Set<Person>; same: string[] }) => ({
		strength,
		same: g.same,
		contacts: [...g.members].map(brief),
	});
	return [...strongGroups.map(show("strong")), ...cluster(weak).filter((g) => !already(g)).map(show("weak"))];
}

/** Une os conjuntos que têm alguém em comum: A=B por e-mail e B=C por telefone dão A, B e C. */
function cluster(index: Map<string, Set<Person>>) {
	type Group = { members: Set<Person>; same: string[] };
	const groupOfPerson = new Map<Person, Group>();
	for (const [key, people] of index) {
		if (people.size < 2) continue;
		const group: Group = { members: new Set(people), same: [key] };
		for (const old of new Set([...people].map((p) => groupOfPerson.get(p)))) {
			if (!old) continue;
			for (const member of old.members) group.members.add(member);
			group.same.unshift(...old.same);
		}
		for (const member of group.members) groupOfPerson.set(member, group);
	}
	return [...new Set(groupOfPerson.values())];
}
