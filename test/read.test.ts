import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setup } from "./setup.ts";

test("a versão é a mesma em todo lugar, e a resposta não traz nada da conta", async () => {
	const { client, call, google } = await setup();
	const written = (file: string) => JSON.parse(readFileSync(file, "utf8"));
	const { version } = written("package.json");
	const answer = await call("get_version");
	assert.equal(answer.running, version);
	assert.doesNotMatch(JSON.stringify(answer), /conta-1|@/);
	assert.equal(client.getServerVersion()?.version, version);
	assert.equal(written("package-lock.json").version, version);
	assert.equal(google.calls.length, 0, "nem chama o Google");
	assert.equal(client.getServerCapabilities()?.tools?.listChanged, false, "não promete um aviso que não tem como mandar");
});

test("publica as ferramentas com marcas honestas de risco", async () => {
	const { client } = await setup();
	const { tools } = await client.listTools();
	const by = (test: (a: any) => boolean) => tools.filter((t) => test(t.annotations)).map((t) => t.name).sort();
	assert.equal(tools.length, 32);
	assert.deepEqual(by((a) => a.destructiveHint), [
		"change_contact_photo",
		"delete_contact",
		"delete_contacts",
		"delete_label",
		"merge_contacts",
		"save_contact_rules",
		"undo_change",
		"update_contact",
		"update_contacts",
	]);
	assert.deepEqual(by((a) => a.openWorldHint), ["change_contact_photo", "preview_contact_photo"], "só a foto pode sair da conta");
	assert.deepEqual(by((a) => !a.readOnlyHint && !a.destructiveHint), [
		"change_label_contacts",
		"create_contact",
		"create_contacts",
		"create_label",
		"preview_contact_photo",
		"rename_label",
		"save_other_contact",
	]);
});

test("busca nos salvos e nos não salvos, e insiste quando o cache está frio", async () => {
	const { google, call } = await setup();
	google.add({ names: [{ givenName: "Maria", familyName: "Lima" }], emailAddresses: [{ value: "maria@acme.example" }] });
	google.others.push({ resourceName: "otherContacts/c9", emailAddresses: [{ value: "maria@outra.example" }] });
	google.searchIsCold = true;
	const found = await call("search_contacts", { query: "maria" });
	assert.equal(found.contacts[0].name, "Maria Lima");
	assert.equal(found.other_contacts[0].emails[0], "maria@outra.example");
	assert.equal(found.account, "conta-1@example.com");
});

test("abre a ficha só com os dados do contato, sem misturar o perfil público", async () => {
	const { google, call } = await setup();
	const name = google.add(
		{ names: [{ givenName: "Rui" }], birthdays: [{ date: { month: 2, day: 29 } }], organizations: [{ name: "Acme", title: "Diretor" }] },
		{ profile: { urls: [{ value: "https://perfil.example" }] } },
	);
	const { contact } = await call("get_contact", { resource_name: name });
	assert.equal(contact.birthday, "--02-29");
	assert.equal(contact.organizations[0].job_title, "Diretor");
	assert.equal(contact.urls, undefined);
});

test("lista em páginas", async () => {
	const { google, call } = await setup();
	for (let i = 0; i < 5; i++) google.add({ names: [{ givenName: `P${i}` }] });
	const first = await call("list_contacts", { limit: 3 });
	const second = await call("list_contacts", { limit: 3, page_token: first.next_page_token });
	assert.equal(first.total, 5);
	assert.deepEqual([first.contacts.length, second.contacts.length, second.next_page_token], [3, 2, undefined]);
});

test("renova o acesso ao Google quando ele vence, e explica quando foi revogado", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add({ names: [{ givenName: "Rui" }] });
	google.tokens.clear();
	assert.equal((await call("get_contact", { resource_name: name })).contact.name, "Rui");
	google.tokens.clear();
	google.refreshTokens.clear();
	await refuse("get_contact", { resource_name: name }, /conecte o conector de novo/);
});

test("não aceita endereço que não seja de contato", async () => {
	const { client, google } = await setup();
	for (const resource_name of ["people/me", "contactGroups/x", "people/c1:deleteContact", "../token"]) {
		const before = google.calls.length;
		const result = await client.callTool({ name: "get_contact", arguments: { resource_name } }).catch(() => ({ isError: true }));
		assert.ok(result.isError, resource_name);
		assert.equal(google.calls.length, before);
	}
});
