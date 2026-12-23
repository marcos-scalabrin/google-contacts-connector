import assert from "node:assert/strict";
import { test } from "node:test";
import { type FakeGoogle, JPEG, Refusal, inGroup } from "./fake-google.ts";
import { setup, values } from "./setup.ts";

const person = (n: number) => ({
	names: [{ givenName: `P${n}`, middleName: "M", familyName: `S${n}`, honorificSuffix: "Acme, Gerente" }],
	emailAddresses: [{ value: `p${n}@acme.example` }],
	biographies: [{ value: `nota ${n}`, contentType: "TEXT_PLAIN" }],
});
const several = (google: FakeGoogle, count: number) => Array.from({ length: count }, (_, n) => google.add(person(n)));
/** Pedidos do Worker para fora: o plano grátis da Cloudflare aceita 50 por chamada. */
async function counting<T>(google: FakeGoogle, run: () => Promise<T>) {
	const real = globalThis.fetch;
	let count = 0;
	globalThis.fetch = ((...args: Parameters<typeof fetch>) => (count++, google.fetch(...args))) as typeof fetch;
	try {
		return { result: await run(), count };
	} finally {
		globalThis.fetch = real;
	}
}

test("lê vários de uma vez, na ordem, e diz quem não achou", async () => {
	const { google, call } = await setup();
	const [a, b] = several(google, 2) as [string, string];
	const before = google.calls.length;
	const { contacts, not_found } = await call("get_contacts", { resource_names: [b, "people/cnada", a, b] });
	assert.deepEqual(contacts.map((c: any) => [c.resource_name, c.suffix, c.notes]), [[b, "Acme, Gerente", "nota 1"], [a, "Acme, Gerente", "nota 0"]]);
	assert.deepEqual(not_found, ["people/cnada"]);
	assert.equal(google.calls.length, before + 1);
});

test("cria um lote, com um resultado por contato, e desfaz o lote inteiro", async () => {
	const { google, storage, call } = await setup();
	const old = google.add(person(99));
	const result = await call("create_contacts", {
		contacts: [
			{ given_name: "Bia", family_name: "Reis", suffix: "Beta, Diretora", emails: [{ value: "bia@beta.example" }] },
			{ notes: "ninguém" },
			{ given_name: "Caio", family_name: "Luz" },
		],
	});
	assert.deepEqual([result.done, result.not_done], [2, 1]);
	assert.deepEqual(result.results.map((r: any) => r.status), ["done", "failed", "done"]);
	assert.match(result.results[1].why, /ao menos o nome/);
	assert.equal(google.contacts.size, 3);
	assert.equal(storage.data.size, 1, "uma cópia para o lote todo");

	const { undone, redo_change_id } = await call("undo_change", { change_id: result.change_id });
	assert.match(undone, /Criar 2 contatos: Bia Reis, Beta, Diretora, Caio Luz/);
	assert.deepEqual([...google.contacts.keys()], [old], "só saíram os criados");
	await call("undo_change", { change_id: redo_change_id });
	assert.equal(google.contacts.size, 3, "e desfazer o desfazer os traz de volta");
});

test("desfazer uma criação não apaga quem foi mexido depois", async () => {
	const { google, call, refuse } = await setup();
	const { created, change_id } = await call("create_contact", { given_name: "Bia" });
	google.touch(created.resource_name, { biographies: [{ value: "nota nova", contentType: "TEXT_PLAIN" }] });
	await refuse("undo_change", { change_id }, /Mudou depois de criado: Bia\. Não apaguei ninguém/);
	assert.equal(google.contacts.size, 1);
	await call("undo_change", { change_id, force: true });
	assert.equal(google.contacts.size, 0);
});

test("avisa quem já existe; com skip não cria; telefone de empresa não basta para pular", async () => {
	const { google, call } = await setup();
	google.add({ names: [{ givenName: "Ana", familyName: "Souza", honorificSuffix: "Acme, Gerente" }], emailAddresses: [{ value: "ana@acme.example" }], phoneNumbers: [{ value: "+55 11 3000-0000" }] });
	const [email, phone, name] = [
		{ given_name: "Aninha", emails: [{ value: "ANA@acme.example" }] },
		{ given_name: "Rui", family_name: "Melo", phones: [{ value: "(11) 3000-0000" }] },
		{ given_name: "Ana", family_name: "Souza", emails: [{ value: "outra@x.example" }] },
	];
	// Um por um, pela busca do Google.
	const one = await call("create_contact", { ...email, if_exists: "skip" });
	assert.equal(one.created, null);
	assert.deepEqual(one.already_exists[0].same, ["e-mail ana@acme.example"]);
	assert.equal(google.writes().length, 0);
	// Em lote, contra a lista inteira.
	const { results } = await call("create_contacts", { contacts: [email, phone, name, email], if_exists: "skip" });
	assert.deepEqual(results.map((r: any) => r.status), ["skipped", "done", "done", "skipped"]);
	assert.deepEqual([results[1].already_exists[0].likely, results[2].already_exists[0].same], [false, ["nome"]], "avisa sem barrar");
	// O padrão é criar e avisar.
	const warned = await call("create_contact", email);
	assert.ok(warned.created.resource_name);
	assert.equal(warned.already_exists[0].likely, true);
});

test("no mesmo lote, a mesma pessoa duas vezes é notada", async () => {
	const { google, call } = await setup();
	const same = { given_name: "Bia", emails: [{ value: "bia@beta.example" }] };
	const { results } = await call("create_contacts", { contacts: [same, same], if_exists: "skip" });
	assert.deepEqual(results.map((r: any) => r.status), ["done", "skipped"]);
	assert.equal(google.contacts.size, 1);
});

test("sem conseguir conferir quem existe: skip não cria, warn cria e avisa", async () => {
	const { google, call, refuse } = await setup();
	google.before = ({ path }) => {
		if (path === "people/me/connections") throw new Error("rede");
	};
	const contacts = [{ given_name: "Bia" }, { given_name: "Caio" }];
	await refuse("create_contacts", { contacts, if_exists: "skip" }, /não criei ninguém/);
	assert.equal(google.contacts.size, 0);
	const { results } = await call("create_contacts", { contacts });
	assert.match(results[0].warnings.join(), /Não consegui conferir se a pessoa já existia/);
});

test("edita um lote: cada um com o seu, um erro não derruba os outros, e desfaz tudo junto", async () => {
	const { google, storage, call } = await setup();
	const [a, b, c] = several(google, 3) as [string, string, string];
	const original = structuredClone(google.contacts.get(a)!.fields);
	const result = await call("update_contacts", {
		contacts: [
			{ resource_name: a, family_name: "Lima", append_notes: "mais" },
			{ resource_name: b, remove_emails: ["nao@tem.example"] },
			{ resource_name: c, clear: ["suffix"] },
			{ resource_name: "people/csumiu", nickname: "x" },
		],
	});
	assert.deepEqual(result.results.map((r: any) => r.status), ["done", "failed", "done", "failed"]);
	assert.match(result.results[1].why, /não tem o e-mail/);
	assert.deepEqual(google.contacts.get(a)!.fields.names, [{ givenName: "P0", middleName: "M", familyName: "Lima", honorificSuffix: "Acme, Gerente" }]);
	assert.equal(google.contacts.get(c)!.fields.names![0]!.honorificSuffix, undefined);
	assert.equal(storage.data.size, 1);

	await call("undo_change", { change_id: result.change_id });
	assert.deepEqual(google.contacts.get(a)!.fields, original);
	assert.equal(google.contacts.get(c)!.fields.names![0]!.honorificSuffix, "Acme, Gerente");
});

test("no lote, contato que mudou no meio é recusado sozinho e sai da cópia", async () => {
	const { google, call } = await setup();
	const [a, b] = several(google, 2) as [string, string];
	google.before = ({ method, path }) => {
		if (method === "PATCH" && path.startsWith(a)) google.touch(a, { nicknames: [{ value: "de fora" }] });
	};
	const edit = (resource_name: string) => ({ resource_name, nickname: "Novo" });
	const { results, change_id } = await call("update_contacts", { contacts: [edit(a), edit(b)] });
	assert.deepEqual(results.map((r: any) => r.status), ["failed", "done"]);
	assert.deepEqual([values(google, a, "nicknames"), values(google, b, "nicknames")], [["de fora"], ["Novo"]]);
	google.before = () => {};
	const { edited } = await call("show_change", { change_id });
	assert.deepEqual(edited.map((e: any) => e.contact), [b]);
	await call("undo_change", { change_id });
	assert.deepEqual([values(google, a, "nicknames"), values(google, b, "nicknames")], [["de fora"], []]);
});

test("se a conexão cai no meio do lote, para, conta o que aconteceu, e o desfazer cobre a dúvida", async () => {
	const { google, call } = await setup();
	const all = several(google, 4);
	google.before = ({ method, path }) => {
		if (method !== "PATCH" || !path.startsWith(all[1]!)) return;
		google.touch(all[1]!, { nicknames: [{ value: "Novo" }] }); // gravou, mas a resposta se perdeu
		throw new TypeError("fetch failed");
	};
	const { results, change_id } = await call("update_contacts", { contacts: all.map((resource_name) => ({ resource_name, nickname: "Novo" })) });
	assert.deepEqual(results.map((r: any) => r.status), ["done", "unknown", "not_tried", "not_tried"]);
	google.before = () => {};
	await call("undo_change", { change_id });
	assert.deepEqual(all.map((name) => values(google, name, "nicknames")), [[], [], undefined, undefined]);
});

test("desfazer um lote editado não passa por cima de mudança mais nova", async () => {
	const { google, call, refuse } = await setup();
	const [a, b] = several(google, 2) as [string, string];
	const { change_id } = await call("update_contacts", { contacts: [a, b].map((resource_name) => ({ resource_name, nickname: "Novo" })) });
	google.touch(b, { nicknames: [{ value: "Mais novo" }] });
	await refuse("undo_change", { change_id }, /Mudou de novo depois: P1 M S1, Acme, Gerente \(nicknames\)\. Não desfiz nada/);
	assert.deepEqual(values(google, a, "nicknames"), ["Novo"]);
	await call("undo_change", { change_id, force: true });
	assert.deepEqual([values(google, a, "nicknames"), values(google, b, "nicknames")], [[], []]);
});

test("desfazer de lote que falha no meio continua na repetição", async () => {
	const { google, call, refuse } = await setup();
	const [a, b] = several(google, 2) as [string, string];
	const { change_id } = await call("update_contacts", { contacts: [a, b].map((resource_name) => ({ resource_name, nickname: "Novo" })) });
	google.before = ({ method, path }) => {
		if (method === "PATCH" && path.startsWith(b)) throw new TypeError("fetch failed");
	};
	await refuse("undo_change", { change_id }, /Voltaram 1 de 2/);
	google.before = () => {};
	await call("undo_change", { change_id });
	assert.deepEqual([values(google, a, "nicknames"), values(google, b, "nicknames")], [[], []]);
});

test("apaga um lote só com a prévia daquela lista, e devolve todos", async () => {
	const { google, call, refuse } = await setup();
	const group = google.addGroup("Clientes");
	const all = Array.from({ length: 3 }, (_, n) => google.add({ ...person(n), memberships: [inGroup("contactGroups/myContacts"), inGroup(group)] }, { photo: JPEG }));
	const preview = await call("preview_delete_contacts", { resource_names: all });
	assert.deepEqual([preview.count, preview.would_delete.length, google.writes().length], [3, 3, 0]);
	const confirm_token = preview.confirm_token;
	await refuse("delete_contacts", { resource_names: all.slice(0, 2), confirm_token }, /não vale/);
	await refuse("delete_contacts", { resource_names: [...all].reverse(), confirm_token }, /não vale/);
	await refuse("delete_contact", { resource_name: all[0]!, confirm_token }, /não vale/);
	await refuse("delete_contacts", { resource_names: [all[0]!, all[0]!], confirm_token }, /repete/);
	google.touch(all[2]!, { nicknames: [{ value: "x" }] });
	await refuse("delete_contacts", { resource_names: all, confirm_token }, /mudou depois da prévia/);
	assert.equal(google.contacts.size, 3);

	const again = await call("preview_delete_contacts", { resource_names: all });
	const gone = await call("delete_contacts", { resource_names: all, confirm_token: again.confirm_token });
	assert.deepEqual([gone.done, google.contacts.size], [3, 0]);
	const back = await call("undo_change", { change_id: gone.change_id });
	assert.equal(back.recreated.length, 3);
	for (const { fields, photo } of google.contacts.values()) {
		assert.equal(photo, JPEG);
		assert.equal(fields.names![0]!.honorificSuffix, "Acme, Gerente");
		assert.equal(fields.memberships!.length, 2);
	}
});

test("contatos idênticos no lote: quem a exclusão não apagou não passa por quem voltou", async () => {
	const { google, call, refuse } = await setup();
	const twin = () => google.add({ names: [{ givenName: "Ana" }], memberships: [inGroup("contactGroups/myContacts")] });
	const group = google.addGroup("Clientes");
	for (const failure of [400, 403, 503]) {
		// 400 recusa um só, 403 para o lote, 503 deixa a dúvida. Nos três, o do meio continua lá.
		google.contacts.clear();
		const first = twin();
		const middle = twin();
		google.contacts.get(first)!.fields.memberships!.push(inGroup(group));
		const { confirm_token } = await call("preview_delete_contacts", { resource_names: [first, middle] });
		google.before = ({ method, path }) => {
			if (method === "DELETE" && path.startsWith(middle)) throw new Refusal(failure, "X", "não");
		};
		const { change_id } = await call("delete_contacts", { resource_names: [first, middle], confirm_token });
		// O desfazer cai antes de criar, e é repetido.
		google.before = ({ path }) => {
			if (path.includes("createContact")) throw new TypeError("fetch failed");
		};
		await refuse("undo_change", { change_id }, /Voltaram 0 de/);
		google.before = () => {};
		await call("undo_change", { change_id });
		assert.equal(google.contacts.size, 2, `falha ${failure}`);
		assert.equal([...google.contacts.values()].filter((c) => c.fields.memberships!.length === 2).length, 1, "o marcador voltou");
	}
});

test("fotos demais para uma cópia só: não apaga ninguém e pede menos gente", async () => {
	const { google, call, refuse } = await setup();
	const photo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(700_000)]).toString("base64");
	const all = [1, 2].map((n) => google.add(person(n), { photo }));
	await refuse("preview_delete_contacts", { resource_names: all }, /Mande menos contatos/);
	assert.ok((await call("preview_delete_contacts", { resource_names: all.slice(1) })).confirm_token);
});

test("se apagar para no meio, a cópia guarda só quem saiu", async () => {
	const { google, call } = await setup();
	const all = several(google, 3);
	const { confirm_token } = await call("preview_delete_contacts", { resource_names: all });
	google.before = ({ method, path }) => {
		if (method === "DELETE" && path.startsWith(all[1]!)) google.contacts.delete(all[1]!); // outro aparelho apagou antes
	};
	const { results, change_id } = await call("delete_contacts", { resource_names: all, confirm_token });
	assert.deepEqual(results.map((r: any) => r.status), ["done", "failed", "done"]);
	google.before = () => {};
	assert.equal((await call("undo_change", { change_id })).recreated.length, 2);
});

test("sem cópia, o lote não muda nada; e há limite de tamanho", async () => {
	const { google, storage, client, refuse, call } = await setup();
	const all = several(google, 21);
	const { confirm_token } = await call("preview_delete_contacts", { resource_names: all.slice(0, 2) });
	storage.broken = true;
	await refuse("update_contacts", { contacts: [{ resource_name: all[0], nickname: "x" }] }, /não mudei nada/);
	await refuse("delete_contacts", { resource_names: all.slice(0, 2), confirm_token }, /não mudei nada/);
	storage.broken = false;
	const tooMany = await client.callTool({ name: "preview_delete_contacts", arguments: { resource_names: all } }).catch(() => ({ isError: true }));
	assert.ok(tooMany.isError);
	assert.equal(google.writes().length, 0);
});

test("o maior lote cabe nos 50 pedidos do plano grátis, também para desfazer", async () => {
	const { google, call } = await setup();
	const all = Array.from({ length: 20 }, (_, n) => google.add(person(n), { photo: JPEG }));
	const spent: Record<string, number> = {};
	const run = async (name: string, args: Record<string, unknown>) => {
		const { result, count } = await counting(google, () => call(name, args));
		spent[`${name} ${Object.keys(spent).length}`] = count;
		return result;
	};
	const edited = await run("update_contacts", { contacts: all.map((resource_name) => ({ resource_name, nickname: "x" })) });
	await run("undo_change", { change_id: edited.change_id });
	const { confirm_token } = await run("preview_delete_contacts", { resource_names: all });
	const gone = await run("delete_contacts", { resource_names: all, confirm_token });
	await run("undo_change", { change_id: gone.change_id });
	const made = await run("create_contacts", { contacts: all.map((_, n) => ({ given_name: `N${n}` })) });
	await run("undo_change", { change_id: made.change_id });
	assert.deepEqual(Object.entries(spent).filter(([, n]) => n > 48), [], JSON.stringify(spent));
	assert.equal(google.contacts.size, 20);
});

test("salva alguém de Outros contatos, avisa se já existe e desfaz", async () => {
	const { google, call, refuse } = await setup();
	google.others.push({ resourceName: "otherContacts/c9", names: [{ givenName: "Rita", familyName: "Melo" }], emailAddresses: [{ value: "rita@x.example" }] });
	const { other_contacts } = await call("search_contacts", { query: "rita" });
	const { created, change_id, already_exists } = await call("save_other_contact", { resource_name: other_contacts[0].resource_name });
	assert.deepEqual([created.given_name, created.emails[0].value, already_exists], ["Rita", "rita@x.example", undefined]);
	const again = await call("save_other_contact", { resource_name: "otherContacts/c9" });
	assert.equal(again.already_exists[0].resource_name, created.resource_name);
	await call("undo_change", { change_id });
	assert.equal(google.contacts.has(created.resource_name), false);
	await refuse("save_other_contact", { resource_name: "otherContacts/c1" }, /não achou/);
});
