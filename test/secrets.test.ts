import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fromBase64, secretProblem, toBase64 } from "../src/secrets.ts";

test("a conversão para base64 usa a do motor quando existe, e dá o mesmo resultado sem ela", () => {
	const bytes = Uint8Array.from({ length: 100_003 }, (_, i) => (i * 7919) & 255);
	const expected = Buffer.from(bytes).toString("base64");
	const proto = Uint8Array.prototype as { toBase64?: () => string };
	const had = Object.getOwnPropertyDescriptor(proto, "toBase64");
	delete proto.toBase64;
	try {
		assert.equal(toBase64(bytes), expected);
		assert.deepEqual(fromBase64(expected), bytes);
		proto.toBase64 = () => "do motor";
		assert.equal(toBase64(bytes), "do motor");
	} finally {
		delete proto.toBase64;
		if (had) Object.defineProperty(proto, "toBase64", had);
	}
});

test("npm run setup sorteia o segredo e não troca um que já serve", () => {
	const folder = mkdtempSync(join(tmpdir(), "setup-"));
	const run = () => execFileSync(process.execPath, [resolve("scripts/setup.mjs")], { cwd: folder, encoding: "utf8" });
	const secret = () => /^CONNECTOR_SECRET=(.*)$/m.exec(readFileSync(join(folder, ".dev.vars"), "utf8"))![1]!;
	try {
		copyFileSync(".dev.vars.example", join(folder, ".dev.vars.example"));
		run();
		const first = secret();
		assert.match(first, /^[0-9a-f]{64}$/);
		assert.equal(secretProblem(first), undefined);
		assert.match(run(), /Não mexi/);
		assert.equal(secret(), first);
		writeFileSync(join(folder, ".dev.vars"), "GOOGLE_CLIENT_ID=meu\nCONNECTOR_SECRET=troque-por-64-caracteres-aleatorios\n");
		run();
		assert.match(secret(), /^[0-9a-f]{64}$/);
		assert.match(readFileSync(join(folder, ".dev.vars"), "utf8"), /^GOOGLE_CLIENT_ID=meu$/m);
	} finally {
		rmSync(folder, { recursive: true });
	}
});
