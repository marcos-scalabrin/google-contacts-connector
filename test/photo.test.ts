import assert from "node:assert/strict";
import { test } from "node:test";
import { JPEG } from "./fake-google.ts";
import { photoSites } from "../src/photo.ts";
import { setup } from "./setup.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]).toString("base64");
const URL_OK = "https://fotos.example/ana.png";
/** Com um site liberado, como quem publica faria em PHOTO_SITES. */
const online = (sites = "fotos.example") => setup("conta-1", undefined, undefined, undefined, photoSites(sites));
const file = (data = PNG, init?: ResponseInit) => () => new Response(Buffer.from(data, "base64"), init);

test("troca a foto com prévia, mostra a imagem e volta à antiga", async () => {
	const { google, call, client, refuse } = await online();
	const name = google.add({ names: [{ givenName: "Ana" }] }, { photo: JPEG });
	google.sites.set(URL_OK, file());
	const args = { resource_name: name, action: "set", image_url: URL_OK };
	const raw = (await client.callTool({ name: "preview_contact_photo", arguments: args })) as { content: any[] };
	assert.deepEqual(raw.content[1], { type: "image", data: PNG, mimeType: "image/png" });
	assert.equal(google.writes().length, 0);
	const { confirm_token } = JSON.parse(raw.content[0].text);

	await refuse("change_contact_photo", { ...args, action: "remove", image_url: undefined, confirm_token }, /não vale/);
	google.sites.set(URL_OK, file(JPEG));
	await refuse("change_contact_photo", { ...args, confirm_token }, /mudou depois da prévia/);
	assert.equal(google.contacts.get(name)!.photo, JPEG);

	google.sites.set(URL_OK, file());
	const { change_id, confirmed } = await call("change_contact_photo", { ...args, confirm_token });
	assert.equal(confirmed, true);
	assert.equal(google.contacts.get(name)!.photo, PNG);
	assert.match((await call("show_change", { change_id })).previous_photo, /guardada/);
	const { redo_change_id } = await call("undo_change", { change_id });
	assert.equal(google.contacts.get(name)!.photo, JPEG);
	await call("undo_change", { change_id: redo_change_id });
	assert.equal(google.contacts.get(name)!.photo, PNG);
});

test("tira a foto e volta; sem foto, não há o que tirar", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add({ names: [{ givenName: "Ana" }] }, { photo: JPEG });
	const args = { resource_name: name, action: "remove" };
	const { confirm_token } = await call("preview_contact_photo", args);
	const { change_id } = await call("change_contact_photo", { ...args, confirm_token });
	assert.equal(google.contacts.get(name)!.photo, undefined);
	await refuse("preview_contact_photo", args, /não tem foto própria/);
	await call("undo_change", { change_id });
	assert.equal(google.contacts.get(name)!.photo, JPEG);
});

test("foto mandada em base64; desfazer a primeira foto deixa sem foto", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add({ names: [{ givenName: "Ana" }] });
	const args = { resource_name: name, action: "set", image_base64: `data:image/png;base64,${PNG}` };
	const { confirm_token } = await call("preview_contact_photo", args);
	const { change_id } = await call("change_contact_photo", { ...args, confirm_token });
	assert.equal(google.contacts.get(name)!.photo, PNG);
	await call("undo_change", { change_id });
	assert.equal(google.contacts.get(name)!.photo, undefined);
	await refuse("preview_contact_photo", { ...args, image_base64: Buffer.from("<svg/>").toString("base64") }, /JPEG nem PNG/);
	await refuse("preview_contact_photo", { ...args, image_base64: "não é base64!" }, /base64/);
});

test("não desfaz por cima de uma foto mais nova, e avisa quando a antiga não pôde ser copiada", async () => {
	const { google, call, refuse } = await setup();
	const name = google.add({ names: [{ givenName: "Ana" }] }, { photo: JPEG });
	const args = { resource_name: name, action: "set", image_base64: PNG };
	const { confirm_token } = await call("preview_contact_photo", args);
	const { change_id } = await call("change_contact_photo", { ...args, confirm_token });
	google.contacts.get(name)!.photo = Buffer.from([0xff, 0xd8, 0xff, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9]).toString("base64");
	await refuse("undo_change", { change_id }, /mudado de novo depois/);

	const other = google.add({ names: [{ givenName: "Rui" }] }, { photo: Buffer.from("GIF89a").toString("base64") });
	const lost = { resource_name: other, action: "set", image_base64: PNG };
	const preview = await call("preview_contact_photo", lost);
	assert.match(preview.undo, /não a traz de volta/);
	const done = await call("change_contact_photo", { ...lost, confirm_token: preview.confirm_token });
	await refuse("undo_change", { change_id: done.change_id }, /não pôde ser copiada/);
});

test("só busca foto em site liberado, por https, sem levar nada da conta", async () => {
	const { google, call, refuse } = await online();
	const name = google.add({ names: [{ givenName: "Ana" }] });
	const preview = (image_url: string) => ({ resource_name: name, action: "set", image_url });
	const asked: string[] = [];
	const real = globalThis.fetch;
	globalThis.fetch = ((input: any, init: any) => (asked.push(String(input)), real(input, init))) as typeof fetch;
	for (const bad of [
		"https://outro.example/ana.png",
		"https://www.fotos.example/ana.png",
		"https://fotos.example.outro.example/ana.png",
		"https://fotos.example@outro.example/ana.png",
		"http://fotos.example/a.png",
		"https://127.0.0.1/a.png",
		"https://2130706433/a.png",
		"https://0x7f.1/a.png",
		"https://[::1]/a.png",
		"https://169.254.169.254/latest/meta-data",
		"https://localhost/a.png",
		"https://servidor/a.png",
		"https://servidor.local/a.png",
		"https://metadata.google.internal/x",
		"https://fotos.example:8443/a.png",
		"https://ana:senha@fotos.example/a.png",
		"https://fotos.example./a.png",
		"file:///etc/passwd",
		"data:image/png;base64,AAAA",
		"fotos.example/a.png",
	]) await refuse("preview_contact_photo", preview(bad), /nestes sites: fotos\.example\./);
	assert.deepEqual(asked.filter((a) => !a.includes("googleapis.com")), [], "nenhum chegou a ser buscado");

	let headers: Headers | undefined;
	google.sites.set(URL_OK, (request) => {
		headers = request.headers;
		return file()();
	});
	await call("preview_contact_photo", preview(URL_OK));
	assert.deepEqual([headers!.get("authorization"), headers!.get("cookie")], [null, null]);
});

test("redirecionamento é conferido, e tamanho, tipo e erro do site param a busca", async () => {
	const { google, call, refuse } = await online();
	const name = google.add({ names: [{ givenName: "Ana" }] });
	const at = (path: string) => ({ resource_name: name, action: "set", image_url: `https://fotos.example/${path}` });
	const go = (path: string, to: string) => google.sites.set(`https://fotos.example/${path}`, () => new Response(null, { status: 302, headers: { Location: to } }));
	google.sites.set(URL_OK, file());
	go("bom", "/ana.png");
	assert.ok((await call("preview_contact_photo", at("bom"))).confirm_token);
	go("interno", "https://169.254.169.254/latest");
	go("inseguro", "http://fotos.example/ana.png");
	go("outro", "https://outro.example/ana.png");
	google.sites.set("https://outro.example/ana.png", () => assert.fail("saiu da lista"));
	for (const path of ["interno", "inseguro", "outro"]) await refuse("preview_contact_photo", at(path), /nestes sites/);
	go("volta", "/volta");
	await refuse("preview_contact_photo", at("volta"), /redireciona vezes demais/);

	let sent = 0;
	google.sites.set("https://fotos.example/enorme", () => {
		const chunk = new Uint8Array(256 * 1024).fill(0xff);
		return new Response(new ReadableStream({ pull: (c) => void (sent++, c.enqueue(chunk)) }));
	});
	await refuse("preview_contact_photo", at("enorme"), /passa de 2 MB/);
	assert.ok(sent < 15, `parou logo: ${sent} pedaços`);
	google.sites.set("https://fotos.example/pagina", () => new Response("<html>", { headers: { "Content-Type": "image/png" } }));
	await refuse("preview_contact_photo", at("pagina"), /JPEG nem PNG/);
	google.sites.set("https://fotos.example/negado", () => new Response("", { status: 403 }));
	await refuse("preview_contact_photo", at("negado"), /resposta 403/);
});

test("sem PHOTO_SITES, a ferramenta não oferece endereço, recusa um, e a foto em arquivo continua", async () => {
	const { google, client } = await setup();
	const name = google.add({ names: [{ givenName: "Ana" }] });
	const photoTools = async (c: typeof client) => (await c.listTools()).tools.filter((t) => t.name.includes("photo"));
	for (const tool of await photoTools(client)) {
		assert.deepEqual(Object.keys(tool.inputSchema.properties!).filter((k) => k.includes("url")), []);
		assert.doesNotMatch(tool.description!, /image_url|site/);
		assert.equal(tool.annotations!.openWorldHint, false);
	}
	google.sites.set(URL_OK, () => assert.fail("buscou"));
	const asked = await client.callTool({ name: "preview_contact_photo", arguments: { resource_name: name, action: "set", image_url: URL_OK } }).catch(() => ({ isError: true }));
	assert.equal(asked.isError, true);

	for (const tool of await photoTools((await online()).client)) {
		assert.match(JSON.stringify(tool.inputSchema.properties!.image_url), /fotos\.example/);
		assert.equal(tool.annotations!.openWorldHint, true);
	}
	const { refuse } = await online();
	await refuse("preview_contact_photo", { resource_name: name, action: "set", image_url: URL_OK, image_base64: PNG }, /uma imagem só/);
});

test("PHOTO_SITES: vazio não libera nada, e o que não é nome de site público também não", () => {
	assert.deepEqual([photoSites(), photoSites(" , ")], [[], []]);
	assert.deepEqual(photoSites("Fotos.Example, cdn.fotos.example;fotos.example"), ["fotos.example", "cdn.fotos.example"]);
	assert.deepEqual(photoSites("*, *.example, https://fotos.example, fotos.example/a, 127.0.0.1, 0x7f.1, localhost, servidor, nas.local, x.internal"), []);
});
