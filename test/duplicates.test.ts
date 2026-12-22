import assert from "node:assert/strict";
import { test } from "node:test";
import { setup } from "./setup.ts";

test("agrupa por e-mail e telefone, em cadeia, e separa os só com nome igual", async () => {
	const { google, call } = await setup();
	const person = (givenName: string, familyName: string, email?: string, phone?: string) =>
		google.add({
			names: [{ givenName, familyName }],
			...(email && { emailAddresses: [{ value: email }] }),
			...(phone && { phoneNumbers: [{ value: phone }] }),
		});
	const a = person("Ana", "Souza", "ANA@x.example");
	const b = person("Ana", "S.", "ana@x.example", "(11) 90000-0001");
	const c = person("A.", "Souza", undefined, "+55 11 90000-0001");
	const [d, e] = [person("João", "Silva", "j1@x.example"), person("João", "Silva", "j2@y.example")];
	person("Rita", "Melo", "rita@x.example");
	const result = await call("find_duplicates");
	assert.deepEqual([result.compared, result.strong, result.weak], [6, 1, 1]);
	const ids = result.groups.map((g: any) => g.contacts.map((p: any) => p.resource_name).sort());
	assert.deepEqual(ids, [[a, b, c].sort(), [d, e].sort()]);
	assert.equal(result.groups[0].same.length, 2);
	assert.equal((await call("find_duplicates", { strength: "weak" })).groups.length, 1);
});

test("ignora telefone de recepção, ramal e nome de uma palavra só", async () => {
	const { google, call } = await setup();
	for (let i = 0; i < 6; i++) google.add({ names: [{ givenName: `P${i}`, familyName: `S${i}` }], phoneNumbers: [{ value: "+55 11 3000-0000" }] });
	for (const email of ["1@x.example", "2@x.example"]) google.add({ names: [{ givenName: "Zé" }], emailAddresses: [{ value: email }], phoneNumbers: [{ value: "2020" }] });
	assert.deepEqual((await call("find_duplicates")).groups, []);
});

test("acha o mesmo contato repetido muitas vezes, como numa sincronização que deu errado", async () => {
	const { google, call } = await setup();
	for (let i = 0; i < 8; i++) google.add({ names: [{ givenName: "Ana", familyName: "Souza" }], emailAddresses: [{ value: "ana@x.example" }] });
	const { groups } = await call("find_duplicates");
	assert.deepEqual([groups.length, groups[0].strength, groups[0].contacts.length], [1, "strong", 8]);
});

test("dá conta de 5 mil contatos, em páginas", async () => {
	const { google, call } = await setup();
	for (let i = 0; i < 5000; i++) google.add({ names: [{ givenName: `N${i}`, familyName: "X" }], emailAddresses: [{ value: `${i % 4990}@x.example` }] });
	const result = await call("find_duplicates", { limit: 4 });
	assert.deepEqual([result.compared, result.strong, result.groups.length, result.next_offset], [5000, 10, 4, 4]);
	assert.equal(google.calls.length, 5);
});
