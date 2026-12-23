/** Lotes: criar, editar e apagar vários contatos com um desfazer só. */
import { z } from "zod";
import { KEEP_DAYS } from "../backup.ts";
import { BATCH, type Outcome, confirmDeleteMany, createMany, editMany, previewDeleteMany } from "../batch.ts";
import { brief, full } from "../contact.ts";
import { creation, edition, extras, ifExists } from "./contact-input.ts";
import { ADDS, OVERWRITES, READS, type Register, contact, reply } from "./shared.ts";

const ONE_AT_A_TIME = `Até ${BATCH} por vez. Mande um lote, espere a resposta e só então mande o próximo. `;
const RESULTS =
	"Cada contato tem o seu resultado: done, failed (não mudou), skipped, not_tried, ou unknown (a conexão caiu: confira antes de repetir). Conte à pessoa quem falhou. ";

const show = (o: Outcome) => ({
	status: o.status,
	...(o.contact ? brief(o.contact) : { resource_name: o.resource_name, name: o.name }),
	...(o.why && { why: o.why }),
	...extras(o),
});
const report = (outcomes: Outcome[], changeId?: string) => {
	const count = (status: Outcome["status"]) => outcomes.filter((o) => o.status === status).length;
	return { done: count("done"), not_done: outcomes.length - count("done"), change_id: changeId, results: outcomes.map(show) };
};

export const registerBatch: Register = (server, ctx) => {
	server.registerTool(
		"create_contacts",
		{
			title: "Criar vários contatos",
			description:
				"Cria vários contatos, no padrão de cadastro da pessoa (get_contact_rules). " +
				ONE_AT_A_TIME +
				"Confere todos contra os contatos salvos e avisa em already_exists quem parece já existir. " +
				RESULTS +
				`O change_id desfaz de uma vez todos os que saíram como done, por ${KEEP_DAYS} dias. Um unknown fica fora dele.`,
			inputSchema: z.strictObject({ contacts: z.array(z.strictObject(creation)).min(1).max(BATCH), if_exists: ifExists }),
			annotations: ADDS,
		},
		({ contacts, if_exists }) =>
			reply(ctx, async () => {
				const { outcomes, change } = await createMany(ctx, contacts, if_exists);
				return report(outcomes, change?.id);
			}),
	);

	server.registerTool(
		"update_contacts",
		{
			title: "Editar vários contatos",
			description:
				"Edita vários contatos, cada um com as suas mudanças, com as mesmas regras de update_contact. " +
				ONE_AT_A_TIME +
				"Mostre à pessoa o que vai mudar antes de mandar. " +
				RESULTS +
				`O change_id desfaz o lote inteiro por ${KEEP_DAYS} dias.`,
			inputSchema: z.strictObject({ contacts: z.array(z.strictObject({ resource_name: contact, ...edition })).min(1).max(BATCH) }),
			annotations: OVERWRITES,
		},
		({ contacts }) =>
			reply(ctx, async () => {
				const { outcomes, change } = await editMany(ctx, contacts.map(({ resource_name, ...edit }) => ({ name: resource_name, edit })));
				return report(outcomes, change?.id);
			}),
	);

	const names = z.array(contact).min(1).max(BATCH);
	server.registerTool(
		"preview_delete_contacts",
		{
			title: "Prévia de apagar vários",
			description:
				"Mostra todos os contatos que seriam apagados e devolve um confirm_token para o lote. Não apaga nada. " +
				`Até ${BATCH} por vez. Mostre a lista inteira à pessoa e espere o sim dela para esta lista.`,
			inputSchema: z.strictObject({ resource_names: names }),
			annotations: READS,
		},
		({ resource_names }) =>
			reply(ctx, async () => {
				const { copies, token } = await previewDeleteMany(ctx, resource_names);
				const lost = copies.filter((c) => c.photo_lost).length;
				return {
					count: copies.length,
					would_delete: copies.map((c) => full(c.person)),
					undo: `Dá para desfazer por ${KEEP_DAYS} dias. Cada um volta com outro resource_name${lost ? `, e ${lost} sem a foto, que não consegui copiar` : ""}.`,
					confirm_token: token,
				};
			}),
	);

	server.registerTool(
		"delete_contacts",
		{
			title: "Apagar vários contatos",
			description:
				"Apaga vários contatos. Precisa do confirm_token de preview_delete_contacts, com os mesmos contatos na mesma ordem, e do sim da pessoa para esta lista. " +
				"Se algum mudou depois da prévia, não apaga nenhum. " +
				RESULTS +
				"O change_id desfaz o lote inteiro.",
			inputSchema: z.strictObject({ resource_names: names, confirm_token: z.string() }),
			annotations: OVERWRITES,
		},
		({ resource_names, confirm_token }) =>
			reply(ctx, async () => {
				const { outcomes, change } = await confirmDeleteMany(ctx, resource_names, confirm_token);
				return report(outcomes, change?.id);
			}),
	);
};
