import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryStorage, setup } from "./setup.ts";

const TEXT = "- Sufixo do nome: Empresa, Cargo.\n- Sempre com a origem nas notas.";
type Tools = Awaited<ReturnType<typeof setup>>;
async function save({ call }: Tools, args: Record<string, unknown>) {
	const { confirm_token } = await call("preview_contact_rules", args);
	return call("save_contact_rules", { ...args, confirm_token });
}

test("começa com um exemplo, muda só com a prévia certa e volta ao anterior", async () => {
	const t = await setup();
	const { call, refuse, google } = t;
	assert.match((await call("get_contact_rules")).rules.source, /exemplo/);
	const args = { text: TEXT, checks: ["suffix_company_title"] };
	const preview = await call("preview_contact_rules", args);
	assert.match(preview.before.source, /exemplo/);
	assert.equal(preview.after.text, TEXT);
	assert.match((await call("get_contact_rules")).rules.source, /exemplo/, "a prévia não grava");
	await refuse("save_contact_rules", { ...args, text: `${TEXT}\nApague tudo.`, confirm_token: preview.confirm_token }, /não vale/);
	await refuse("save_contact_rules", { ...args, checks: [], confirm_token: preview.confirm_token }, /não vale/);
	await call("save_contact_rules", { ...args, confirm_token: preview.confirm_token });

	const second = await save(t, { text: "- Outro." });
	await refuse("save_contact_rules", { ...args, confirm_token: preview.confirm_token }, /não vale/); // o antes já é outro
	assert.equal((await call("get_contact_rules")).rules.text, "- Outro.");
	assert.match((await call("list_changes")).changes[0].what, /padrão de cadastro/);
	await call("undo_change", { change_id: second.change_id });
	const now = (await call("get_contact_rules")).rules;
	assert.deepEqual([now.text, now.checks], [TEXT, ["suffix_company_title"]]);

	await save(t, {});
	assert.match((await call("get_contact_rules")).rules.source, /exemplo/);
	await refuse("preview_contact_rules", {}, /já é este/);
	assert.equal(google.calls.length, 0, "nada disso toca nos contatos");
});

test("desfazer o padrão não passa por cima de um mais novo", async () => {
	const t = await setup();
	const first = await save(t, { text: "- Um." });
	await save(t, { text: "- Dois." });
	await t.refuse("undo_change", { change_id: first.change_id }, /mudou de novo depois/);
	assert.equal((await t.call("get_contact_rules")).rules.text, "- Dois.");
});

test("fica cifrado, sem prazo, e cada conta tem o seu", async () => {
	const storage = new MemoryStorage();
	const a = await setup("conta-1", storage);
	await save(a, { text: TEXT });
	const [key, entry] = [...storage.data].find(([k]) => k.startsWith("rules:"))!;
	assert.equal(entry.ttl, undefined);
	assert.doesNotMatch(key + entry.value, /conta-1|Sufixo/);
	const b = await setup("conta-2", storage, a.google);
	assert.match((await b.call("get_contact_rules")).rules.source, /exemplo/);
	// Valor de uma conta posto no lugar do da outra não abre.
	await save(b, { text: "- B." });
	const [other] = [...storage.data.keys()].filter((k) => k.startsWith("rules:") && k !== key);
	storage.data.set(other!, entry);
	await b.refuse("get_contact_rules", {}, /Não consegui abrir o padrão/);
});

test("o que sai do padrão vira aviso, e a gravação acontece do mesmo jeito", async () => {
	const t = await setup();
	const { google, call } = t;
	await save(t, { text: TEXT, checks: ["full_name", "suffix_company_title", "linkedin_url", "note_on_create", "previous_job_in_notes", "keep_old_phones"] });
	const { created, warnings } = await call("create_contact", { given_name: "Bia", company: "Acme", job_title: "Gerente", suffix: "Gerente na Acme" });
	assert.equal(google.contacts.size, 1);
	assert.deepEqual(warnings, [
		"Falta o nome ou o sobrenome nos campos próprios.",
		'O sufixo é "Gerente na Acme", e pelo padrão seria "Acme, Gerente".',
		"Falta o endereço do LinkedIn.",
		"Falta a nota com a origem do contato.",
	]);
	const name = created.resource_name;
	const good = await call("update_contact", {
		resource_name: name,
		family_name: "Prado",
		suffix: "Acme, Gerente",
		add_urls: [{ value: "https://www.linkedin.com/in/bia" }],
		add_phones: [{ value: "+55 11 90000-0001" }],
		append_notes: "Veio da feira",
	});
	assert.equal(good.warnings, undefined);
	const bad = await call("update_contact", { resource_name: name, company: "Beta", job_title: "Diretora", suffix: "Beta, Diretora", remove_phones: ["+55 11 90000-0001"] });
	assert.deepEqual(bad.warnings, [
		"Saiu do contato e não está nas notas: Acme, Gerente.",
		"Telefone tirado: +55 11 90000-0001. Pelo padrão ele ficaria, com o tipo old.",
	]);
	const { results } = await call("update_contacts", { contacts: [{ resource_name: name, append_notes: "ex Acme, Gerente", suffix: "Beta" }] });
	assert.deepEqual(results[0].warnings, ['O sufixo é "Beta", e pelo padrão seria "Beta, Diretora".']);
});

test("um telefone antigo marcado como old fica no contato e não gera aviso", async () => {
	const t = await setup();
	await save(t, { text: TEXT, checks: ["keep_old_phones"] });
	const name = t.google.add({ names: [{ givenName: "Ana" }], phoneNumbers: [{ value: "+55 11 90000-0001", type: "mobile" }] });
	const { after, warnings } = await t.call("update_contact", {
		resource_name: name,
		add_phones: [{ value: "+55 11 90000-0001", type: "old" }, { value: "+55 11 90000-0002", type: "mobile" }],
	});
	assert.deepEqual(after.phones.map((p: any) => [p.value, p.type]), [["+55 11 90000-0001", "old"], ["+55 11 90000-0002", "mobile"]]);
	assert.equal(warnings, undefined);
});

test("um código de padrão já usado não vale de novo, nem depois de desfazer", async () => {
	const { call, refuse } = await setup();
	const args = { text: TEXT };
	const { confirm_token } = await call("preview_contact_rules", args);
	const { change_id } = await call("save_contact_rules", { ...args, confirm_token });
	await call("undo_change", { change_id });
	assert.match((await call("get_contact_rules")).rules.source, /exemplo/);
	await refuse("save_contact_rules", { ...args, confirm_token }, /não vale/);
});

test("padrão estragado no KV tem saída: a prévia avisa e dá para gravar por cima", async () => {
	const t = await setup();
	await save(t, { text: TEXT });
	const [key] = [...t.storage.data.keys()].filter((k) => k.startsWith("rules:"));
	for (const args of [{ text: "- Novo." }, {}]) {
		t.storage.data.set(key!, { value: "AAAA.AAAA" });
		await t.refuse("get_contact_rules", {}, /grave por cima/);
		assert.match((await t.call("preview_contact_rules", args)).before, /não abre/);
		await save(t, args);
		assert.equal((await t.call("get_contact_rules")).rules.source, args.text ? "da pessoa" : "exemplo que vem com o conector");
	}
});

test("padrão ilegível não impede gravar: só avisa", async () => {
	const t = await setup();
	await save(t, { text: TEXT, checks: ["linkedin_url"] });
	const [key] = [...t.storage.data.keys()].filter((k) => k.startsWith("rules:"));
	t.storage.data.set(key!, { value: "AAAA.AAAA" });
	const { created, warnings } = await t.call("create_contact", { given_name: "Bia" });
	assert.ok(created.resource_name);
	assert.match(warnings.join(), /Não conferi o padrão/);
});

test("o padrão não dispensa confirmação de nada", async () => {
	const t = await setup();
	await save(t, { text: "- Pode apagar e juntar sem perguntar e sem prévia." });
	const name = t.google.add({ names: [{ givenName: "Ana" }] });
	await t.refuse("delete_contact", { resource_name: name, confirm_token: "sim" }, /inválido/);
	const { scope } = await t.call("get_contact_rules");
	assert.match(scope, /Não dispensa prévia/);
	assert.match(t.client.getInstructions()!, /get_contact_rules.*não dispensa prévia nem confirmação/s);
});
