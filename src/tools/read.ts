/** Ler: buscar, abrir, listar. */
import { z } from "zod";
import { readMany } from "../batch.ts";
import { brief, full, readContact } from "../contact.ts";
import { OTHER_CONTACTS } from "../google-login.ts";
import type { Person } from "../people-api.ts";
import { SUMMARY, search } from "../search.ts";
import { READS, type Register, contact, reply } from "./shared.ts";

export const registerRead: Register = (server, ctx) => {
	server.registerTool(
		"search_contacts",
		{
			title: "Buscar contatos",
			description:
				"Busca por nome, apelido, e-mail, telefone ou empresa. O texto casa com o começo das palavras. " +
				"Também procura em 'Outros contatos', gente com quem a conta trocou e-mail e não salvou: para salvar um deles, use save_other_contact. " +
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
					search(ctx.api, "people:searchContacts", [query], SUMMARY, limit),
					others ? search(ctx.api, "otherContacts:search", [query], "names,emailAddresses,phoneNumbers,metadata", limit) : [],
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
		"get_contacts",
		{
			title: "Abrir vários contatos",
			description: "Mostra a ficha completa de vários contatos salvos, até 50 por vez.",
			inputSchema: z.strictObject({ resource_names: z.array(contact).min(1).max(50) }),
			annotations: READS,
		},
		({ resource_names }) =>
			reply(ctx, async () => {
				const { people, missing } = await readMany(ctx, resource_names);
				return { contacts: people.map(full), ...(missing.length && { not_found: missing }) };
			}),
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
