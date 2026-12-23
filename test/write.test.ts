import assert from "node:assert/strict";
import { test } from "node:test";
import { setup, values } from "./setup.ts";

const ana = {
	names: [{ givenName: "Ana", middleName: "Maria", familyName: "Souza", honorificPrefix: "Dra." }],
	emailAddresses: [
		{ value: "ana@antiga.example", type: "work" },
		{ value: "ana@casa.example", type: "home", metadata: { sourcePrimary: true } },
	],
	phoneNumbers: [{ value: "(11) 90000-0001", type: "mobile" }],
	organizations: [
		{ name: "Velha", title: "Analista" },
		{ name: "Atual", title: "Gerente", current: true, domain: "atual.example" },
	],
	biographies: [{ value: "Gosta de café", contentType: "TEXT_PLAIN" }],
	userDefined: [{ key: "Time", value: "Azul" }],
};

test("cria um contato com todos os campos", async () => {
	const { google, call } = await setup();
	const { created } = await call("create_contact", {
		given_name: "Bia",
		company: "Acme",
		birthday: "--02-29",
		notes: "Conheci na feira",
		emails: [{ value: "bia@acme.example", type: "work" }],
		phones: [{ value: "+55 11 90000-0002" }],
		addresses: [{ value: "Rua A, 1" }],
		custom_fields: [{ key: "Time", value: "Verde" }],
	});
	const { fields } = google.contacts.get(created.resource_name)!;
	assert.deepEqual(fields.birthdays, [{ date: { month: 2, day: 29 } }]);
	assert.equal(fields.addresses![0]!.formattedValue, "Rua A, 1");
	assert.equal(created.custom_fields[0].value, "Verde");
});

test("recusa contato vazio e data impossível sem chamar o Google", async () => {
	const { google, refuse } = await setup();
	await refuse("create_contact", { notes: "ninguém" }, /ao menos o nome/);
	for (const birthday of ["2025-02-29", "31/12/1990", "1990-13-01", "--00-10"]) {
		await refuse("create_contact", { given_name: "X", birthday }, /Data inválida/);
	}
	assert.equal(google.calls.length, 0);
});

test("edita só o que foi pedido e preserva o resto de cada campo", async () => {
	const { google, call } = await setup();
	const name = google.add(ana);
	const { before, after } = await call("update_contact", {
		resource_name: name,
		family_name: "Lima",
		job_title: "Diretora",
		append_notes: "Mudou de cargo",
		remove_emails: ["ANA@antiga.example"],
		add_emails: [{ value: "ana@nova.example" }],
	});
	const { fields } = google.contacts.get(name)!;
	assert.deepEqual(fields.names, [{ givenName: "Ana", middleName: "Maria", familyName: "Lima", honorificPrefix: "Dra." }]);
	assert.deepEqual(fields.organizations, [
		{ name: "Velha", title: "Analista" },
		{ name: "Atual", title: "Diretora", current: true, domain: "atual.example" },
	]);
	assert.equal(fields.biographies![0]!.value, "Gosta de café\nMudou de cargo");
	assert.deepEqual(values(google, name, "emailAddresses"), ["ana@casa.example", "ana@nova.example"]);
	assert.equal(fields.emailAddresses![0]!.metadata!.sourcePrimary, true, "continua o e-mail principal");
	const mask = google.writes()[0]!.query.get("updatePersonFields")!.split(",").sort();
	assert.deepEqual(mask, ["biographies", "emailAddresses", "names", "organizations"]);
	assert.equal(before.family_name, "Souza");
	assert.equal(after.family_name, "Lima");
});

test("nome do meio, prefixo e sufixo: entram, aparecem na leitura e saem só quando se pede", async () => {
	const { google, call, refuse } = await setup();
	const { created } = await call("create_contact", { prefix: "Dra.", given_name: "Bia", middle_name: "Reis", family_name: "Prado", suffix: "Acme, Gerente" });
	const name = created.resource_name;
	const parts = (c: any) => [c.prefix, c.given_name, c.middle_name, c.family_name, c.suffix];
	assert.deepEqual(parts(created), ["Dra.", "Bia", "Reis", "Prado", "Acme, Gerente"]);
	assert.deepEqual(parts((await call("get_contact", { resource_name: name })).contact), parts(created));

	const { after } = await call("update_contact", { resource_name: name, given_name: "Beatriz", suffix: "Beta, Diretora" });
	assert.deepEqual(parts(after), ["Dra.", "Beatriz", "Reis", "Prado", "Beta, Diretora"]);
	await call("update_contact", { resource_name: name, family_name: "Reis Prado", clear: ["middle_name", "prefix"] });
	assert.deepEqual(google.contacts.get(name)!.fields.names, [{ givenName: "Beatriz", familyName: "Reis Prado", honorificSuffix: "Beta, Diretora" }]);
	await refuse("update_contact", { resource_name: name, suffix: "X", clear: ["suffix"] }, /ao mesmo tempo/);
	await refuse("create_contact", { suffix: "Acme, Gerente" }, /ao menos o nome/);
});

test("mexer no sobrenome não perde nem repete as outras partes do nome", async () => {
	const { google, call } = await setup();
	for (const [given, wanted] of [
		[{ givenName: "Ana", honorificSuffix: "Acme, Gerente", phoneticGivenName: "ana" }, { givenName: "Ana", honorificSuffix: "Acme, Gerente", phoneticGivenName: "ana", familyName: "Lima" }],
		[{ middleName: "Maria", honorificSuffix: "Acme, Gerente", unstructuredName: "Maria, Acme, Gerente" }, { middleName: "Maria", honorificSuffix: "Acme, Gerente", familyName: "Lima" }],
		[{ honorificSuffix: "Acme, Gerente", unstructuredName: "Acme, Gerente" }, { honorificSuffix: "Acme, Gerente", familyName: "Lima" }],
	]) {
		const name = google.add({ names: [given!] });
		await call("update_contact", { resource_name: name, family_name: "Lima" });
		assert.deepEqual(google.contacts.get(name)!.fields.names, [wanted]);
	}
});

test("relê depois de gravar, e avisa se a releitura não mostrou a mudança", async () => {
	const { google, call } = await setup();
	const name = google.add(ana);
	assert.equal((await call("update_contact", { resource_name: name, nickname: "Nina" })).confirmed, true);
	// O Google aceita, mas a leitura seguinte vem sem o nome.
	google.before = ({ method, path }) => {
		if (method === "GET" && path === name && google.writes().length === 2) google.contacts.get(name)!.fields.names = [];
	};
	const result = await call("update_contact", { resource_name: name, family_name: "Lima" });
	assert.equal(result.confirmed, false);
	assert.match(result.warnings.join(), /releitura/);
});

test("nome livre vira primeiro nome quando se acrescenta o sobrenome", async () => {
	const { google, call } = await setup();
	const name = google.add({ names: [{ unstructuredName: "Ana" }] });
	await call("update_contact", { resource_name: name, family_name: "Souza" });
	assert.deepEqual(google.contacts.get(name)!.fields.names, [{ givenName: "Ana", familyName: "Souza" }]);
});

test("campo desconhecido no pedido é erro, não silêncio", async () => {
	const { google, client } = await setup();
	const name = google.add(ana);
	const args = { resource_name: name, nickname: "X", email: "x@y.example" };
	const result = await client.callTool({ name: "update_contact", arguments: args }).catch(() => ({ isError: true }));
	assert.ok(result.isError);
	assert.equal(google.writes().length, 0);
});

test("acha o telefone mesmo escrito de outro jeito, e não repete o que já existe", async () => {
	const { google, call } = await setup();
	const name = google.add(ana);
	await call("update_contact", { resource_name: name, add_phones: [{ value: "11 90000 0001" }] });
	assert.equal(values(google, name, "phoneNumbers")!.length, 1);
	await call("update_contact", { resource_name: name, remove_phones: ["+55 11 90000-0001"] });
	assert.deepEqual(values(google, name, "phoneNumbers"), []);
});

test("acrescentar o que já existe acerta a etiqueta; tirar um ramal não leva o outro", async () => {
	const { google, call } = await setup();
	const name = google.add({ ...ana, phoneNumbers: [{ value: "+55 11 3000-0000 ramal 12" }, { value: "+55 11 3000-0000 ramal 34" }] });
	await call("update_contact", { resource_name: name, add_emails: [{ value: "ana@casa.example", type: "other" }], remove_phones: ["+55 11 3000-0000 ramal 12"] });
	assert.equal(google.contacts.get(name)!.fields.emailAddresses![1]!.type, "other");
	assert.deepEqual(values(google, name, "phoneNumbers"), ["+55 11 3000-0000 ramal 34"]);
});

test("campos personalizados: cria, troca e tira", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add(ana);
	await call("update_contact", { resource_name: name, set_custom_fields: [{ key: "time", value: "Roxo" }, { key: "Nível", value: "3" }] });
	assert.deepEqual(google.contacts.get(name)!.fields.userDefined, [{ key: "Time", value: "Roxo" }, { key: "Nível", value: "3" }]);
	await call("update_contact", { resource_name: name, remove_custom_fields: ["Nível"] });
	await refuse("update_contact", { resource_name: name, remove_custom_fields: ["Nível"] }, /não tem o campo/);
});

test("recusa edição que não faz sentido, sem gravar nada", async () => {
	const { google, storage, refuse } = await setup();
	const name = google.add(ana);
	await refuse("update_contact", { resource_name: name }, /não diz o que mudar/);
	await refuse("update_contact", { resource_name: name, remove_emails: ["x@y.example"], nickname: "Aninha" }, /não tem o e-mail/);
	await refuse("update_contact", { resource_name: name, notes: "a", append_notes: "b" }, /não os dois/);
	await refuse("update_contact", { resource_name: name, notes: "a", clear: ["notes"] }, /ao mesmo tempo/);
	assert.equal(google.writes().length, 0);
	assert.equal(storage.data.size, 0);
});

test("se o contato muda no meio, não passa por cima", async () => {
	const { google, storage, refuse } = await setup();
	const name = google.add(ana);
	google.before = ({ method }) => {
		if (method === "PATCH") google.touch(name, { nicknames: [{ value: "Nina" }] });
	};
	await refuse("update_contact", { resource_name: name, nickname: "Aninha" }, /mudou no Google enquanto eu gravava/);
	assert.deepEqual(values(google, name, "nicknames"), ["Nina"]);
	assert.equal(storage.data.size, 0, "a cópia da mudança recusada é descartada");
});

test("sem cópia de segurança, não muda nada", async () => {
	const { google, storage, call, refuse } = await setup();
	const name = google.add(ana);
	const { confirm_token } = await call("preview_delete_contact", { resource_name: name });
	storage.broken = true;
	await refuse("update_contact", { resource_name: name, nickname: "X" }, /não mudei nada/);
	await refuse("delete_contact", { resource_name: name, confirm_token }, /não mudei nada/);
	assert.equal(google.writes().length, 0);
});

test("apaga só com a prévia certa", async () => {
	const { google, call, refuse } = await setup();
	const [a, b] = [google.add(ana), google.add({ names: [{ givenName: "Outro" }] })];
	const preview = await call("preview_delete_contact", { resource_name: a });
	assert.equal(google.writes().length, 0, "a prévia não grava");
	await refuse("delete_contact", { resource_name: a, confirm_token: "sim" }, /inválido/);
	await refuse("delete_contact", { resource_name: b, confirm_token: preview.confirm_token }, /não vale para estes contatos/);
	google.touch(a, { nicknames: [{ value: "Nina" }] });
	await refuse("delete_contact", { resource_name: a, confirm_token: preview.confirm_token }, /mudou depois da prévia/);
	assert.equal(google.contacts.size, 2);

	const again = await call("preview_delete_contact", { resource_name: a });
	await call("delete_contact", { resource_name: a, confirm_token: again.confirm_token });
	assert.deepEqual([...google.contacts.keys()], [b]);
});

test("a prévia vence em 24 horas e não serve para outra conta", async (t) => {
	const first = await setup("conta-1");
	const name = first.google.add(ana);
	const { confirm_token } = await first.call("preview_delete_contact", { resource_name: name });
	const second = await setup("conta-2", first.storage, first.google);
	await second.refuse("delete_contact", { resource_name: name, confirm_token }, /não vale/);
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 25 * 3_600_000 });
	await first.refuse("delete_contact", { resource_name: name, confirm_token }, /mais de 24 horas/);
});
