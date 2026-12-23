/** Criar, editar e apagar. */
import { z } from "zod";
import { confirmDelete, editContact, previewDelete } from "../actions.ts";
import { type Outcome, createMany, saveOther } from "../batch.ts";
import { KEEP_DAYS } from "../backup.ts";
import { full } from "../contact.ts";
import { UserError } from "../errors.ts";
import { OTHER_CONTACTS } from "../google-login.ts";
import { creation, edition, extras, ifExists } from "./contact-input.ts";
import { ADDS, OVERWRITES, READS, type Register, contact, reply } from "./shared.ts";

export const registerWrite: Register = (server, ctx) => {
	server.registerTool(
		"create_contact",
		{
			title: "Criar contato",
			description:
				"Cria um contato, no padrão de cadastro da pessoa (get_contact_rules). Antes, use search_contacts para ver se ela já existe; se existir, prefira update_contact. " +
				"O conector também confere e avisa em already_exists. Grave só o que a pessoa disse, sem completar por conta própria. " +
				`Devolve um change_id, que desfaz a criação por ${KEEP_DAYS} dias, e warnings com o que ficou fora do padrão: conte à pessoa.`,
			inputSchema: z.strictObject({ ...creation, if_exists: ifExists }),
			annotations: ADDS,
		},
		({ if_exists, ...input }) =>
			reply(ctx, async () => {
				const { outcomes, change } = await createMany(ctx, [input], if_exists);
				const [one] = outcomes as [Outcome];
				if (one.status === "failed" || one.status === "unknown") throw new UserError(one.why!);
				return {
					created: one.contact ? full(one.contact) : null,
					...(one.status === "skipped" && { not_created: one.why }),
					change_id: change?.id,
					...extras(one),
				};
			}),
	);

	server.registerTool(
		"update_contact",
		{
			title: "Editar contato",
			description:
				"Muda só o que você informar; o resto fica igual, inclusive as outras partes do nome. Siga o padrão de cadastro da pessoa (get_contact_rules). " +
				"Acrescentar um e-mail ou telefone que já existe só acerta a etiqueta dele. Para corrigir um, tire o antigo e ponha o novo na mesma chamada. " +
				"Se a pessoa trocou de empresa, mande também o cargo novo ou o antigo continua lá. " +
				`Relê o contato depois de gravar e devolve o antes, o depois, warnings com o que ficou fora do padrão e um change_id, que desfaz a mudança por ${KEEP_DAYS} dias.`,
			inputSchema: z.strictObject({ resource_name: contact, ...edition }),
			annotations: OVERWRITES,
		},
		({ resource_name, ...edit }) =>
			reply(ctx, async () => {
				const { before, after, change, confirmed, warnings } = await editContact(ctx, resource_name, edit);
				return { change_id: change.id, confirmed, ...(warnings.length && { warnings }), before: full(before), after: full(after) };
			}),
	);

	server.registerTool(
		"save_other_contact",
		{
			title: "Salvar um de Outros contatos",
			description:
				"Copia para os contatos salvos alguém de 'Outros contatos', achado por search_contacts em other_contacts. O Google leva só nome, e-mail e telefone: complete depois com update_contact. " +
				"Avisa em already_exists se a pessoa parece já estar salva. Devolve um change_id para desfazer.",
			inputSchema: z.strictObject({
				resource_name: z
					.string()
					.regex(/^otherContacts\/\w[\w-]*$/, "Use o resource_name de other_contacts, no formato otherContacts/c123")
					.describe("resource_name de other_contacts, como otherContacts/c123"),
			}),
			annotations: ADDS,
		},
		({ resource_name }) =>
			reply(ctx, async () => {
				if (!ctx.scopes.includes(OTHER_CONTACTS)) throw new UserError("Esta conexão não tem acesso a Outros contatos. Desconecte, conecte de novo e deixe a caixa marcada.");
				const { outcome, change } = await saveOther(ctx, resource_name);
				return { created: full(outcome.contact!), change_id: change?.id, ...extras(outcome) };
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
