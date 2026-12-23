/** Liga o servidor de verdade, com o protocolo MCP de verdade, ao Google de mentira. */
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Backups, type Storage } from "../src/backup.ts";
import { Confirmer } from "../src/confirm.ts";
import type { Session } from "../src/google-login.ts";
import { PeopleApi } from "../src/people-api.ts";
import { Rules } from "../src/rules.ts";
import { createServer } from "../src/server.ts";
import { VERSION } from "../src/version.ts";
import { FakeGoogle } from "./fake-google.ts";

export const SECRET = "segredo-de-teste-com-mais-de-32-caracteres";

export class MemoryStorage implements Storage {
	data = new Map<string, { value: string; ttl?: number }>();
	broken = false;
	async get(key: string) {
		return this.data.get(key)?.value ?? null;
	}
	async put(key: string, value: string, options?: { expirationTtl: number }) {
		if (this.broken) throw new Error("KV fora do ar");
		this.data.set(key, { value, ttl: options?.expirationTtl });
	}
	async delete(key: string) {
		this.data.delete(key);
	}
	async list({ prefix, limit }: { prefix: string; limit: number }) {
		const names = [...this.data.keys()].filter((k) => k.startsWith(prefix)).sort();
		return { keys: names.slice(0, limit).map((name) => ({ name })) };
	}
}

export async function setup(
	account = "conta-1",
	storage = new MemoryStorage(),
	google = new FakeGoogle(),
	connectedWith: string | undefined = VERSION,
	photoSites: string[] = [],
) {
	globalThis.fetch = google.fetch as typeof fetch;
	const session: Session = {
		account,
		email: `${account}@example.com`,
		accessToken: "token-1",
		refreshToken: "refresh-1",
		expiresAt: Date.now() + 3_600_000,
		scopes: ["https://www.googleapis.com/auth/contacts", "https://www.googleapis.com/auth/contacts.other.readonly"],
	};
	const handler = createMcpHandler(() =>
		createServer({
			api: new PeopleApi(session, { clientId: "id", clientSecret: "secret" }),
			account,
			email: session.email,
			connectedWith: connectedWith || undefined, // "" faz o papel da conexão antiga
			scopes: session.scopes,
			backups: new Backups(storage, SECRET, account),
			confirmer: new Confirmer(SECRET, account),
			rules: new Rules(storage, SECRET, account),
			photoSites,
		}),
	);
	const client = new Client({ name: "teste", version: "1" });
	await client.connect(
		new StreamableHTTPClientTransport(new URL("http://teste/mcp"), {
			fetch: (url, init) => handler.fetch(new Request(url, init)),
		}),
	);

	const raw = async (name: string, args: Record<string, unknown> = {}) => {
		const result = await client.callTool({ name, arguments: args });
		return { failed: !!result.isError, text: (result.content as { text: string }[])[0]!.text };
	};
	/** Chama a ferramenta e espera que dê certo. */
	const call = async (name: string, args?: Record<string, unknown>): Promise<any> => {
		const { failed, text } = await raw(name, args);
		assert.ok(!failed, `${name} falhou: ${text}`);
		return JSON.parse(text);
	};
	/** Chama a ferramenta e espera que recuse. */
	const refuse = async (name: string, args: Record<string, unknown>, reason: RegExp) => {
		const { failed, text } = await raw(name, args);
		assert.ok(failed, `${name} deveria recusar, mas devolveu: ${text}`);
		assert.match(text, reason);
	};
	/** Prévia e junção, como o Claude faz. */
	const merge = async (keep: string, ...duplicates: string[]) => {
		const preview = await call("preview_merge_contacts", { keep, duplicates });
		return { preview, result: await call("merge_contacts", { keep, duplicates, confirm_token: preview.confirm_token }) };
	};
	return { google, storage, client, call, refuse, merge };
}

/** Só os valores de um campo, para comparar sem os enfeites. */
export const values = (google: FakeGoogle, name: string, field: "emailAddresses" | "phoneNumbers" | "nicknames" | "urls") =>
	google.contacts.get(name)?.fields[field]?.map((i) => i.value);
