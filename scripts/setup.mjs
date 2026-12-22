/** Cria o .dev.vars e sorteia o CONNECTOR_SECRET. Roda igual no Linux, no Mac e no Windows. */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const FILE = ".dev.vars";
const text = readFileSync(existsSync(FILE) ? FILE : `${FILE}.example`, "utf8");
const current = /^CONNECTOR_SECRET=(.*)$/m.exec(text)?.[1]?.trim() ?? "";
if (current.length >= 32 && !current.startsWith("troque-por")) {
	// Trocar o segredo inutilizaria as cópias de segurança já feitas.
	console.log(`${FILE} já tem um CONNECTOR_SECRET. Não mexi nele.`);
} else {
	const line = `CONNECTOR_SECRET=${randomBytes(32).toString("hex")}`;
	writeFileSync(FILE, /^CONNECTOR_SECRET=/m.test(text) ? text.replace(/^CONNECTOR_SECRET=.*$/m, line) : `${text.trimEnd()}\n${line}\n`, { mode: 0o600 });
	console.log(`${FILE} pronto, com um CONNECTOR_SECRET sorteado. Preencha o resto.`);
}
