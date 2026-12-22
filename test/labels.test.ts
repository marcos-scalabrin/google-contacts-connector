import assert from "node:assert/strict";
import { test } from "node:test";
import { inGroup } from "./fake-google.ts";
import { setup } from "./setup.ts";

async function withLabel() {
	const t = await setup();
	const group = t.google.addGroup("Ano novo");
	const [a, b, c] = ["A", "B", "C"].map((n) => t.google.add({ names: [{ givenName: n }] }));
	t.google.contacts.get(a!)!.fields.memberships!.push(inGroup(group));
	const inside = () => [...t.google.contacts].filter(([, p]) => p.fields.memberships!.some((m) => JSON.stringify(m).includes(group))).map(([n]) => n);
	return { ...t, group, a: a!, b: b!, c: c!, inside };
}

test("lista marcadores e quem está neles", async () => {
	const { call, a, refuse } = await withLabel();
	const { labels, google_groups } = await call("list_labels");
	assert.deepEqual(labels.map((l: any) => [l.name, l.contacts]), [["Ano novo", 1]]);
	assert.equal(google_groups[0].name, "myContacts");
	const { contacts } = await call("list_label_contacts", { label: "ano NOVO" });
	assert.deepEqual(contacts.map((c: any) => c.resource_name), [a]);
	await refuse("list_label_contacts", { label: "Natal" }, /Existem: Ano novo/);
});

test("põe e tira gente, e desfaz só o que mudou", async () => {
	const { call, a, b, c, inside } = await withLabel();
	const change = await call("change_label_contacts", { label: "Ano novo", add: [a, b, c] });
	assert.deepEqual(change.added, [b, c], "quem já estava não conta");
	assert.deepEqual(inside(), [a, b, c]);
	await call("undo_change", { change_id: change.change_id });
	assert.deepEqual(inside(), [a]);
	await call("change_label_contacts", { label: "Ano novo", remove: [a] });
	assert.deepEqual(inside(), []);
});

test("cria, renomeia e desfaz o nome", async () => {
	const { call, refuse, google } = await withLabel();
	const { created } = await call("create_label", { name: "Clientes" });
	await refuse("create_label", { name: "Clientes" }, /Já existe/);
	const { change_id } = await call("rename_label", { label: "Clientes", new_name: "Ativos" });
	assert.equal(google.groups.get(created.resource_name)!.name, "Ativos");
	await call("undo_change", { change_id });
	assert.equal(google.groups.get(created.resource_name)!.name, "Clientes");
});

test("não mexe nos grupos do próprio Google", async () => {
	const { refuse, google, a } = await withLabel();
	await refuse("rename_label", { label: "starred", new_name: "x" }, /próprio Google/);
	await refuse("change_label_contacts", { label: "myContacts", remove: [a] }, /todos os contatos salvos/);
	await refuse("change_label_contacts", { label: "friends", add: [a] }, /quem sai não volta/);
	assert.equal(google.writes().length, 0);
});

test("avisa quem não existe e quem não pode sair do único marcador", async () => {
	const { call, google, group } = await withLabel();
	const only = google.add({ names: [{ givenName: "Só" }], memberships: [inGroup(group)] });
	const r = await call("change_label_contacts", { label: "Ano novo", add: ["people/cfantasma"], remove: [only] });
	assert.deepEqual([r.not_found, r.kept_in_their_only_label], [["people/cfantasma"], [only]]);
	assert.deepEqual([r.added, r.removed], [[], []]);
});

const remove = async (call: (name: string, args?: Record<string, unknown>) => Promise<any>, label: string) => {
	const preview = await call("preview_delete_label", { label });
	return { preview, result: await call("delete_label", { label, confirm_token: preview.confirm_token }) };
};

test("apaga o marcador e nunca os contatos", async () => {
	const { call, google, group, a, b } = await withLabel();
	await call("change_label_contacts", { label: "Ano novo", add: [b] });
	const contacts = google.contacts.size;
	const writes = google.writes().length;
	const { confirm_token, ...preview } = await call("preview_delete_label", { label: "ano novo" });
	assert.deepEqual([preview.would_delete.name, preview.contacts_that_lose_it, preview.moved_to_my_contacts], ["Ano novo", 2, undefined]);
	assert.equal(google.writes().length, writes, "a prévia não grava");
	await call("delete_label", { label: "Ano novo", confirm_token });

	assert.ok(!google.groups.has(group));
	assert.equal(google.contacts.size, contacts);
	assert.ok(google.contacts.has(a) && google.contacts.has(b));
	const [sent, ...more] = google.calls.filter((c) => c.method === "DELETE");
	assert.equal(more.length, 0);
	assert.deepEqual([sent!.path, sent!.query.toString()], [group, "deleteContacts=false"]);
});

test("nenhuma ferramenta aceita pedido para apagar os contatos junto", async () => {
	const { client, call, google } = await withLabel();
	const { confirm_token } = await call("preview_delete_label", { label: "Ano novo" });
	for (const extra of [{ deleteContacts: true }, { delete_contacts: true }]) {
		const args = { label: "Ano novo", confirm_token, ...extra };
		const result = await client.callTool({ name: "delete_label", arguments: args }).catch(() => ({ isError: true }));
		assert.ok(result.isError);
	}
	assert.equal(google.writes().length, 0);
});

test("quem só tem aquele marcador vai antes para Meus contatos, e o desfazer devolve como era", async () => {
	const { call, google, group, a, inside } = await withLabel();
	const only = google.add({ names: [{ givenName: "Só" }], memberships: [inGroup(group)] });
	const { preview, result } = await remove(call, "Ano novo");
	assert.equal(preview.moved_to_my_contacts, 1);
	assert.deepEqual(google.contacts.get(only)!.fields.memberships, [inGroup("contactGroups/myContacts")]);

	await call("undo_change", { change_id: result.change_id });
	const back = [...google.groups.values()].find((g) => g.name === "Ano novo")!.resourceName;
	assert.notEqual(back, group);
	assert.deepEqual(google.contacts.get(only)!.fields.memberships, [inGroup(back)]);
	assert.deepEqual(google.contacts.get(a)!.fields.memberships, [inGroup("contactGroups/myContacts"), inGroup(back)]);
	assert.deepEqual(inside(), []);
});

test("se não consegue dar outro grupo a alguém, não apaga o marcador", async () => {
	const { call, google, group, refuse } = await withLabel();
	const only = google.add({ names: [{ givenName: "Só" }], memberships: [inGroup(group)] });
	const { confirm_token } = await call("preview_delete_label", { label: "Ano novo" });
	google.before = ({ path, method }) => {
		if (path === "people:batchGet" && google.writes().length) google.contacts.get(only)!.fields.memberships = [inGroup(group)];
		if (method === "DELETE") assert.fail("não podia chegar aqui");
	};
	await refuse("delete_label", { label: "Ano novo", confirm_token }, /não o apaguei/);
	assert.ok(google.groups.has(group) && google.contacts.has(only));

	google.before = () => {};
	google.contacts.get(only)!.fields.memberships!.push(inGroup("contactGroups/myContacts"));
	const { changes } = await call("list_changes");
	const { notes } = await call("undo_change", { change_id: changes[0].change_id });
	assert.match(notes[0], /ainda existe/);
	assert.deepEqual(google.contacts.get(only)!.fields.memberships, [inGroup(group)]);
});

test("se o marcador muda depois da prévia, ou o código é de outro, não apaga", async () => {
	const { call, google, b, c, group, refuse, storage } = await withLabel();
	google.addGroup("Outro");
	const { confirm_token } = await call("preview_delete_label", { label: "Ano novo" });
	await refuse("delete_label", { label: "Outro", confirm_token }, /não vale/);
	await refuse("delete_label", { label: "Ano novo", confirm_token: "sim" }, /inválido/);
	google.contacts.get(b)!.fields.memberships!.push(inGroup(group));
	await refuse("delete_label", { label: "Ano novo", confirm_token }, /mudou depois da prévia/);
	const contact = await call("preview_delete_contact", { resource_name: c });
	await refuse("delete_label", { label: "Ano novo", confirm_token: contact.confirm_token }, /não vale/);
	const again = await call("preview_delete_label", { label: "Ano novo" });
	storage.broken = true;
	await refuse("delete_label", { label: "Ano novo", confirm_token: again.confirm_token }, /não mudei nada/);
	assert.equal(google.writes().length, 0);
});

test("não apaga grupo do próprio Google", async () => {
	const { refuse, google } = await withLabel();
	for (const label of ["myContacts", "starred", "friends", "contactGroups/myContacts"]) {
		await refuse("preview_delete_label", { label }, /próprio Google/);
		await refuse("delete_label", { label, confirm_token: `${Date.now()}.${"A".repeat(43)}=` }, /próprio Google/);
	}
	assert.equal(google.writes().length, 0);
});

test("marcador vazio: apaga e volta", async () => {
	const { call, google } = await withLabel();
	google.addGroup("Vazio");
	const { result } = await remove(call, "Vazio");
	assert.equal(result.contacts_that_lost_it, 0);
	await call("undo_change", { change_id: result.change_id });
	assert.ok([...google.groups.values()].some((g) => g.name === "Vazio"));
});

test("marcador com 2.300 pessoas volta em pedidos de até mil, sem quem já foi apagado", async () => {
	const { call, google, group } = await withLabel();
	const many = Array.from({ length: 2300 }, (_, i) =>
		google.add({ names: [{ givenName: `P${i}` }], memberships: [inGroup(i < 1200 ? group : "contactGroups/myContacts"), ...(i < 1200 ? [] : [inGroup(group)])] }),
	);
	const { preview, result } = await remove(call, "Ano novo");
	assert.deepEqual([preview.contacts_that_lose_it, preview.moved_to_my_contacts], [2301, 1200]);
	google.contacts.delete(many[5]!);
	google.calls = [];
	const { notes } = await call("undo_change", { change_id: result.change_id });
	assert.match(notes[0], /^1 contato/);
	const sizes = google.writes().filter((c) => c.path.endsWith("members:modify")).map((c) => [c.body.resourceNamesToAdd.length, c.body.resourceNamesToRemove.length]);
	assert.deepEqual(sizes, [[1000, 0], [1000, 0], [301, 0], [0, 1000], [0, 199]]);
	const { labels } = await call("list_labels");
	assert.equal(labels[0].contacts, 2300);
});

test("desfazer que para no meio continua, sem criar marcador em dobro", async () => {
	const { call, google, refuse } = await withLabel();
	const { result } = await remove(call, "Ano novo");
	google.before = ({ path }) => {
		if (path.endsWith("members:modify")) throw new Error("rede caiu");
	};
	await refuse("undo_change", { change_id: result.change_id }, /Pode repetir/);
	google.before = () => {};
	await call("undo_change", { change_id: result.change_id });
	const { labels } = await call("list_labels");
	assert.deepEqual(labels.map((l: any) => [l.name, l.contacts]), [["Ano novo", 1]]);
	await refuse("undo_change", { change_id: result.change_id }, /já foi desfeita/);
});

test("não mistura com um marcador novo de mesmo nome sem force", async () => {
	const { call, google, refuse, a } = await withLabel();
	const { result } = await remove(call, "Ano novo");
	const other = google.addGroup("Ano novo");
	await refuse("undo_change", { change_id: result.change_id }, /Já existe outro marcador/);
	assert.equal(google.contacts.get(a)!.fields.memberships!.length, 1);
	await call("undo_change", { change_id: result.change_id, force: true });
	assert.deepEqual(google.contacts.get(a)!.fields.memberships!.at(-1), inGroup(other));
});

test("contagem atrasada do Google não esconde quem está no marcador", async () => {
	const { call, google, b } = await withLabel();
	const real = google.fetch;
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const response = await real(input, init);
		if (!String(input).endsWith("contactGroups?pageSize=1000")) return response;
		const body = (await response.json()) as any;
		for (const g of body.contactGroups) if (g.name === "Ano novo") g.memberCount = 0;
		return Response.json(body);
	}) as typeof fetch;
	await call("change_label_contacts", { label: "Ano novo", add: [b] });
	assert.equal((await call("preview_delete_label", { label: "Ano novo" })).contacts_that_lose_it, 2);
});
