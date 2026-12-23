/** O que se pode mandar ao criar e ao editar, igual para um contato e para um lote. */
import { z } from "zod";
import type { Outcome } from "../batch.ts";
import { CLEARABLE } from "../edit.ts";

const text = (max = 1000) => z.string().trim().min(1).max(max);
const several = <T extends z.ZodType>(item: T) => z.array(item).max(20).optional();
const typed = several(
	z.object({ value: text(), type: text(100).optional().describe("home, work, mobile, other ou um texto livre, como old") }),
);
const custom = several(z.object({ key: text(200), value: text(5000) }));
const basics = {
	prefix: text().optional().describe("Antes do nome, como Dra."),
	given_name: text().optional(),
	middle_name: text().optional(),
	family_name: text().optional(),
	suffix: text().optional().describe("Depois do nome, como Jr. ou o que o padrão da pessoa pedir"),
	nickname: text().optional(),
	company: text().optional(),
	job_title: text().optional(),
	department: text().optional(),
	birthday: z.string().optional().describe("AAAA-MM-DD, ou --MM-DD sem o ano"),
	notes: text(20_000).optional(),
};

export const creation = {
	...basics,
	emails: typed,
	phones: typed.describe("De preferência com o código do país, como +55 11 90000-0000"),
	addresses: typed.describe("Endereços por extenso"),
	urls: typed,
	custom_fields: custom,
};

export const edition = {
	...basics,
	notes: basics.notes.describe("Troca as notas inteiras. Para somar, use append_notes"),
	append_notes: text(20_000).optional(),
	add_emails: typed,
	remove_emails: several(text()),
	add_phones: typed,
	remove_phones: several(text()),
	add_addresses: typed,
	remove_addresses: several(text()),
	add_urls: typed,
	remove_urls: several(text()),
	set_custom_fields: custom,
	remove_custom_fields: several(text()).describe("Nomes dos campos a tirar"),
	clear: z.array(z.enum(CLEARABLE)).optional().describe("Campos a esvaziar. organization tira todas as empresas"),
};

export const ifExists = z
	.enum(["warn", "skip", "ignore"])
	.default("warn")
	.describe("Se a pessoa parece já existir: warn cria e avisa, skip não cria, ignore nem confere");

/** Avisos, só quando há. */
export const extras = ({ warnings, already_exists }: Outcome) => ({
	...(warnings?.length && { warnings }),
	...(already_exists?.length && { already_exists }),
});
