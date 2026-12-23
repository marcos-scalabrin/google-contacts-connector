import assert from "node:assert/strict";
import { test } from "node:test";
import { APPS, allowedApps, appMayEnter, whichApp, worthKeeping } from "../src/callers.ts";

const CODE = "https://claude.ai/oauth/claude-code-client-metadata";
const CURSOR = "https://cursor.com/oauth/mcp-client.json";

test("o Claude entra pelo retorno dele, e o Claude Code pelo documento", () => {
	for (const back of ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]) {
		assert.equal(whichApp("qualquer", back)?.id, "claude", back);
	}
	for (const back of ["http://localhost/callback", "http://localhost:3118/callback", "http://127.0.0.1:65535/callback"]) {
		assert.equal(whichApp(CODE, back)?.id, "claude", back);
		// Um programa deste computador que não diz ser um aplicativo conhecido não entra.
		assert.equal(whichApp("https://estranho.example/c.json", back), undefined, back);
	}
	for (const bad of [
		null,
		"",
		"https://claude.ai.estranho.example/api/mcp/auth_callback",
		"https://claude.ai@estranho.example/api/mcp/auth_callback",
		"https://claude.ai/api/mcp/auth_callback?x=1",
		"https://claude.ai/outra",
		"http://claude.ai/api/mcp/auth_callback",
		"http://localhost.estranho.example/callback",
		"http://localhost:80@estranho.example/callback",
		"http://localhost:3118/callback/../x",
		"http://127.0.0.1:1/callback\n",
		"https://localhost:3118/callback",
	]) assert.equal(whichApp(CODE, bad), undefined, String(bad));
});

test("cada aplicativo é um par: o documento de um não serve com o retorno do outro", () => {
	const sample = (app: (typeof APPS)[number]) => app.returns.map((to) => (typeof to === "string" ? to : "http://127.0.0.1:50123/callback"));
	for (const app of APPS) {
		for (const client of app.clients) for (const back of sample(app)) assert.equal(whichApp(client, back)?.id, app.id, `${client} ${back}`);
		const web = sample(app).filter((back) => back.startsWith("https:"));
		for (const other of APPS) {
			if (other === app) continue;
			for (const back of web) assert.equal(whichApp(other.clients[0]!, back), undefined, `${other.id} ${back}`);
		}
		for (const back of web) {
			assert.equal(whichApp("https://estranho.example/c.json", back), undefined);
			for (const bad of [`${back}x`, `${back}?a=1`, `${back}#a`, back.replace("https:", "http:"), back.replace("https://", "https://x@")]) {
				assert.equal(whichApp(app.clients[0]!, bad), undefined, bad);
			}
		}
	}
	// Quem declara a porta fica preso a ela.
	assert.equal(whichApp(CURSOR, "http://localhost:8788/callback"), undefined);
	assert.equal(whichApp("https://hermesagent.com/oauth/client-metadata.json", "http://127.0.0.1:27895/callback"), undefined);
});

test("ALLOWED_APPS: vazio é só o Claude, e nome desconhecido não libera nada", () => {
	const ids = (setting?: string) => allowedApps(setting).apps.map((app) => app.id);
	assert.deepEqual([ids(), ids(""), ids(" , ;"), ids("claude")], [[], [], [], []]);
	assert.deepEqual(ids("Grok, cursor;Chat GPT\nanti-gravity, Hermes Agent, codex"), ["cursor", "chatgpt", "antigravity", "hermes", "codex"]);
	assert.deepEqual(allowedApps("curzor, chatgpt, *, https://cursor.com").unknown, ["curzor", "*", "https://cursor.com"]);
	assert.deepEqual(ids("curzor, chatgpt, *"), ["chatgpt"]);

	assert.ok(appMayEnter(undefined, "claude"));
	assert.ok(appMayEnter("cursor", undefined), "conexão de antes da 1.4.0");
	assert.ok(appMayEnter("grok", "cursor"));
	for (const setting of [undefined, "", "chatgpt", "curzor", "*"]) assert.ok(!appMayEnter(setting, "cursor"), String(setting));
});

test("só guarda documento do Claude e dos aplicativos liberados", () => {
	assert.ok(worthKeeping(undefined, CODE));
	assert.ok(worthKeeping("cursor", CURSOR));
	for (const [setting, bad] of [
		[undefined, CURSOR],
		["chatgpt", CURSOR],
		["cursor", `${CURSOR}?1`],
		["cursor", "https://cursor.com/outro.json"],
		["cursor", "https://estranho.example/claude.ai"],
		["cursor", "https://claude.ai.estranho.example/x"],
		["cursor", "https://claude.ai@estranho.example/x"],
		["cursor", "https://claude.ai:8443/x"],
		["cursor", "nem-endereco"],
	] as const) assert.ok(!worthKeeping(setting, bad), bad);
});
