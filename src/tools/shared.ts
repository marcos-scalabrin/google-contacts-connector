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
/** Busca algo num site escolhido no pedido: não muda contato, mas o aplicativo deve perguntar. */
export const FETCHES = { ...hints(false, false, true), openWorldHint: true };
export const OVERWRITES_AND_FETCHES = { ...OVERWRITES, openWorldHint: true };

export const contact = z
	.string()
	.regex(/^people\/(?!me$)\w[\w-]*$/, "Use o resource_name, no formato people/c123")
	.describe("resource_name do contato, como people/c123");

/** Chave para a resposta levar também uma imagem, além do texto. */
export const IMAGE = Symbol("imagem");
type Answer = Record<string, unknown> & { [IMAGE]?: { data: string; mimeType: string } };

/** Toda resposta diz de qual conta é: quem tem duas conexões não se confunde. */
export async function reply(ctx: Context, run: () => Promise<Answer>) {
	try {
		const result = await run();
		const text = JSON.stringify({ account: ctx.email, ...result, connector_update: notice(ctx) }, null, 1);
		const image = result[IMAGE];
		return { content: [{ type: "text" as const, text }, ...(image ? [{ type: "image" as const, ...image }] : [])] };
	} catch (err) {
		return { content: [{ type: "text" as const, text: explain(err) }], isError: true };
	}
}

/** Paginação por posição. */
export function page<T>(all: T[], offset: number, limit: number) {
	const next = offset + limit;
	return { items: all.slice(offset, next), next_offset: next < all.length ? next : undefined };
}
