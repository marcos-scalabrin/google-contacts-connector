import assert from "node:assert/strict";
import { test } from "node:test";
import { knownReturn, worthKeeping } from "../src/callers.ts";

test("o acesso só vai para o Claude ou para este computador", () => {
	for (const ok of [
		"https://claude.ai/api/mcp/auth_callback",
		"https://claude.com/api/mcp/auth_callback",
		"http://localhost/callback",
		"http://localhost:3118/callback",
		"http://127.0.0.1:65535/callback",
	]) assert.ok(knownReturn(ok), ok);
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
	]) assert.ok(!knownReturn(bad), String(bad));
});

test("só guarda documento de aplicativo publicado pelo Claude", () => {
	assert.ok(worthKeeping("https://claude.ai/oauth/claude-code-client-metadata"));
	for (const bad of [
		"https://estranho.example/claude.ai",
		"https://claude.ai.estranho.example/x",
		"https://claude.ai@estranho.example/x",
		"https://claude.ai:8443/x",
	]) assert.ok(!worthKeeping(bad), bad);
});
