/** Achar e juntar duplicados. */
import { z } from "zod";
import { confirmMerge, previewMerge } from "../actions.ts";
import { KEEP_DAYS } from "../backup.ts";
import { full, nameOf } from "../contact.ts";
import { allContacts, findDuplicates } from "../duplicates.ts";
import { OVERWRITES, READS, type Register, contact, page, reply } from "./shared.ts";

const who = {
	keep: contact.describe("Contato que fica. O nome dele prevalece"),
	duplicates: z.array(contact).min(1).max(4).describe("Contatos que entram nele e depois são apagados"),
};

export const registerDuplicates: Register = (server, ctx) => {
	server.registerTool(
		"find_duplicates",
		{
			title: "Achar duplicados",
			description:
				"Compara todos os contatos salvos. strong: e-mail ou telefone igual. weak: só o nome igual, pode ser homônimo. " +
				"Um telefone ou e-mail que mais de 5 contatos dividem só conta para quem também tem o mesmo nome. " +
				"Nem todo grupo é a mesma pessoa: um casal pode dividir o telefone. Confira antes de juntar.",
			inputSchema: z.strictObject({
				strength: z.enum(["all", "strong", "weak"]).default("all"),
				limit: z.number().int().min(1).max(50).default(20),
				offset: z.number().int().min(0).default(0),
			}),
			annotations: READS,
		},
		({ strength, limit, offset }) =>
			reply(ctx, async () => {
				const people = await allContacts(ctx.api);
				const all = findDuplicates(people);
				const count = (s: string) => all.filter((g) => g.strength === s).length;
				const { items, next_offset } = page(
					all.filter((g) => strength === "all" || g.strength === strength),
					offset,
					limit,
				);
				return { compared: people.length, strong: count("strong"), weak: count("weak"), groups: items, next_offset };
			}),
	);

	server.registerTool(
		"preview_merge_contacts",
		{
			title: "Prévia de juntar",
			description:
				"Mostra como fica o contato, o que ele ganha (added), o que não cabe nele (left_out) e quem seria apagado. Não grava nada. " +
				"Mostre isso à pessoa, com o left_out inteiro, e espere o sim dela para esta junção.",
			inputSchema: z.strictObject(who),
			annotations: READS,
		},
		({ keep, duplicates }) =>
			reply(ctx, async () => {
				const preview = await previewMerge(ctx, keep, duplicates);
				return {
					keep: nameOf(preview.keep),
					added: preview.plan.added,
					left_out: preview.plan.left_out,
					result: full(preview.result),
					would_delete: preview.others.map(full),
					undo: `Dá para desfazer por ${KEEP_DAYS} dias. Quem foi apagado volta com outro resource_name.`,
					confirm_token: preview.token,
				};
			}),
	);

	server.registerTool(
		"merge_contacts",
		{
			title: "Juntar contatos",
			description:
				"Junta os duplicados num contato só. Precisa do confirm_token de preview_merge_contacts, com os mesmos contatos na mesma ordem, e do sim da pessoa para esta junção. " +
				"Grava os dados, confere no Google e só então apaga os duplicados. Se algum mudou depois da prévia, não altera nada.",
			inputSchema: z.strictObject({ ...who, confirm_token: z.string() }),
			annotations: OVERWRITES,
		},
		({ keep, duplicates, confirm_token }) =>
			reply(ctx, async () => {
				const { contact, change, deleted, kept } = await confirmMerge(ctx, keep, duplicates, confirm_token);
				return {
					status: kept.length ? "partial" : "done",
					change_id: change.id,
					deleted,
					...(kept.length && {
						not_deleted: kept,
						next_step:
							"Quem não foi apagado continua inteiro. Para terminar, faça uma prévia nova com quem sobrou. Para voltar ao começo, use undo_change.",
					}),
					contact: full(contact),
				};
			}),
	);
};
