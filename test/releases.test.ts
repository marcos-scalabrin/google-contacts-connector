import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { RELEASES, newsSince } from "../src/releases.ts";
import { VERSION } from "../src/version.ts";
import { FakeGoogle } from "./fake-google.ts";
import { MemoryStorage, setup } from "./setup.ts";

/** Uma conexão feita noutra versão. Sem versão, é de antes da 1.3.0. */
const connectedAt = (version: string, account: string) => setup(account, new MemoryStorage(), new FakeGoogle(), version);

/**
 * tool-history.json guarda, por versão, cada ferramenta e um resumo do que ela aceita.
 * Se este teste falhar numa versão nova, acrescente a linha dela lá e em src/releases.ts.
 */
test("a lista de mudanças bate com o que cada versão publicou de verdade", async () => {
	const history: Record<string, Record<string, string>> = JSON.parse(readFileSync("test/tool-history.json", "utf8"));
	const { client } = await setup();
	const now = (await client.listTools()).tools.map((t) => [
		t.name,
		createHash("sha256").update(JSON.stringify(t.inputSchema)).digest("hex").slice(0, 12),
	]);
	assert.deepEqual(history[VERSION], Object.fromEntries(now));
	assert.deepEqual(Object.keys(history), RELEASES.map((r) => r.version));
	assert.equal(RELEASES.at(-1)!.version, VERSION);
	for (const [i, release] of RELEASES.entries()) {
		if (!i) continue;
		const [before, after] = [history[RELEASES[i - 1]!.version]!, history[release.version]!];
		const names = (test: (tool: string) => boolean, of: object) => Object.keys(of).filter(test).sort();
		assert.deepEqual([...(release.added ?? [])].sort(), names((t) => !(t in before), after), release.version);
		assert.deepEqual([...(release.removed ?? [])].sort(), names((t) => !(t in after), before), release.version);
		assert.deepEqual([...(release.changed ?? []), ...(release.extended ?? [])].sort(), names((t) => t in before && before[t] !== after[t], after), release.version);
	}
});

test("conexão na versão atual: em dia, e nenhum aviso", async () => {
	const { call } = await setup();
	assert.deepEqual(await call("get_version"), { running: VERSION, connected_with: VERSION, up_to_date: true });
	assert.equal((await call("list_contacts")).connector_update, undefined);
});

test("conexão numa versão anterior: diz o que é novo e que o resto segue igual", async () => {
	const { call } = await connectedAt("1.2.0", "conta-1.2.0");
	const answer = await call("get_version");
	assert.equal(answer.connected_with, "1.2.0");
	assert.equal(answer.up_to_date, false);
	assert.equal(answer.new_tools[0], "get_version");
	assert.deepEqual(answer.extended_tools, ["create_contact", "update_contact"]);
	assert.deepEqual(answer.changed_tools, []);
	assert.match(answer.message, /feita na 1\.2\.0.*do mesmo jeito.*Ganharam opções: create_contact, update_contact\..*Novas: get_version, .*Se elas não aparecerem/);
	assert.doesNotMatch(answer.message, /sem erro/);
});

test("conexão antiga, sem versão guardada: funciona, avisa uma vez e não repete", async () => {
	const { call, refuse } = await connectedAt("", "conta-antiga");
	await refuse("get_contact", { resource_name: "people/c0" }, /não achou/); // erro não gasta o aviso
	const first = await call("list_contacts");
	assert.match(first.connector_update, /feita antes da 1\.3\.0.*Novas: preview_delete_label, delete_label, show_change, get_version, /);
	assert.equal((await call("list_contacts")).connector_update, undefined);
	const answer = await call("get_version");
	assert.deepEqual([answer.connected_with, answer.up_to_date], ["antes da 1.3.0", false]);
	// Outra conta, na mesma memória, recebe o seu.
	const other = await connectedAt("", "outra-antiga");
	assert.ok((await other.call("list_contacts")).connector_update);
});

test("só diz que nada mudou quando nada mudou; se algo mudou ou saiu, manda reconectar", () => {
	const releases = [
		{ version: "1" },
		{ version: "2", added: ["nova"] },
		{ version: "3", changed: ["velha", "nova"] },
		{ version: "4", removed: ["nova", "outra"] },
		{ version: "5" },
		{ version: "6", extended: ["velha"] },
	];
	const between = (from: string, to: string) => newsSince(from, to, releases)!;
	assert.match(between("1", "2").message, /do mesmo jeito.*Novas: nova/);
	const broken = between("2", "3");
	assert.deepEqual(broken.changed_tools, ["velha", "nova"]);
	assert.match(broken.message, /Mudaram: velha, nova\..*desconecte e conecte de novo/);
	assert.doesNotMatch(broken.message, /mesmo jeito/);
	assert.deepEqual(between("1", "3").changed_tools, ["velha"], "quem não tinha a nova não a viu mudar");
	const all = between("1", "5");
	assert.deepEqual([all.new_tools, all.changed_tools, all.removed_tools], [[], ["velha"], ["outra"]]);
	assert.match(between("4", "5").message, /do mesmo jeito.*As correções já valem, sem reconectar/);
	const wider = between("5", "6");
	assert.deepEqual([wider.extended_tools, wider.changed_tools], [["velha"], []]);
	assert.match(wider.message, /do mesmo jeito.*Ganharam opções: velha.*Se as opções não aparecerem/);
	// Servidor que voltou atrás, ou versão que esta cópia não conhece: não promete nada.
	for (const from of ["5", "9"]) {
		assert.match(between(from, "4").message, /Se alguma ferramenta falhar/);
		assert.doesNotMatch(between(from, "4").message, /mesmo jeito/);
	}
	assert.equal(newsSince("5", "5", releases), undefined);
});
