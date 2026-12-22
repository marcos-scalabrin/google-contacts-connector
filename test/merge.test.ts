import assert from "node:assert/strict";
import { test } from "node:test";
import type { Fields } from "../src/people-api.ts";
import { FakeGoogle, JPEG, inGroup } from "./fake-google.ts";
import { setup, values } from "./setup.ts";

const people = (google: FakeGoogle, extra: { group?: string } = {}) => {
	const keep = google.add({
		names: [{ givenName: "Carlos", familyName: "Dias" }],
		emailAddresses: [{ value: "carlos@acme.example", type: "work" }],
		phoneNumbers: [{ value: "+55 11 90000-0003", type: "mobile" }],
		organizations: [{ name: "Acme" }],
		biographies: [{ value: "Cliente desde 2020", contentType: "TEXT_PLAIN" }],
	});
	const duplicate = google.add(
		{
			names: [{ givenName: "Carlinhos", familyName: "D." }],
			emailAddresses: [{ value: "Carlos@Acme.example", type: "home" }, { value: "carlos@casa.example" }],
			phoneNumbers: [{ value: "(11) 90000-0003", type: "work" }, { value: "+55 11 3000-0000" }],
			organizations: [{ name: "ACME", title: "Comprador" }, { name: "Beta" }],
			birthdays: [{ date: { year: 1980, month: 3, day: 1 } }],
			biographies: [{ value: "Prefere ligação", contentType: "TEXT_PLAIN" }],
			relations: [{ person: "Júlia", type: "spouse" }],
			memberships: [inGroup("contactGroups/myContacts"), inGroup("contactGroups/friends"), ...(extra.group ? [inGroup(extra.group)] : [])],
		},
		{ photo: JPEG },
	);
	return { keep, duplicate };
};

test("junta tudo num contato só e apaga o duplicado", async () => {
	const { google, merge } = await setup();
	const group = google.addGroup("Clientes");
	const { keep, duplicate } = people(google, { group });
	const { preview, result } = await merge(keep, duplicate);

	assert.equal(result.status, "done");
	assert.deepEqual([...google.contacts.keys()], [keep]);
	const { fields, photo } = google.contacts.get(keep)!;
	assert.deepEqual(values(google, keep, "emailAddresses"), ["carlos@acme.example", "carlos@casa.example"]);
	assert.deepEqual(values(google, keep, "phoneNumbers"), ["+55 11 90000-0003", "+55 11 3000-0000"]);
	assert.deepEqual(fields.organizations, [{ name: "Acme", title: "Comprador" }, { name: "Beta" }]);
	assert.deepEqual(fields.birthdays, [{ date: { year: 1980, month: 3, day: 1 } }]);
	assert.deepEqual(fields.relations, [{ person: "Júlia", type: "spouse" }]);
	assert.deepEqual(fields.memberships, [inGroup("contactGroups/myContacts"), inGroup(group)]);
	assert.equal(photo, JPEG);
	const notes = fields.biographies![0]!.value!;
	for (const part of ["Cliente desde 2020", "Prefere ligação", "Outro nome: Carlinhos D."]) assert.ok(notes.includes(part), part);

	assert.equal(preview.result.birthday, "1980-03-01");
	assert.equal(preview.would_delete[0].resource_name, duplicate);
	const left = preview.left_out.join("\n");
	for (const part of [/etiqueta "home"/, /etiqueta "work"/, /friends/]) assert.match(left, part);
	assert.equal(preview.left_out.length, 3, left);
});

test("a prévia não grava, e a ordem é gravar, conferir e só então apagar", async () => {
	const { google, call } = await setup();
	const { keep, duplicate } = people(google);
	const { confirm_token } = await call("preview_merge_contacts", { keep, duplicates: [duplicate] });
	assert.equal(google.writes().length, 0);
	google.calls = [];
	await call("merge_contacts", { keep, duplicates: [duplicate], confirm_token });
	const steps = google.calls.map((c) => `${c.method} ${c.path}`);
	const update = steps.indexOf(`PATCH ${keep}:updateContact`);
	const check = steps.indexOf(`GET ${keep}`, update);
	const remove = steps.indexOf(`DELETE ${duplicate}:deleteContact`);
	assert.ok(update > 0 && update < check && check < remove && remove === steps.length - 1, steps.join("\n"));
});

test("junta vários de uma vez, sem repetir notas nem dados", async () => {
	const { google, merge } = await setup();
	const same: Fields = {
		names: [{ givenName: "Eva", familyName: "Reis" }],
		emailAddresses: [{ value: "eva@x.example" }],
		biographies: [{ value: "Nota igual" }],
	};
	const names = [same, same, { ...same, phoneNumbers: [{ value: "+55 11 90000-0009" }] }].map((f) => google.add(f));
	const { result } = await merge(names[0]!, names[1]!, names[2]!);
	assert.equal(result.deleted.length, 2);
	const { fields } = google.contacts.get(names[0]!)!;
	assert.equal(fields.biographies![0]!.value, "Nota igual");
	assert.equal(fields.emailAddresses!.length, 1);
	assert.equal(fields.phoneNumbers!.length, 1);
});

test("duplicado que não acrescenta nada: só apaga", async () => {
	const { google, merge } = await setup();
	const [a, b] = [1, 2].map(() => google.add({ names: [{ givenName: "Eva" }], emailAddresses: [{ value: "eva@x.example" }] }));
	const { preview } = await merge(a!, b!);
	assert.deepEqual([preview.added, preview.left_out], [[], []]);
	assert.deepEqual(google.writes().map((c) => c.method), ["DELETE"]);
});

test("aniversário: completa o ano que faltava e anota o que diverge", async () => {
	const { google, merge } = await setup();
	const born = (date: object) => google.add({ names: [{ givenName: "Léo" }], birthdays: [{ date }] });
	const [a, b, c] = [born({ month: 5, day: 2 }), born({ year: 1990, month: 5, day: 2 }), born({ year: 1991, month: 5, day: 3 })];
	await merge(a, b, c);
	const { fields } = google.contacts.get(a)!;
	assert.deepEqual(fields.birthdays, [{ date: { year: 1990, month: 5, day: 2 } }]);
	assert.match(fields.biographies![0]!.value!, /Outro aniversário: 1991-05-03/);
});

test("se qualquer contato muda depois da prévia, não altera nada", async () => {
	const { google, call, refuse } = await setup();
	const { keep, duplicate } = people(google);
	for (const changed of [keep, duplicate]) {
		const { confirm_token } = await call("preview_merge_contacts", { keep, duplicates: [duplicate] });
		google.touch(changed, { nicknames: [{ value: `N${changed}` }] });
		await refuse("merge_contacts", { keep, duplicates: [duplicate], confirm_token }, /mudou depois da prévia/);
	}
	const { confirm_token } = await call("preview_merge_contacts", { keep, duplicates: [duplicate] });
	await refuse("merge_contacts", { keep: duplicate, duplicates: [keep], confirm_token }, /não vale/);
	await refuse("preview_merge_contacts", { keep, duplicates: [keep] }, /repete o mesmo contato/);
	assert.equal(google.writes().length, 0);
});

test("se o Google perde um dado na gravação, ninguém é apagado", async () => {
	const { google, merge } = await setup();
	const { keep, duplicate } = people(google);
	google.before = ({ method, path }) => {
		if (method === "GET" && path === keep && google.writes().length) {
			google.contacts.get(keep)!.fields.emailAddresses = [{ value: "carlos@acme.example" }];
		}
	};
	const { result } = await merge(keep, duplicate);
	assert.equal(result.status, "partial");
	assert.match(result.not_deleted[0].why, /não consegui confirmar/);
	assert.ok(google.contacts.has(duplicate));
});

test("se o duplicado muda durante a junção, ele fica", async () => {
	const { google, merge } = await setup();
	const { keep, duplicate } = people(google);
	google.before = ({ method }) => {
		if (method === "PATCH") google.touch(duplicate, { nicknames: [{ value: "novo" }] });
	};
	const { result } = await merge(keep, duplicate);
	assert.match(result.not_deleted[0].why, /mudou durante a junção/);
	assert.ok(google.contacts.has(duplicate));
});

test("se os dois endereços passam a ser a mesma pessoa, não apaga o contato que ficou", async () => {
	const { google, merge } = await setup();
	const { keep, duplicate } = people(google);
	google.before = ({ method, path }) => {
		if (method === "GET" && path === duplicate && google.writes().length) google.contacts.set(duplicate, google.contacts.get(keep)!);
	};
	const { result } = await merge(keep, duplicate);
	assert.match(result.not_deleted[0].why, /outro contato/);
	assert.ok(google.contacts.has(keep));
	assert.ok(!google.writes().some((c) => c.method === "DELETE"));
});

test("falha no meio dos duplicados: diz quem sobrou, e repetir termina sem sujeira", async () => {
	const { google, merge } = await setup();
	const make = (n: string) => google.add({ names: [{ givenName: "Gil" }], nicknames: [{ value: n }], biographies: [{ value: `nota ${n}` }] });
	const [a, b, c] = [make("a"), make("b"), make("c")];
	google.before = ({ method, path }) => {
		if (method === "DELETE" && path.startsWith(b)) throw new Error("rede caiu");
	};
	const first = await merge(a, b, c);
	assert.deepEqual([first.result.deleted, first.result.not_deleted[0].resource_name], [[c], b]);
	google.before = () => {};
	const notes = google.contacts.get(a)!.fields.biographies![0]!.value;
	const second = await merge(a, b);
	assert.equal(second.result.status, "done");
	assert.equal(google.contacts.get(a)!.fields.biographies![0]!.value, notes);
});

test("foto que não baixa aparece na prévia, e não trava a junção", async () => {
	const { google, call, merge } = await setup();
	const { keep, duplicate } = people(google);
	google.contacts.get(duplicate)!.photo = Buffer.from("não é imagem").toString("base64");
	const { preview } = await merge(keep, duplicate);
	assert.match(preview.left_out.join("\n"), /não consegui baixar/);
	assert.equal((await call("get_contact", { resource_name: keep })).contact.has_photo, undefined);
});

test("não mexe em pessoa que reúne dois contatos salvos", async () => {
	const { google, refuse } = await setup();
	const { keep, duplicate } = people(google);
	const person = google.person.bind(google);
	google.person = (name, sources) => {
		const p = person(name, sources);
		if (name === keep) p.metadata!.sources!.push({ type: "CONTACT", id: "outro", etag: "e" });
		return p;
	};
	await refuse("preview_merge_contacts", { keep, duplicates: [duplicate] }, /mais de um contato salvo/);
});

test("a ordem em que o Google devolve os itens não muda nada", async () => {
	const { google, merge } = await setup();
	google.shuffle = true;
	for (let i = 0; i < 10; i++) {
		const { keep, duplicate } = people(google);
		assert.equal((await merge(keep, duplicate)).result.status, "done");
	}
});

test("não confunde texto parecido nem ramais diferentes", async () => {
	const { google, merge } = await setup();
	const make = (note: string, phone: string) => google.add({ names: [{ givenName: "Ana" }], biographies: [{ value: note }], phoneNumbers: [{ value: phone }] });
	const [a, b] = [make("Mora no apto 101", "+55 11 3000-0000 ramal 12"), make("apto 10", "+55 11 3000-0000 ramal 34")];
	await merge(a, b);
	assert.equal(google.contacts.get(a)!.fields.biographies![0]!.value, "Mora no apto 101\n\napto 10");
	assert.equal(values(google, a, "phoneNumbers")!.length, 2);
});

test("quem fica num grupo antigo do Google continua nele e ainda ganha marcador", async () => {
	const { google, merge } = await setup();
	const group = google.addGroup("Clientes");
	const mine = (g: string) => ({ names: [{ givenName: "Ana" }], memberships: [inGroup("contactGroups/myContacts"), inGroup(g)] });
	const [a, b] = [google.add(mine("contactGroups/friends")), google.add(mine(group))];
	await merge(a, b);
	assert.equal(google.contacts.get(a)!.fields.memberships!.length, 3);
});
