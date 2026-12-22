/**
 * Marcadores (contactGroups). Apagar um marcador nunca apaga contatos: a API tem
 * uma opção para isso (deleteContacts), e aqui ela vai sempre desligada.
 */
import { fold } from "./compare.ts";
import { groupOf } from "./contact.ts";
import { UserError } from "./errors.ts";
import type { PeopleApi, Person } from "./people-api.ts";

export type Label = {
	resourceName: string;
	etag?: string;
	groupType?: "USER_CONTACT_GROUP" | "SYSTEM_CONTACT_GROUP";
	name: string;
	formattedName?: string;
	memberCount?: number;
	memberResourceNames?: string[];
};
export const isOwn = (label: Label) => label.groupType === "USER_CONTACT_GROUP";

export async function allLabels(api: PeopleApi): Promise<Label[]> {
	const all: Label[] = [];
	let pageToken: string | undefined;
	do {
		const page = await api.get<{ contactGroups?: Label[]; nextPageToken?: string }>("contactGroups", {
			pageSize: 1000,
			pageToken,
		});
		all.push(...(page.contactGroups ?? []));
		pageToken = page.nextPageToken;
	} while (pageToken);
	return all;
}

/** Aceita o nome como a pessoa o vê ou o resourceName. Marcador dela ganha de grupo do Google. */
export async function findLabel(api: PeopleApi, wanted: string): Promise<Label> {
	const all = await allLabels(api);
	const named = (l: Label) => [l.name, l.formattedName].some((n) => fold(n) === fold(wanted));
	const found = all.find((l) => l.resourceName === wanted) ?? all.find((l) => isOwn(l) && named(l)) ?? all.find(named);
	if (found) return found;
	const names = all.filter(isOwn).map((l) => l.name);
	throw new UserError(`Não achei o marcador "${wanted}". Existem: ${names.join(", ") || "nenhum"}.`);
}

export const MY_CONTACTS = "contactGroups/myContacts";

export async function membersOf(api: PeopleApi, label: Label): Promise<string[]> {
	// A contagem pode estar atrasada logo depois de uma mudança: pede com folga.
	const maxMembers = (label.memberCount ?? 0) + 100;
	const { memberResourceNames } = await api.get<Label>(label.resourceName, { maxMembers });
	return memberResourceNames ?? [];
}

export const createLabel = (api: PeopleApi, name: string) =>
	api.send<Label>("POST", "contactGroups", {}, { contactGroup: { name } });

export const renameLabel = (api: PeopleApi, { resourceName, etag }: Label, name: string) =>
	api.send<Label>("PUT", resourceName, {}, { contactGroup: { resourceName, etag, name }, updateGroupFields: "name" });

/** Só o marcador. Quem chama não tem como pedir para apagar os contatos. */
export const deleteLabel = (api: PeopleApi, label: string) => api.send("DELETE", label, { deleteContacts: "false" });

const chunks = <T>(list: T[], size: number): T[][] =>
	Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

/** Põe gente num marcador, sem limite de tamanho: a API aceita até 1000 por pedido. Devolve quem não existe mais. */
export async function addMembers(api: PeopleApi, label: string, names: string[]): Promise<string[]> {
	const missing: string[] = [];
	for (const part of chunks(names, 1000)) {
		missing.push(...((await changeMembers(api, label, part, [])).notFoundResourceNames ?? []));
	}
	return missing;
}

/** Tira gente de um marcador, sem limite de tamanho. */
export async function removeMembers(api: PeopleApi, label: string, names: string[]): Promise<void> {
	for (const part of chunks(names, 1000)) await changeMembers(api, label, [], part);
}

/** Destes contatos, quem não está em nenhum outro grupo além de `label`. */
export async function onlyIn(api: PeopleApi, label: string, names: string[]): Promise<string[]> {
	const only: string[] = [];
	for (const part of chunks(names, 200)) {
		const { responses = [] } = await api.get<{ responses?: { person?: Person; requestedResourceName?: string }[] }>(
			"people:batchGet",
			{ resourceNames: part, personFields: "memberships", sources: "READ_SOURCE_TYPE_CONTACT" },
		);
		for (const { person, requestedResourceName } of responses) {
			if (person && !person.memberships?.some((m) => groupOf(m) && groupOf(m) !== label)) {
				only.push(requestedResourceName ?? person.resourceName);
			}
		}
	}
	return only;
}

export const changeMembers = (api: PeopleApi, label: string, add: string[], remove: string[]) =>
	api.send<{ notFoundResourceNames?: string[]; canNotRemoveLastContactGroupResourceNames?: string[] }>(
		"POST",
		`${label}/members:modify`,
		{},
		{ resourceNamesToAdd: add, resourceNamesToRemove: remove },
	);
