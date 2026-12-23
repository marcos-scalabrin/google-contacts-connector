import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Context } from "../actions.ts";
import { explain } from "../errors.ts";
import { notice } from "../releases.ts";

export type Register = (server: McpServer, ctx: Context) => void;

/** O Claude pede confirmação conforme estas marcas, então elas têm que ser honestas. */
const hints = (readOnly: boolean, destructive: boolean, idempotent: boolean) => ({
	readOnlyHint: readOnly,
	destructiveHint: destructive,
	idempotentHint: idempotent,
	openWorldHint: false,
});
export const READS = hints(true, false, true);
export const ADDS = hints(false, false, false);
export const ADJUSTS = hints(false, false, true);
export const OVERWRITES = hints(false, true, false);

export const contact = z
	.string()
	.regex(/^people\/(?!me$)\w[\w-]*$/, "Use o resource_name, no formato people/c123")
	.describe("resource_name do contato, como people/c123");

/** Toda resposta diz de qual conta é: quem tem duas conexões não se confunde. */
export async function reply(ctx: Context, run: () => Promise<Record<string, unknown>>) {
	try {
		const result = await run();
		const text = JSON.stringify({ account: ctx.email, ...result, connector_update: notice(ctx) }, null, 1);
		return { content: [{ type: "text" as const, text }] };
	} catch (err) {
		return { content: [{ type: "text" as const, text: explain(err) }], isError: true };
	}
}

/** Paginação por posição. */
export function page<T>(all: T[], offset: number, limit: number) {
	const next = offset + limit;
	return { items: all.slice(offset, next), next_offset: next < all.length ? next : undefined };
}
