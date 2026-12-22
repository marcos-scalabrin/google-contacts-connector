/** Ler: buscar, abrir, listar. */
import { z } from "zod";
import { brief, full, readContact } from "../contact.ts";
import { OTHER_CONTACTS } from "../google-login.ts";
import type { PeopleApi, Person } from "../people-api.ts";
import { READS, type Register, contact, reply } from "./shared.ts";

const SUMMARY = "names,emailAddresses,phoneNumbers,organizations,metadata";

/** A busca do Google usa um cache que às vezes está frio: uma busca vazia o aquece. */
async function search(api: PeopleApi, path: string, query: string, readMask: string, pageSize: number): Promise<Person[]> {
	const run = async (q: string, size: number) =>
		(await api.get<{ results?: { person: Person }[] }>(path, { query: q, readMask, pageSize: size })).results ?? [];
	let results = await run(query, pageSize);
	if (!results.length) {
		await run("", 1);
		await new Promise((done) => setTimeout(done, 1500));
		results = await run(query, pageSize);
	}
	return results.map((r) => r.person);
}

export const registerRead: Register = (server, ctx) => {
	server.registerTool(
		"search_contacts",
		{
			title: "Buscar contatos",
			description:
				"Busca por nome, apelido, e-mail, telefone ou empresa. O texto casa com o começo das palavras. " +
				"Também procura em 'Outros contatos', gente com quem a conta trocou e-mail e não salvou. " +
				"Um contato criado ou mudado há pouco pode demorar alguns minutos para aparecer: use o resource_name que a gravação devolveu.",
			inputSchema: z.strictObject({
				query: z.string().trim().min(1),
				limit: z.number().int().min(1).max(30).default(10),
				include_other_contacts: z.boolean().default(true),
			}),
			annotations: READS,
		},
		({ query, limit, include_other_contacts }) =>
			reply(ctx, async () => {
				const others = include_other_contacts && ctx.scopes.includes(OTHER_CONTACTS);
				const [saved, unsaved] = await Promise.all([
					search(ctx.api, "people:searchContacts", query, SUMMARY, limit),
					others ? search(ctx.api, "otherContacts:search", query, "names,emailAddresses,phoneNumbers,metadata", limit) : [],
				]);
				return { contacts: saved.map(brief), other_contacts: others ? unsaved.map(brief) : undefined };
			}),
	);

	server.registerTool(
		"get_contact",
		{
			title: "Abrir um contato",
			description: "Mostra a ficha completa de um contato salvo.",
			inputSchema: z.strictObject({ resource_name: contact }),
			annotations: READS,
		},
		({ resource_name }) => reply(ctx, async () => ({ contact: full(await readContact(ctx.api, resource_name)) })),
	);

	server.registerTool(
		"list_contacts",
		{
			title: "Listar contatos",
			description: "Lista os contatos salvos, por padrão os mudados mais recentemente primeiro.",
			inputSchema: z.strictObject({
				limit: z.number().int().min(1).max(200).default(50),
				order: z.enum(["recent", "first_name", "last_name"]).default("recent"),
				page_token: z.string().optional().describe("next_page_token da página anterior, com os mesmos limit e order"),
			}),
			annotations: READS,
		},
		({ limit, order, page_token }) =>
			reply(ctx, async () => {
				const sortOrder = {
					recent: "LAST_MODIFIED_DESCENDING",
					first_name: "FIRST_NAME_ASCENDING",
					last_name: "LAST_NAME_ASCENDING",
				}[order];
				const result = await ctx.api.get<{ connections?: Person[]; nextPageToken?: string; totalItems?: number }>(
					"people/me/connections",
					{ personFields: SUMMARY, pageSize: limit, pageToken: page_token, sortOrder },
				);
				return {
					total: result.totalItems,
					contacts: (result.connections ?? []).map(brief),
					next_page_token: result.nextPageToken,
				};
			}),
	);
};
