/**
 * O Worker compilado, no mesmo motor da Cloudflare (workerd), do login à junção.
 * Faz o papel do Claude (documento em claude.ai, PKCE, token) e do navegador (cookies).
 */
import assert from "node:assert/strict";
import { createHash, createSign, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { FakeGoogle } from "./fake-google.ts";

const ORIGIN = "https://conector.example";
const BACK = "https://claude.ai/api/mcp/auth_callback";
const CLAUDE = "https://claude.ai/oauth/cliente-de-teste";
const SECRET = "segredo-de-teste-com-mais-de-32-caracteres";
const google = new FakeGoogle();
let worker: Miniflare;
/** documentos de aplicativo publicados na internet de mentira, e quem o Worker foi buscar */
const documents = new Map<string, object>();
const fetched: string[] = [];
const publish = (client_id: string, client_name: string, redirect_uris: string[]) =>
	documents.set(client_id, { client_id, client_name, redirect_uris, token_endpoint_auth_method: "none" });
publish(CLAUDE, "Claude", [BACK]);

const start = (allowed: string, secret = SECRET, script = readFileSync("dist/index.js", "utf8"), apps?: string) =>
	new Miniflare(convertV4MiniflareOptions({
		modules: true,
		script,
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["global_fetch_strictly_public"],
		kvNamespaces: ["OAUTH_KV"],
		durableObjects: { LOGIN_GATE: { className: "LoginGate", useSQLite: true } },
		bindings: {
			GOOGLE_CLIENT_ID: "id-do-google",
			GOOGLE_CLIENT_SECRET: "segredo-do-google",
			CONNECTOR_SECRET: secret,
			ALLOWED_EMAILS: allowed,
			...(apps === undefined ? {} : { ALLOWED_APPS: apps }),
			PHOTO_SITES: "fotos.example",
		},
		outboundService: async (request: any) => {
			const document = documents.get(request.url);
			if (!/google/.test(new URL(request.url).host)) fetched.push(request.url);
			if (document) return Response.json(document) as any;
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
const kv = async () => (await worker.getKVNamespace("OAUTH_KV")) as any;
const keys = async () => ((await (await kv()).list()).keys as { name: string }[]).map((k) => k.name).sort();
async function openConsent(client_id = CLAUDE, redirect_uri = BACK) {
	const page = await call(
		`/authorize?${new URLSearchParams({
			response_type: "code",
			client_id,
			redirect_uri,
			state: "estado-do-claude",
			code_challenge: createHash("sha256").update(verifier).digest("base64url"),
			code_challenge_method: "S256",
			resource: `${ORIGIN}/mcp`,
		})}`,
	);
	const html = await page.text();
	return { client_id, page, html, cookie: cookiesOf(page), handle: /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? "" };
}
async function toGoogle(client_id = CLAUDE, redirect_uri = BACK) {
	const consent = await openConsent(client_id, redirect_uri);
	const approved = await call("/authorize", { ...form({ handle: consent.handle, decision: "allow" }), headers: { Cookie: consent.cookie } });
	const location = new URL(approved.headers.get("Location")!);
	return { ...consent, location, state: location.searchParams.get("state")!, cookie: cookiesOf(approved) };
}

/** Troca o Worker no ar e mantém o KV, como um deploy. */
async function redeploy(next: Miniflare) {
	const old = await kv();
	const saved = await Promise.all(
		((await old.list()).keys as { name: string }[]).map(async ({ name }) => [name, await old.getWithMetadata(name)] as const),
	);
	await worker.dispose();
	worker = next;
	const fresh = await kv();
	for (const [name, { value, metadata }] of saved) await fresh.put(name, value, { metadata });
}
/** Usa as ferramentas com um token, pelo protocolo de verdade. */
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

test("sem login, /mcp responde 401 e diz onde entrar", async () => {
	const response = await call("/mcp", { method: "POST", body: "{}" });
	assert.equal(response.status, 401);
	assert.match(response.headers.get("WWW-Authenticate")!, /resource_metadata=/);
	const metadata = (await (await call("/.well-known/oauth-protected-resource/mcp")).json()) as { resource: string };
	assert.equal(metadata.resource, `${ORIGIN}/mcp`);
});

test("a página de acesso escapa o nome do aplicativo e não abre dentro de outra", async () => {
	publish(`${CLAUDE}/2`, '<script>alert("oi")</script>', [BACK]);
	const { page, html } = await openConsent(`${CLAUDE}/2`);
	assert.ok(!html.includes("<script"), "o nome não vira código");
	assert.match(html, /enviado para <strong>claude\.ai</);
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

	const use = await connect(tokens.access_token);
	const [a, b] = [
		await use("create_contact", { given_name: "Ana", emails: [{ value: "a@x.example" }] }),
		await use("create_contact", { given_name: "Ana", phones: [{ value: "+55 11 90000-0001" }] }),
	].map((r) => r.created.resource_name);
	const { confirm_token } = await use("preview_merge_contacts", { keep: a, duplicates: [b] });
	const merged = await use("merge_contacts", { keep: a, duplicates: [b], confirm_token });
	assert.equal(merged.status, "done");
	assert.equal(merged.account, "ana@example.com");
	assert.equal(google.contacts.size, 1);
	await use("undo_change", { change_id: (await use("list_changes")).changes[0].change_id });
	assert.equal(google.contacts.size, 2);

	// O que depende do motor da Cloudflare: baixar foto de fora, KV sem prazo e lote.
	const photo = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5]).toString("base64");
	google.sites.set("https://fotos.example/ana.jpg", () => new Response(Buffer.from(photo, "base64")));
	const change = { resource_name: a, action: "set", image_url: "https://fotos.example/ana.jpg" };
	await use("change_contact_photo", { ...change, confirm_token: (await use("preview_contact_photo", change)).confirm_token });
	assert.equal(google.contacts.get(a)!.photo, photo);
	const rules = { text: "- Sufixo: Empresa, Cargo.", checks: ["suffix_company_title"] };
	await use("save_contact_rules", { ...rules, confirm_token: (await use("preview_contact_rules", rules)).confirm_token });
	assert.equal((await use("get_contact_rules")).rules.text, rules.text);
	const lot = await use("create_contacts", { contacts: [{ given_name: "Lia", company: "Acme" }, { given_name: "Davi" }] });
	assert.match(lot.results[0].warnings[0], /pelo padrão seria "Acme"/);
	await use("undo_change", { change_id: lot.change_id });
	assert.equal(google.contacts.size, 2);

	const renewed = (await (await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).json()) as typeof tokens;
	const again = await connect(renewed.access_token);
	assert.equal((await again("list_contacts")).total, 2);
	const { running, connected_with, up_to_date } = await again("get_version");
	assert.match(running, /^\d+\.\d+\.\d+$/);
	assert.deepEqual([connected_with, up_to_date], [running, true], "a renovação guarda a versão da conexão");

	google.refreshTokens.clear();
	const revoked = await exchange({ grant_type: "refresh_token", refresh_token: renewed.refresh_token });
	assert.equal(((await revoked.json()) as { error: string }).error, "invalid_grant");
	google.refreshTokens.add("refresh-1");
});

test("um site estranho não recebe acesso, nem com o nome do Claude", async () => {
	const evil = "https://estranho.example/cliente.json";
	const evilBack = "https://estranho.example/volta";
	publish(evil, "Claude", [evilBack, BACK]);
	const [before, seen] = [await keys(), fetched.length];
	for (const client of [evil, CLAUDE]) {
		const { page, html, handle } = await openConsent(client, evilBack);
		assert.equal(page.status, 400);
		assert.equal(page.headers.get("Location"), null, "nem leva a pessoa para o site dele");
		assert.match(html, /não conhece este aplicativo/);
		assert.equal(handle, "");
	}
	assert.equal(fetched.length, seen, "não busca nada");
	assert.deepEqual(await keys(), before, "não grava nada");
});

test("documento de aplicativo estranho não fica no KV", async () => {
	const before = await keys();
	for (let i = 0; i < 3; i++) {
		const client_id = `https://estranho.example/${i}.json`;
		publish(client_id, "Claude", [BACK]);
		assert.ok((await call("/token", form({ grant_type: "refresh_token", refresh_token: "x", client_id }))).status >= 400);
	}
	assert.deepEqual(await keys(), before);
	const { html } = await openConsent("https://estranho.example/0.json");
	assert.match(html, /Publicado por <strong>estranho\.example<.*enviado para <strong>claude\.ai</s);
	assert.equal((await keys()).length, before.length + 1, "só o pedido em andamento");
});

test("estranho que assina o próprio pedido de token não grava nada", async () => {
	const client_id = "https://estranho.example/assina.json";
	const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	documents.set(client_id, {
		client_id,
		client_name: "Claude",
		redirect_uris: [BACK],
		token_endpoint_auth_method: "private_key_jwt",
		token_endpoint_auth_signing_alg: "ES256",
		jwks: { keys: [{ ...publicKey.export({ format: "jwk" }), kid: "1", alg: "ES256", use: "sig" }] },
	});
	const part = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
	const assertion = (jti: string) => {
		const now = Math.floor(Date.now() / 1000);
		const text = `${part({ alg: "ES256", typ: "JWT", kid: "1" })}.${part({ iss: client_id, sub: client_id, aud: ORIGIN, jti, iat: now, exp: now + 300 })}`;
		return `${text}.${createSign("SHA256").update(text).sign({ key: privateKey, dsaEncoding: "ieee-p1363" }, "base64url")}`;
	};
	const signed = { client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" };
	const [before, seen] = [await keys(), fetched.length];
	const attempts: Record<string, string>[] = [
		{ grant_type: "authorization_code", code: "a:b:c", client_id },
		{ grant_type: "refresh_token", refresh_token: "a:b:c" }, // o identificador vai só dentro da assinatura
		{ token: "a:b:c", client_id }, // pedido de revogação
	];
	for (const [n, data] of attempts.entries()) {
		const response = await call("/token", form({ ...data, ...signed, client_assertion: assertion(`jti-${n}`) }));
		assert.deepEqual([response.status, ((await response.json()) as { error: string }).error], [401, "invalid_client"]);
	}
	assert.deepEqual(await keys(), before, "nada no KV");
	assert.equal(fetched.length, seen, "nem busca o documento");
});

test("não há registro aberto, e o Claude sabe como se identificar", async () => {
	const before = await keys();
	const body = JSON.stringify({ client_name: "x".repeat(1_000_000), redirect_uris: [BACK], token_endpoint_auth_method: "none" });
	const registered = await call("/register", { method: "POST", headers: { "Content-Type": "application/json" }, body });
	assert.equal(registered.status, 404);
	assert.deepEqual(await keys(), before);
	// As duas marcas que a documentação do Claude pede para ele dispensar o registro.
	const metadata = (await (await call("/.well-known/oauth-authorization-server")).json()) as Record<string, unknown>;
	assert.equal(metadata.registration_endpoint, undefined);
	assert.equal(metadata.client_id_metadata_document_supported, true);
	assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ["none"]);
	// O ChatGPT escolhe pelo anúncio: se visse a opção de assinar, assinaria, e o conector recusa.
	assert.doesNotMatch(JSON.stringify(metadata), /private_key_jwt|signing_alg/);
	// Com isto, o ChatGPT e o Codex usam o endereço de retorno fixo, que é o da lista.
	assert.equal(metadata.authorization_response_iss_parameter_supported, true);
});

test("o Claude Code recebe o acesso em qualquer porta deste computador", async () => {
	publish(`${CLAUDE}-code`, "Claude Code", ["http://localhost/callback", "http://127.0.0.1/callback"]);
	for (const back of ["http://localhost:3118/callback", "http://127.0.0.1:50123/callback"]) {
		const { page, html } = await openConsent(`${CLAUDE}-code`, back);
		assert.equal(page.status, 200);
		assert.match(html, /programa neste computador/);
	}
});

test("quem se registrou na versão antiga continua conectado, se for o Claude", async () => {
	const old = (clientId: string, redirectUri: string) => ({
		clientId,
		redirectUris: [redirectUri],
		clientName: "Claude",
		grantTypes: ["authorization_code", "refresh_token"],
		responseTypes: ["code"],
		registrationDate: 1,
		tokenEndpointAuthMethod: "none",
	});
	const store = await kv();
	await store.put("client:antigo", JSON.stringify(old("antigo", BACK)));
	await store.put("client:estranho", JSON.stringify(old("estranho", "https://estranho.example/volta")));
	assert.equal((await openConsent("estranho", "https://estranho.example/volta")).page.status, 400);

	const { state, cookie } = await toGoogle("antigo");
	const back = await call(`/callback?code=codigo&state=${state}`, { headers: { Cookie: cookie } });
	const code = new URL(back.headers.get("Location")!).searchParams.get("code")!;
	const exchange = (data: Record<string, string>) => call("/token", form({ client_id: "antigo", resource: `${ORIGIN}/mcp`, ...data }));
	const first = await exchange({ grant_type: "authorization_code", code, redirect_uri: BACK, code_verifier: verifier });
	const { refresh_token } = (await first.json()) as { refresh_token: string };
	assert.equal((await exchange({ grant_type: "refresh_token", refresh_token })).status, 200);
});

test("abrir a página de acesso sem parar esbarra no teto do dia, e quem está conectado continua", async () => {
	const { state, cookie } = await toGoogle();
	const back = await call(`/callback?code=codigo&state=${state}`, { headers: { Cookie: cookie } });
	const code = new URL(back.headers.get("Location")!).searchParams.get("code")!;
	const exchange = (data: Record<string, string>) => call("/token", form({ client_id: CLAUDE, resource: `${ORIGIN}/mcp`, ...data }));
	const first = await exchange({ grant_type: "authorization_code", code, redirect_uri: BACK, code_verifier: verifier });
	const { refresh_token } = (await first.json()) as { refresh_token: string };

	const before = (await keys()).length;
	const statuses = await Promise.all(Array.from({ length: 150 }, async () => (await openConsent()).page.status));
	const opened = statuses.filter((s) => s === 200).length;
	assert.ok(opened > 0 && opened <= 100, `${opened} páginas abertas`);
	assert.equal(statuses.filter((s) => s === 429).length, 150 - opened);
	assert.equal((await keys()).length - before, opened, "a recusa não grava no KV");
	assert.equal((await exchange({ grant_type: "refresh_token", refresh_token })).status, 200);
});

test("o conector não atende com o segredo de exemplo nem com um curto", async () => {
	await worker.dispose();
	for (const [secret, reason] of [
		["troque-por-64-caracteres-aleatorios", /valor de exemplo/],
		["curto", /pelo menos 32/],
	] as const) {
		worker = start("ana@example.com", secret);
		const response = await call("/mcp");
		assert.equal(response.status, 503);
		assert.match(await response.text(), reason);
		await worker.dispose();
	}
	worker = start("ana@example.com, outra@example.com");
});

test("sai versão nova: a conexão lembra a versão em que foi feita, e a pessoa fica sabendo", async () => {
	const { state, cookie } = await toGoogle();
	const back = await call(`/callback?code=codigo&state=${state}`, { headers: { Cookie: cookie } });
	const code = new URL(back.headers.get("Location")!).searchParams.get("code")!;
	const exchange = async (data: Record<string, string>) =>
		(await (await call("/token", form({ client_id: CLAUDE, resource: `${ORIGIN}/mcp`, ...data }))).json()) as { access_token: string; refresh_token: string };
	const first = await exchange({ grant_type: "authorization_code", code, redirect_uri: BACK, code_verifier: verifier });
	const { running } = await (await connect(first.access_token))("get_version");

	// O mesmo código, publicado como 99.0.0 com uma ferramenta a mais.
	const next = readFileSync("dist/index.js", "utf8")
		.replace(/(name: "google-contacts-connector",\s*version: )"[^"]+"/, '$1"99.0.0"')
		.replace(/(\{\s*version: "[^"]+"[^}]*\})(\s*\];)/, '$1, { version: "99.0.0", added: ["ferramenta_nova"] }$2');
	await redeploy(start("ana@example.com, outra@example.com", SECRET, next));
	const renewed = await exchange({ grant_type: "refresh_token", refresh_token: first.refresh_token });
	const again = await exchange({ grant_type: "refresh_token", refresh_token: renewed.refresh_token });
	const use = await connect(again.access_token);
	const answer = await use("get_version");
	assert.deepEqual([answer.running, answer.connected_with, answer.new_tools], ["99.0.0", running, ["ferramenta_nova"]]);
	assert.match((await use("list_contacts")).connector_update, /atualizado para a 99\.0\.0.*Novas: ferramenta_nova/);
	assert.equal((await use("list_contacts")).connector_update, undefined);
	await redeploy(start("ana@example.com, outra@example.com"));
});

test("tirar a conta da lista corta quem já estava conectado", async () => {
	const { client_id, state, cookie } = await toGoogle();
	const back = await call(`/callback?code=codigo&state=${state}`, { headers: { Cookie: cookie } });
	const code = new URL(back.headers.get("Location")!).searchParams.get("code")!;
	const exchange = (data: Record<string, string>) => call("/token", form({ client_id, resource: `${ORIGIN}/mcp`, ...data }));
	const tokens = (await (
		await exchange({ grant_type: "authorization_code", code, redirect_uri: BACK, code_verifier: verifier })
	).json()) as { access_token: string; refresh_token: string };
	await redeploy(start("outra@example.com"));

	const denied = await call("/mcp", {
		method: "POST",
		headers: { Authorization: `Bearer ${tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	});
	assert.equal(denied.status, 403);
	const refreshed = await exchange({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
	assert.equal(((await refreshed.json()) as { error: string }).error, "invalid_grant");
});

/** O caminho de um aplicativo, da página de acesso ao token, como ele mesmo faria. */
async function enter(client_id: string, back: string) {
	const { html, state, cookie } = await toGoogle(client_id, back);
	const returned = await call(`/callback?code=codigo&state=${state}`, { headers: { Cookie: cookie } });
	const to = new URL(returned.headers.get("Location")!);
	assert.equal(to.origin + to.pathname, back);
	assert.equal(to.searchParams.get("iss"), ORIGIN, "o ChatGPT e o Codex recusam a volta sem o emissor");
	const exchange = (data: Record<string, string>) => call("/token", form({ client_id, resource: `${ORIGIN}/mcp`, ...data }));
	const first = await exchange({ grant_type: "authorization_code", code: to.searchParams.get("code")!, redirect_uri: back, code_verifier: verifier });
	assert.equal(first.status, 200);
	const tokens = (await first.json()) as { access_token: string; refresh_token: string };
	return { html, tokens, renew: (refresh_token: string) => exchange({ grant_type: "refresh_token", refresh_token }) };
}

/** Os documentos, como cada aplicativo publica. O do ChatGPT prefere assinar. */
const OTHERS = [
	{ name: "grok", app: "Cursor", client: "https://cursor.com/oauth/mcp-client.json", back: "https://grok.com/connectors-oauth-exchange-code/" },
	{ name: "cursor", app: "Cursor", client: "https://cursor.com/oauth/mcp-client.json", back: "https://www.cursor.com/agents/mcp/oauth/callback" },
	{ name: "cursor", app: "Cursor", client: "https://cursor.com/oauth/mcp-client.json", back: "http://localhost:8787/callback" },
	{ name: "chatgpt", app: "ChatGPT", client: "https://chatgpt.com/oauth/client.json", back: "https://chatgpt.com/connector_platform_oauth_redirect" },
	{ name: "codex", app: "Codex", client: "https://chatgpt.com/oauth/codex/client.json", back: "http://127.0.0.1:50123/callback" },
	{ name: "antigravity", app: "Google Antigravity", client: "https://antigravity.google/oauth/client-metadata.json", back: "https://antigravity.google/oauth-callback" },
	{ name: "hermes", app: "Hermes Agent", client: "https://hermesagent.com/oauth/client-metadata.json", back: "http://127.0.0.1:27890/callback" },
];
const publishOthers = () => {
	for (const { app, client } of OTHERS) publish(client, app, OTHERS.filter((o) => o.client === client).map((o) => o.back.replace(":50123", "")));
	documents.set("https://chatgpt.com/oauth/client.json", {
		...documents.get("https://chatgpt.com/oauth/client.json"),
		token_endpoint_auth_method: "private_key_jwt",
		token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
		token_endpoint_auth_signing_alg: "RS256",
		jwks_uri: "https://chatgpt.com/oauth/jwks.json",
	});
};

test("sem ALLOWED_APPS, nenhum outro aplicativo entra, e a página diz como liberar", async () => {
	publishOthers();
	await redeploy(start("ana@example.com, outra@example.com"));
	const [before, seen] = [await keys(), fetched.length];
	for (const { client, back } of OTHERS) {
		const { page, html, handle } = await openConsent(client, back);
		assert.deepEqual([page.status, page.headers.get("Location"), handle], [400, null, ""], back);
		assert.match(html, /link que recebeu, feche a página.*pode liberar com o nome <code>\w+<\/code> em <code>ALLOWED_APPS/s);
	}
	assert.deepEqual([await keys(), fetched.length], [before, seen], "não grava nem busca nada");
});

for (const { name, app, client, back } of OTHERS) {
	test(`com ${name} em ALLOWED_APPS, ele conecta por ${new URL(back).host}, usa e renova`, async () => {
		publishOthers();
		await redeploy(start("ana@example.com, outra@example.com", SECRET, undefined, name));
		const { html, tokens, renew } = await enter(client, back);
		assert.match(html, new RegExp(`<strong>${app}</strong> quer usar.*juntar e apagar contatos.*depende dele`, "s"));
		assert.ok((await (await connect(tokens.access_token))("list_contacts")).contacts);
		assert.equal((await renew(tokens.refresh_token)).status, 200);
		// Os outros continuam de fora.
		const other = OTHERS.find((o) => o.client !== client)!;
		assert.equal((await openConsent(other.client, other.back)).page.status, 400);
		// O par é inteiro: o documento certo com o retorno de outro site, ou o contrário, não passa.
		assert.equal((await openConsent(client, other.back)).page.status, 400);
		assert.equal((await openConsent("https://estranho.example/c.json", back)).page.status, 400);
	});
}

test("tirar o aplicativo da lista corta o acesso dele, e o Claude continua", async () => {
	publishOthers();
	const [grok] = OTHERS;
	await redeploy(start("ana@example.com, outra@example.com", SECRET, undefined, "grok"));
	const [theirs, claude] = [await enter(grok!.client, grok!.back), await enter(CLAUDE, BACK)];
	const pending = await toGoogle(grok!.client, grok!.back);
	await redeploy(start("ana@example.com, outra@example.com", SECRET, undefined, "curzor, chatgpt"));
	const denied = await call("/mcp", {
		method: "POST",
		headers: { Authorization: `Bearer ${theirs.tokens.access_token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
	});
	assert.equal(denied.status, 403);
	assert.equal(((await (await theirs.renew(theirs.tokens.refresh_token)).json()) as { error: string }).error, "invalid_grant");
	// Quem estava na tela do Google quando a lista mudou também não entra.
	const late = await call(`/callback?code=codigo&state=${pending.state}`, { headers: { Cookie: pending.cookie } });
	assert.deepEqual([late.status, late.headers.get("Location")], [403, null]);

	assert.ok((await (await connect(claude.tokens.access_token))("list_contacts")).contacts);
	assert.equal((await claude.renew(claude.tokens.refresh_token)).status, 200);
	// O nome errado aparece para quem publicou, e não derruba o conector.
	assert.match(await (await call("/")).text(), /não conhece: curzor\..*Os nomes são: cursor, chatgpt, codex, antigravity, hermes/s);
	await redeploy(start("ana@example.com, outra@example.com"));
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
	for (const path of ["/", "/mcp", "/authorize", "/token"]) {
		const response = await call(path);
		assert.equal(response.status, 503);
		assert.match(await response.text(), /Falta definir: ALLOWED_EMAILS/);
	}
});
