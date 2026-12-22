/** Marcadores. */
import { z } from "zod";
import { changeLabelMembers, confirmLabelDeletion, previewLabelDeletion, renameLabel } from "../actions.ts";
import { KEEP_DAYS } from "../backup.ts";
import { brief } from "../contact.ts";
import { type Label, allLabels, createLabel, findLabel, isOwn, membersOf } from "../labels.ts";
import type { Person } from "../people-api.ts";
import { ADDS, ADJUSTS, OVERWRITES, READS, type Register, contact, page, reply } from "./shared.ts";

const label = z.string().trim().min(1).describe("Nome do marcador ou resource_name");
const name = z.string().trim().min(1).max(200);
const show = (l: Label) => ({ resource_name: l.resourceName, name: l.formattedName ?? l.name, contacts: l.memberCount ?? 0 });

export const registerLabels: Register = (server, ctx) => {
	server.registerTool(
		"list_labels",
		{
			title: "Listar marcadores",
			description: "Lista os marcadores e quantos contatos há em cada um.",
			inputSchema: z.strictObject({}),
			annotations: READS,
		},
		() =>
			reply(ctx, async () => {
				const all = await allLabels(ctx.api);
				return {
					labels: all.filter(isOwn).map(show),
					google_groups: all.filter((l) => !isOwn(l) && l.memberCount).map(show),
				};
			}),
	);

	server.registerTool(
		"list_label_contacts",
		{
			title: "Ver quem está num marcador",
			description: "Lista os contatos de um marcador.",
			inputSchema: z.strictObject({
				label,
				limit: z.number().int().min(1).max(200).default(50),
				offset: z.number().int().min(0).default(0),
			}),
			annotations: READS,
		},
		({ label, limit, offset }) =>
			reply(ctx, async () => {
				const found = await findLabel(ctx.api, label);
				const members = await membersOf(ctx.api, found);
				const { items, next_offset } = page(members, offset, limit);
				const { responses = [] } = items.length
					? await ctx.api.get<{ responses?: { person?: Person }[] }>("people:batchGet", {
							resourceNames: items,
							personFields: "names,emailAddresses,phoneNumbers,organizations,metadata",
						})
					: {};
				return {
					label: show(found),
					contacts: responses.flatMap(({ person }) => (person ? [brief(person)] : [])),
					next_offset,
				};
			}),
	);

	server.registerTool(
		"create_label",
		{
			title: "Criar marcador",
			description: "Cria um marcador vazio. Para pôr gente nele, use change_label_contacts.",
			inputSchema: z.strictObject({ name }),
			annotations: ADDS,
		},
		({ name }) => reply(ctx, async () => ({ created: show(await createLabel(ctx.api, name)) })),
	);

	server.registerTool(
		"rename_label",
		{
			title: "Renomear marcador",
			description: "Muda o nome de um marcador. Quem está nele continua. Devolve um change_id para desfazer.",
			inputSchema: z.strictObject({ label, new_name: name }),
			annotations: ADJUSTS,
		},
		({ label, new_name }) =>
			reply(ctx, async () => {
				const renamed = await renameLabel(ctx, label, new_name);
				return { change_id: renamed.change.id, label: renamed.label.resourceName, name: renamed.label.name };
			}),
	);

	server.registerTool(
		"change_label_contacts",
		{
			title: "Pôr e tirar gente de um marcador",
			description: "Põe e tira contatos de um marcador. Tirar não apaga o contato. Devolve um change_id para desfazer.",
			inputSchema: z.strictObject({
				label,
				add: z.array(contact).max(500).default([]),
				remove: z.array(contact).max(500).default([]),
			}),
			annotations: ADJUSTS,
		},
		({ label, add, remove }) =>
			reply(ctx, async () => {
				const r = await changeLabelMembers(ctx, label, add, remove);
				return {
					change_id: r.change?.id,
					label: r.label.name,
					added: r.added,
					removed: r.removed,
					...(r.missing.length && { not_found: r.missing }),
					...(r.stuck.length && { kept_in_their_only_label: r.stuck }),
				};
			}),
	);

	server.registerTool(
		"preview_delete_label",
		{
			title: "Prévia de apagar marcador",
			description:
				"Mostra o marcador que seria apagado e quantos contatos o perdem, e devolve o confirm_token. Não apaga nada. " +
				"Os contatos ficam sempre. Mostre à pessoa e espere o sim dela para este marcador.",
			inputSchema: z.strictObject({ label }),
			annotations: READS,
		},
		({ label }) =>
			reply(ctx, async () => {
				const { label: found, members, alone, token } = await previewLabelDeletion(ctx, label);
				const listed = found.memberCount ?? 0;
				return {
					would_delete: show(found),
					contacts_that_lose_it: members.length,
					contacts_deleted: 0,
					...(alone.length && {
						moved_to_my_contacts: alone.length,
						why_moved: "Só têm este marcador. Vão antes para Meus contatos, para não ficarem sem grupo.",
					}),
					...(listed > members.length && {
						warning: `O Google conta ${listed} contatos, mas só listou ${members.length}. O desfazer só devolve o marcador a esses.`,
					}),
					undo: `Dá para desfazer por ${KEEP_DAYS} dias: o marcador volta com as mesmas pessoas, com outro resource_name.`,
					confirm_token: token,
				};
			}),
	);

	server.registerTool(
		"delete_label",
		{
			title: "Apagar marcador",
			description:
				"Apaga um marcador e mantém todos os contatos dele. Precisa do confirm_token de preview_delete_label e do sim da pessoa para este marcador. " +
				"Se o nome ou as pessoas mudaram depois da prévia, não apaga. Devolve um change_id para desfazer.",
			inputSchema: z.strictObject({ label, confirm_token: z.string() }),
			annotations: OVERWRITES,
		},
		({ label, confirm_token }) =>
			reply(ctx, async () => {
				const { label: gone, members, alone, change } = await confirmLabelDeletion(ctx, label, confirm_token);
				return {
					change_id: change.id,
					deleted_label: gone.name,
					contacts_that_lost_it: members.length,
					contacts_deleted: 0,
					...(alone.length && { moved_to_my_contacts: alone.length }),
				};
			}),
	);
};
