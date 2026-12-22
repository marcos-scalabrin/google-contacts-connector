/** Histórico e desfazer. */
import { z } from "zod";
import { undo } from "../actions.ts";
import { KEEP_DAYS } from "../backup.ts";
import { OVERWRITES, READS, type Register, reply } from "./shared.ts";

export const registerUndo: Register = (server, ctx) => {
	server.registerTool(
		"list_changes",
		{
			title: "Mudanças recentes",
			description:
				`Lista o que este conector mudou nos últimos ${KEEP_DAYS} dias, do mais novo para o mais antigo. ` +
				"Uma mudança de menos de um minuto pode ainda não aparecer. Contatos e marcadores criados não entram na lista.",
			inputSchema: z.strictObject({ limit: z.number().int().min(1).max(30).default(10) }),
			annotations: READS,
		},
		({ limit }) =>
			reply(ctx, async () => ({
				changes: (await ctx.backups.recent(limit)).map((c) => ({
					change_id: c.id,
					at: new Date(c.at).toISOString(),
					what: c.summary,
					undone: c.undone ?? false,
				})),
			})),
	);

	server.registerTool(
		"undo_change",
		{
			title: "Desfazer",
			description:
				"Desfaz uma mudança: volta os valores de antes, recria contatos e marcadores apagados e reverte mudanças em marcadores. " +
				"Se o contato mudou de novo depois, recusa e explica. Só use force com o sim da pessoa, porque ele descarta a mudança mais nova.",
			inputSchema: z.strictObject({
				change_id: z.string().regex(/^\d{13}-[0-9a-f]{8}$/, "Use o change_id que a mudança devolveu"),
				force: z.boolean().default(false),
			}),
			annotations: OVERWRITES,
		},
		({ change_id, force }) =>
			reply(ctx, async () => {
				const { change, restored, notes, redo } = await undo(ctx, change_id, force);
				return {
					undone: change.summary,
					...(restored.length && { recreated: restored }),
					...(notes.length && { notes }),
					redo_change_id: redo,
				};
			}),
	);
};
