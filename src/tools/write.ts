/** Criar, editar e apagar. */
import { z } from "zod";
import { confirmDelete, editContact, previewDelete } from "../actions.ts";
import { KEEP_DAYS } from "../backup.ts";
import { createContact, full } from "../contact.ts";
import { newContactFields } from "../edit.ts";
import { ADDS, OVERWRITES, READS, type Register, contact, reply } from "./shared.ts";

const text = (max = 1000) => z.string().trim().min(1).max(max);
const several = <T extends z.ZodType>(item: T) => z.array(item).max(20).optional();
const typed = several(
	z.object({ value: text(), type: text(100).optional().describe("home, work, mobile, other ou um texto livre") }),
);
const custom = several(z.object({ key: text(200), value: text(5000) }));
const basics = {
	given_name: text().optional(),
	family_name: text().optional(),
	nickname: text().optional(),
	company: text().optional(),
	job_title: text().optional(),
	department: text().optional(),
	birthday: z.string().optional().describe("AAAA-MM-DD, ou --MM-DD sem o ano"),
	notes: text(20_000).optional(),
};

export const registerWrite: Register = (server, ctx) => {
	server.registerTool(
		"create_contact",
		{
			title: "Criar contato",
			description:
				"Cria um contato. Antes, use search_contacts para ver se a pessoa já existe; se existir, prefira update_contact. " +
				"Grave só o que a pessoa disse, sem completar por conta própria.",
			inputSchema: z.strictObject({
				...basics,
				emails: typed,
				phones: typed.describe("De preferência com o código do país, como +55 11 90000-0000"),
				addresses: typed.describe("Endereços por extenso"),
				urls: typed,
				custom_fields: custom,
			}),
			annotations: ADDS,
		},
		(input) => reply(ctx, async () => ({ created: full(await createContact(ctx.api, newContactFields(input))) })),
	);

	server.registerTool(
		"update_contact",
		{
			title: "Editar contato",
			description:
				"Muda só o que você informar; o resto fica igual. Acrescentar um e-mail ou telefone que já existe só acerta a etiqueta dele. Para corrigir um, tire o antigo e ponha o novo na mesma chamada. " +
				"Se a pessoa trocou de empresa, mande também o cargo novo ou o antigo continua lá. " +
				`Devolve o antes, o depois e um change_id, que desfaz a mudança por ${KEEP_DAYS} dias.`,
			inputSchema: z.strictObject({
				resource_name: contact,
				...basics,
				notes: basics.notes.describe("Troca as notas inteiras. Para somar, use append_notes"),
				append_notes: text(20_000).optional(),
				add_emails: typed,
				remove_emails: several(text()),
				add_phones: typed,
				remove_phones: several(text()),
				add_addresses: typed,
				remove_addresses: several(text()),
				add_urls: typed,
				remove_urls: several(text()),
				set_custom_fields: custom,
				remove_custom_fields: several(text()).describe("Nomes dos campos a tirar"),
				clear: z
					.array(z.enum(["nickname", "organization", "birthday", "notes"]))
					.optional()
					.describe("Campos a esvaziar. organization tira todas as empresas"),
			}),
			annotations: OVERWRITES,
		},
		({ resource_name, ...edit }) =>
			reply(ctx, async () => {
				const { before, after, change } = await editContact(ctx, resource_name, edit);
				return { change_id: change.id, before: full(before), after: full(after) };
			}),
	);

	server.registerTool(
		"preview_delete_contact",
		{
			title: "Prévia de apagar",
			description:
				"Mostra quem seria apagado e devolve o confirm_token. Não apaga nada. Mostre à pessoa e espere o sim dela para esta exclusão. " +
				"Para um duplicado, prefira preview_merge_contacts, que aproveita os dados.",
			inputSchema: z.strictObject({ resource_name: contact }),
			annotations: READS,
		},
		({ resource_name }) =>
			reply(ctx, async () => {
				const { person, photo_lost, token } = await previewDelete(ctx, resource_name);
				return {
					would_delete: full(person),
					undo: `Dá para desfazer por ${KEEP_DAYS} dias${photo_lost ? ", mas sem a foto, que não consegui copiar" : ""}.`,
					confirm_token: token,
				};
			}),
	);

	server.registerTool(
		"delete_contact",
		{
			title: "Apagar contato",
			description:
				"Apaga um contato. Precisa do confirm_token de preview_delete_contact e do sim da pessoa para esta exclusão. " +
				"Se o contato mudou depois da prévia, não apaga.",
			inputSchema: z.strictObject({ resource_name: contact, confirm_token: z.string() }),
			annotations: OVERWRITES,
		},
		({ resource_name, confirm_token }) =>
			reply(ctx, async () => {
				const { person, change } = await confirmDelete(ctx, resource_name, confirm_token);
				return { change_id: change.id, deleted: full(person) };
			}),
	);
};
