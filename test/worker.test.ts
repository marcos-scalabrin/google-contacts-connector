/**
 * O Worker compilado, no mesmo motor da Cloudflare (workerd), do login à junção.
 * Faz o papel do Claude (registro, PKCE, token) e do navegador (cookies).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { FakeGoogle } from "./fake-google.ts";

const ORIGIN = "https://conector.example";
const BACK = "https://claude.example/volta";
const google = new FakeGoogle();
let worker: Miniflare;

const start = (allowed: string) =>
	new Miniflare(convertV4MiniflareOptions({
		modules: true,
		scriptPath: "dist/index.js",
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["global_fetch_strictly_public"],
		kvNamespaces: ["OAUTH_KV"],
		bindings: {
			GOOGLE_CLIENT_ID: "id-do-google",
			GOOGLE_CLIENT_SECRET: "segredo-do-google",
			CONNECTOR_SECRET: "segredo-de-teste-com-mais-de-32-caracteres",
			ALLOWED_EMAILS: allowed,
		},
		outboundService: async (request: any) => {
			const body = request.method === "GET" ? undefined : await request.arrayBuffer();
			const headers = Object.fromEntries(request.headers);
			const response = await google.fetch(request.url, { method: request.method, headers, body });
			return response as any;
		},
	}));
const call = (path: string, init: RequestInit = {}) =>
	worker.dispatchFetch(new URL(path, ORIGIN).href, { redirect: "manual", ...init } as any) as unknown as Promise<Response>;
const form = (data: Record<string, string>) => ({ method: "POST", body: new URLSearchParams(data) });
const cookiesOf = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

before(() => {
	worker = start("ana@example.com, outra@example.com");
});
after(() => worker.dispose());

const verifier = "v".repeat(64);
async function openConsent(name = "Claude") {
	const registered = await call("/register", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ client_name: name, redirect_uris: [BACK], token_endpoint_auth_method: "none" }),
	});
	const { client_id } = (await registered.json()) as { client_id: string };
	const page = await call(
		`/authorize?${new URLSearchParams({
			response_type: "code",
			client_id,
			redirect_uri: BACK,
			state: "estado-do-claude",
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			code_challenge_method: "S256",
			resource: `${ORIGIN}/mcp`,
		})}`,
	);
	const html = await page.text();
	return { client_id, page, html, cookie: cookiesOf(page), handle: /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "" };
}
async function toGoogle() {
	const consent = await openConsent();
	const approved = await call("/authorize", { ...form({ handle: consent.handle, decision: "allow" }), headers: { Cookie: consent.cookie } });
	const location = new URL(approved.headers.get("Location")!);
	return { ...consent, location, state: location.searchParams.get("state")!, cookie: cookiesOf(approved) };
}

test("sem login, /mcp responde 401 e diz onde entrar", async () => {
	const response = await call("/mcp", { method: "POST", body: "{}" });
	assert.equal(response.status, 401);
	assert.match(response.headers.get("WWW-Authenticate")!, /resource_metadata=/);
	const metadata = (await (await call("/.well-known/oauth-protected-resource/mcp")).json()) as { resource: string };
	assert.equal(metadata.resource, `${ORIGIN}/mcp`);
});

test("a página de acesso escapa o nome do aplicativo e não abre dentro de outra", async () => {
	const { page, html } = await openConsent('<script>alert("oi")</script>');
	assert.ok(!html.includes("<script"), "o nome não vira código");
	assert.match(html, /claude\.example/);
	assert.match(page.headers.get("Content-Security-Policy")!, /frame-ancestors 'none'/);
});

test("aprovar sem o cookie da página é recusado; cancelar volta ao Claude", async () => {
	const { handle, cookie } = await openConsent();
	const forged = await call("/authorize", form({ handle, decision: "allow" }));
	assert.equal(forged.status, 400);
	const denied = await call("/authorize", { ...form({ handle, decision: "deny" }), headers: { Cookie: cookie } });
	const url = new URL(denied.headers.get("Location")!);
	assert.deepEqual([url.origin + url.pathname, url.searchParams.get("error")], [BACK, "access_denied"]);
});

test("a volta do Google só vale no navegador que saiu daqui", async () => {
	const { state } = await toGoogle();
	assert.equal((await call(`/callback?code=c&state=${state}`)).status, 400);
	assert.equal((await call("/callback?code=c&state=inventado")).status, 400);
});

test("do login à junção, e a renovação do acesso", async () => {
	const { client_id, location, state, cookie } = await toGoogle();
	assert.equal(location.host, "accounts.google.com");
	assert.equal(location.searchParams.get("redirect_uri"), `${ORIGIN}/callback`);
	assert.deepEqual(location.searchParams.get("scope")!.split(" "), [
		"openid",
		"email",
		"https://www.googleapis.com/auth/contacts",
		"https://www.googleapis.com/auth/contacts.other.readonly",
	]);

	const back = await call(`/callback?code=codigo&state=${state}`, { headers: { Cookie: cookie } });
	const url = new URL(back.headers.get("Location")!);
	assert.equal(url.searchParams.get("state"), "estado-do-claude");
	const exchange = (data: Record<string, string>) => call("/token", form({ client_id, resource: `${ORIGIN}/mcp`, ...data }));
	const tokens = (await (
		await exchange({
			grant_type: "authorization_code",
			code: url.searchParams.get("code")!,
			redirect_uri: BACK,
			code_verifier: verifier,
		})
	).json()) as { access_token: string; refresh_token: string; expires_in: number };
	assert.ok(tokens.expires_in < 3600 && tokens.expires_in > 3000, "vence antes do token do Google");

	const connect = async (token: string) => {
		const client = new Client({ name: "teste", version: "1" });
		await client.connect(
			new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
				fetch: (to, init) =>
					call(String(to), { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Authorization: `Bearer ${token}` } }),
			}),
		);
		return async (name: string, args: Record<string, unknown> = {}) => {
			const result = await client.callTool({ name, arguments: args });
			const text = (result.content as { text: string }[])[0]!.text;
			assert.ok(!result.isError, text);
			return JSON.parse(text);
		};
	};
	const use = await connect(tokens.access_token);
	const [a, b] = [
		await use("create_contact", { given_name: "Ana", emails: [{ value: "a@x.com" }] }),
		await use("create_contact", { given_name: "Ana", phones: [{ value: "+55 11 90000-0001" }] }),
	].map((r) => r.created.resource_name);
	const { confirm_token } = await use("preview_merge_contacts", { keep: a, duplicates: [b] });
	const merged = await use("merge_contacts", { keep: a, duplicates: [b], confirm_token });
	assert.equal(merged.status, "done");
	assert.equal(merged.account, "ana@example.com");
	assert.equal(google.contacts.size, 1);
	await use("undo_change", { change_id: (await use("list_changes")).changes[0].change_id });
	assert.equal(google.contacts.size, 2);

	const renewed = (await (await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).json()) as typeof tokens;
	const again = await connect(renewed.access_token);
	assert.equal((await again("list_contacts")).total, 2);

	google.refreshTokens.clear();
	const revoked = await exchange({ grant_type: "refresh_token", refresh_token: renewed.refresh_token });
	assert.equal(((await revoked.json()) as { error: string }).error, "invalid_grant");
	google.refreshTokens.add("refresh-1");
});

test("tirar a conta da lista corta quem já estava conectado", async () => {
	const kv = async () => (await worker.getKVNamespace("OAUTH_KV")) as any;
	const { client_id, state, cookie } = await toGoogle();
	const back = await call(`/callback?code=codigo&state=${state}`, { headers: { Cookie: cookie } });
	const code = new URL(back.headers.get("Location")!).searchParams.get("code")!;
	const exchange = (data: Record<string, string>) => call("/token", form({ client_id, resource: `${ORIGIN}/mcp`, ...data }));
	const tokens = (await (
		await exchange({ grant_type: "authorization_code", code, redirect_uri: BACK, code_verifier: verifier })
	).json()) as { access_token: string; refresh_token: string };
	// Mesmo KV, outra lista.
	const old = await kv();
	const saved = await Promise.all(
		((await old.list()).keys as { name: string }[]).map(async ({ name }) => [name, await old.getWithMetadata(name)] as const),
	);
	await worker.dispose();
	worker = start("outra@example.com");
	const fresh = await kv();
	for (const [name, { value, metadata }] of saved) await fresh.put(name, value, { metadata });

	const denied = await call("/mcp", {
		method: "POST",
		headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	});
	assert.equal(denied.status, 403);
	const refreshed = await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
	assert.equal(((await refreshed.json()) as { error: string }).error, "invalid_grant");
});

test("conta fora da lista não entra", async () => {
	await worker.dispose();
	worker = start("outra@example.com");
	const { state, cookie } = await toGoogle();
	const response = await call(`/callback?code=codigo&state=${state}`, { headers: { Cookie: cookie } });
	assert.equal(response.status, 403);
	assert.match(await response.text(), /não pode usar o conector/);
});

test("lista vazia não libera ninguém: o conector nem atende", async () => {
	await worker.dispose();
	worker = start(" ");
	for (const path of ["/", "/mcp", "/authorize", "/register"]) {
		const response = await call(path);
		assert.equal(response.status, 503);
		assert.match(await response.text(), /Falta definir: ALLOWED_EMAILS/);
	}
});
