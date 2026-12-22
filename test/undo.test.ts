import assert from "node:assert/strict";
import { test } from "node:test";
import { JPEG, inGroup } from "./fake-google.ts";
import { setup, values } from "./setup.ts";

test("desfaz e refaz uma edição", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add({ names: [{ givenName: "Ana" }], emailAddresses: [{ value: "a@x.com", type: "work" }] });
	const before = structuredClone(google.contacts.get(name)!.fields);
	const { change_id } = await call("update_contact", { resource_name: name, given_name: "Bia", add_emails: [{ value: "b@x.com" }] });
	const undone = await call("undo_change", { change_id });
	assert.deepEqual(google.contacts.get(name)!.fields, before);
	await refuse("undo_change", { change_id }, /já foi desfeita/);
	await call("undo_change", { change_id: undone.redo_change_id });
	assert.deepEqual(values(google, name, "emailAddresses"), ["a@x.com", "b@x.com"]);
});

test("não descarta uma mudança mais nova sem force", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add({ names: [{ givenName: "Ana" }] });
	const { change_id } = await call("update_contact", { resource_name: name, nickname: "Um" });
	await call("update_contact", { resource_name: name, nickname: "Dois", company: "Acme" });
	await refuse("undo_change", { change_id }, /mudou de novo depois \(nicknames\)/);
	assert.deepEqual(values(google, name, "nicknames"), ["Dois"]);
	await call("undo_change", { change_id, force: true });
	const { fields } = google.contacts.get(name)!;
	assert.deepEqual([fields.nicknames, fields.organizations![0]!.name], [[], "Acme"]);
});

test("recria um contato apagado, com foto e marcador", async () => {
	const { google, call } = await setup();
	const [kept, gone] = [google.addGroup("Clientes"), google.addGroup("Temporário")];
	const name = google.add(
		{
			names: [{ givenName: "Ivo", familyName: "Sá" }],
			phoneNumbers: [{ value: "+55 11 90000-0004", type: "mobile" }],
			birthdays: [{ date: { year: 1970, month: 1, day: 2 } }],
			memberships: ["contactGroups/myContacts", kept, gone].map(inGroup),
		},
		{ photo: JPEG },
	);
	const { fields } = structuredClone(google.contacts.get(name)!);
	const { confirm_token } = await call("preview_delete_contact", { resource_name: name });
	const { change_id } = await call("delete_contact", { resource_name: name, confirm_token });
	google.groups.delete(gone);
	const { recreated, notes } = await call("undo_change", { change_id });
	const back = google.contacts.get(recreated[0])!;
	assert.notEqual(recreated[0], name);
	assert.deepEqual(back.fields, { ...fields, memberships: ["contactGroups/myContacts", kept].map(inGroup) });
	assert.equal(back.photo, JPEG);
	assert.match(notes[0], /1 marcador/);
});

test("desfaz uma junção inteira", async () => {
	const { google, call, merge } = await setup();
	const keep = google.add({ names: [{ givenName: "Ana" }], biographies: [{ value: "Nota", contentType: "TEXT_PLAIN" }] });
	const dup = google.add({ names: [{ givenName: "Aninha" }], nicknames: [{ value: "Nina" }] }, { photo: JPEG });
	const [a, b] = [keep, dup].map((n) => structuredClone(google.contacts.get(n)!.fields));
	const { result } = await merge(keep, dup);
	assert.equal(google.contacts.get(keep)!.photo, JPEG);
	const { recreated } = await call("undo_change", { change_id: result.change_id });
	assert.deepEqual(google.contacts.get(keep)!.fields, { ...a, nicknames: [] });
	assert.equal(google.contacts.get(keep)!.photo, undefined);
	assert.deepEqual(google.contacts.get(recreated[0])!.fields, b);
	assert.equal(google.contacts.get(recreated[0])!.photo, JPEG);
});

test("desfazer que falha no meio continua de onde parou, sem criar em dobro", async () => {
	const { google, call, merge, refuse } = await setup();
	const [a, b, c] = ["a", "b", "c"].map((n) => google.add({ names: [{ givenName: n }] }));
	const { result } = await merge(a!, b!, c!);
	let creations = 0;
	google.before = ({ path }) => {
		if (path === "people:createContact" && ++creations === 2) throw new Error("rede caiu");
	};
	await refuse("undo_change", { change_id: result.change_id }, /Voltaram 1 de 2/);
	google.before = () => {};
	await call("undo_change", { change_id: result.change_id });
	const names = [...google.contacts.values()].map((p) => p.fields.names![0]!.givenName).sort();
	assert.deepEqual(names, ["a", "b", "c"]);
});

test("exclusão que respondeu erro mas aconteceu continua desfazível", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add({ names: [{ givenName: "Ana" }] });
	const { confirm_token } = await call("preview_delete_contact", { resource_name: name });
	google.before = ({ method }) => {
		if (method !== "DELETE") return;
		google.contacts.delete(name);
		throw new Error("conexão caiu depois de apagar");
	};
	await refuse("delete_contact", { resource_name: name, confirm_token }, /confira o contato antes de repetir/);
	google.before = () => {};
	const { changes } = await call("list_changes");
	await call("undo_change", { change_id: changes[0].change_id });
	assert.equal([...google.contacts.values()][0]!.fields.names![0]!.givenName, "Ana");
});

test("a cópia acompanha o contato que mudou de endereço", async () => {
	const { google, call } = await setup();
	const name = google.add({ names: [{ givenName: "Ana" }] });
	google.moves.set(name, "people/cnovo");
	const { change_id } = await call("update_contact", { resource_name: name, add_emails: [{ value: "a@x.com" }] });
	await call("undo_change", { change_id });
	assert.deepEqual(values(google, "people/cnovo", "emailAddresses"), []);
});

test("não desfaz em cima de outra pessoa que ficou com o mesmo endereço", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add({ names: [{ givenName: "Ana" }] });
	const { change_id } = await call("update_contact", { resource_name: name, nickname: "Aninha" });
	google.contacts.get(name)!.id = "outra-pessoa";
	await refuse("undo_change", { change_id }, /outro contato/);
	assert.deepEqual(values(google, name, "nicknames"), ["Aninha"]);
});

test("lista do mais novo para o mais antigo, só da própria conta", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
	const one = await setup("conta-1");
	const name = one.google.add({ names: [{ givenName: "Ana" }] });
	await one.call("update_contact", { resource_name: name, nickname: "Um" });
	t.mock.timers.tick(5000);
	const { change_id } = await one.call("update_contact", { resource_name: name, company: "Acme" });
	const { changes } = await one.call("list_changes");
	assert.equal(changes.length, 2);
	assert.equal(changes[0].change_id, change_id);
	const two = await setup("conta-2", one.storage, one.google);
	assert.deepEqual((await two.call("list_changes")).changes, []);
	await two.refuse("undo_change", { change_id }, /Não achei a mudança/);
});

test("a cópia fica cifrada, sem nome nem conta à vista, e vence em 30 dias", async () => {
	const { google, storage, call } = await setup("conta-secreta");
	const name = google.add({ names: [{ givenName: "Fulana" }], emailAddresses: [{ value: "fulana@x.com" }] });
	const { change_id } = await call("update_contact", { resource_name: name, nickname: "Fu" });
	const [[key, { value, ttl }]] = [...storage.data] as [[string, { value: string; ttl: number }]];
	const seen = key + value + Buffer.from(value.split(".")[1]!, "base64").toString("latin1");
	for (const secret of ["Fulana", "fulana@x.com", "conta-secreta", name]) assert.ok(!seen.includes(secret), secret);
	assert.equal(ttl, 30 * 86_400);
	// Uma cópia adulterada não abre.
	storage.data.set(key, { value: value.slice(0, -4) + (value.endsWith("AAAA") ? "BBBB" : "AAAA"), ttl });
	const result = await call("list_changes").catch((e: Error) => e.message);
	assert.match(String(result), /Não consegui abrir/);
	assert.ok(change_id);
});

test("volta também o que só foi completado, e a troca de maiúscula", async () => {
	const { google, call } = await setup();
	const name = google.add({ names: [{ givenName: "ana" }], organizations: [{ name: "Acme" }], birthdays: [{ date: { month: 5, day: 2 } }] });
	for (const edit of [{ family_name: "Souza" }, { given_name: "Ana" }, { job_title: "CEO" }, { birthday: "1990-05-02" }]) {
		const before = structuredClone(google.contacts.get(name)!.fields);
		const { change_id } = await call("update_contact", { resource_name: name, ...edit });
		assert.notDeepEqual(google.contacts.get(name)!.fields, before);
		await call("undo_change", { change_id });
		assert.deepEqual(google.contacts.get(name)!.fields, before, JSON.stringify(edit));
	}
});

test("percebe quando alguém só completou o que o conector gravou", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add({ names: [{ givenName: "Ana" }] });
	const { change_id } = await call("update_contact", { resource_name: name, company: "Acme" });
	google.touch(name, { organizations: [{ name: "Acme", title: "Diretora", current: true }] });
	await refuse("undo_change", { change_id }, /mudou de novo depois \(organizations\)/);
});

test("duplicados voltam mesmo se o contato que ficou já sumiu", async () => {
	const { google, call, merge } = await setup();
	const [a, b] = ["a", "b"].map((n) => google.add({ names: [{ givenName: n }], nicknames: [{ value: n }] }));
	const { result } = await merge(a!, b!);
	google.contacts.delete(a!);
	const undone = await call("undo_change", { change_id: result.change_id });
	assert.match(undone.notes[0], /não existe mais/);
	assert.equal([...google.contacts.values()][0]!.fields.names![0]!.givenName, "b");
});

test("junção se desfaz mesmo com um marcador que sumiu depois", async () => {
	const { google, call, merge } = await setup();
	const [x, y] = [google.addGroup("X"), google.addGroup("Y")];
	const inMine = (g: string) => [inGroup("contactGroups/myContacts"), inGroup(g)];
	const a = google.add({ names: [{ givenName: "a" }], memberships: inMine(x) });
	const b = google.add({ names: [{ givenName: "b" }], memberships: inMine(y) });
	const { result } = await merge(a, b);
	google.groups.delete(x);
	google.touch(a, { memberships: inMine(y) });
	const undone = await call("undo_change", { change_id: result.change_id, force: true });
	assert.equal(undone.recreated.length, 1);
	assert.deepEqual(google.contacts.get(a)!.fields.memberships, [inGroup("contactGroups/myContacts")]);
});

test("não apaga uma foto que a pessoa pôs depois da junção", async () => {
	const { google, call, merge } = await setup();
	const a = google.add({ names: [{ givenName: "a" }] });
	const b = google.add({ names: [{ givenName: "b" }] }, { photo: JPEG });
	const { result } = await merge(a, b);
	const newer = Buffer.concat([Buffer.from(JPEG, "base64"), Buffer.from("nova foto")]).toString("base64");
	google.contacts.get(a)!.photo = newer;
	const { notes } = await call("undo_change", { change_id: result.change_id });
	assert.equal(google.contacts.get(a)!.photo, newer);
	assert.match(notes[0], /a foto atual ficou/);
});

test("se a resposta se perde depois de recriar, repetir não cria em dobro", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add({ names: [{ givenName: "Ana" }], phoneNumbers: [{ value: "+55 11 90000-0001" }] });
	const { confirm_token } = await call("preview_delete_contact", { resource_name: name });
	const { change_id } = await call("delete_contact", { resource_name: name, confirm_token });
	google.before = ({ path, body }) => {
		if (path !== "people:createContact") return;
		google.add(body);
		throw new Error("resposta perdida");
	};
	await refuse("undo_change", { change_id }, /Pode repetir/);
	google.before = () => {};
	await call("undo_change", { change_id });
	assert.equal(google.contacts.size, 1);
});

/** O Google passa a recusar a criação de quem tem este nome. */
const refuseToCreate = (google: { fetch: typeof fetch }, givenName: string) => {
	const real = google.fetch;
	globalThis.fetch = (async (input: any, init?: any) => {
		const creating = String(input).includes("people:createContact") && String(init?.body).includes(`"${givenName}"`);
		return creating
			? Response.json({ error: { code: 400, message: "campo recusado", status: "INVALID_ARGUMENT" } }, { status: 400 })
			: real(input, init);
	}) as typeof fetch;
	return () => void (globalThis.fetch = real);
};

test("se o Google recusa recriar um apagado, a cópia mostra tudo o que ele tinha", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add({
		names: [{ givenName: "Ivo", middleName: "Reis" }],
		phoneNumbers: [{ value: "+55 11 90000-0004" }],
		occupations: [{ value: "Piloto" }],
	});
	const { confirm_token } = await call("preview_delete_contact", { resource_name: name });
	const { change_id } = await call("delete_contact", { resource_name: name, confirm_token });
	refuseToCreate(google, "Ivo");
	await refuse("undo_change", { change_id }, /campo recusado.*show_change/);
	const { deleted, undone } = await call("show_change", { change_id });
	assert.equal(undone, false);
	assert.deepEqual(
		[deleted[0].fields.names[0].middleName, deleted[0].fields.phoneNumbers[0].value, deleted[0].fields.occupations[0].value],
		["Reis", "+55 11 90000-0004", "Piloto"],
	);
});

test("desfazer junção com um apagado recusado: os dados ficam no contato, os outros voltam, repetir termina", async () => {
	const { google, call, merge, refuse } = await setup();
	const keep = google.add({ names: [{ givenName: "Ana" }] });
	const [bad, good] = ["Bia", "Caio"].map((givenName, i) =>
		google.add({ names: [{ givenName }], phoneNumbers: [{ value: `+55 11 90000-000${i}` }] }),
	);
	const { result } = await merge(keep, bad!, good!);
	const joined = values(google, keep, "phoneNumbers");
	assert.equal(joined!.length, 2);
	const accept = refuseToCreate(google, "Bia");
	await refuse("undo_change", { change_id: result.change_id }, /Voltaram 1 de 2\. Bia falhou.*não foi mexido/);
	assert.deepEqual(values(google, keep, "phoneNumbers"), joined, "nada saiu do contato que ficou");
	accept();
	await call("undo_change", { change_id: result.change_id });
	const names = [...google.contacts.values()].map((p) => p.fields.names![0]!.givenName).sort();
	assert.deepEqual(names, ["Ana", "Bia", "Caio"]);
	assert.deepEqual(values(google, keep, "phoneNumbers") ?? [], []);
});

test("desfazer junção recusa antes de recriar alguém se o contato mudou depois", async () => {
	const { google, call, merge, refuse } = await setup();
	const keep = google.add({ names: [{ givenName: "Ana" }] });
	const dup = google.add({ names: [{ givenName: "Aninha" }], nicknames: [{ value: "Nina" }] });
	const { result } = await merge(keep, dup);
	await call("update_contact", { resource_name: keep, nickname: "Outro" });
	await refuse("undo_change", { change_id: result.change_id }, /mudou de novo depois/);
	assert.equal(google.contacts.size, 1);
});
