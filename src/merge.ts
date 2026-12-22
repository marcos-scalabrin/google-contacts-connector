/**
 * O plano de uma junção. A People API não tem comando para juntar contatos,
 * então o conector monta o contato completo e quem chama grava, confere e só
 * depois apaga os outros.
 *
 * É cálculo puro: os mesmos contatos dão sempre o mesmo plano. É isso que faz
 * a prévia aprovada valer para a gravação.
 */
import { complete, conflicts, covers, fold, idsOf, samePhone } from "./compare.ts";
import { dateText, groupOf, items, nameOf, writable } from "./contact.ts";
import { FIELDS, type Field, type Fields, type GoogleDate, type Item, type Person } from "./people-api.ts";
import { photoUrl } from "./photo.ts";

export type MergePlan = {
	/** campos que mudam no contato que fica, completos */
	fields: Fields;
	/** o que ele ganha */
	added: string[];
	/** o que não cabe nele e só continua na cópia de segurança */
	left_out: string[];
	/** de quem vem a foto, se ele não tem */
	photo_from?: string;
};

const LABEL: Record<Field, string> = {
	addresses: "endereço",
	biographies: "notas",
	birthdays: "aniversário",
	calendarUrls: "agenda",
	clientData: "dado de aplicativo",
	emailAddresses: "e-mail",
	events: "data",
	externalIds: "identificador",
	genders: "gênero",
	imClients: "mensageiro",
	interests: "interesse",
	locales: "idioma",
	locations: "local",
	memberships: "marcador",
	miscKeywords: "palavra-chave",
	names: "nome",
	nicknames: "apelido",
	occupations: "ocupação",
	organizations: "empresa",
	phoneNumbers: "telefone",
	relations: "relação",
	sipAddresses: "SIP",
	urls: "site",
	userDefined: "campo personalizado",
};

/** Aceitam um item só, então têm regra própria. */
const SINGLE = new Set<Field>(["names", "birthdays", "biographies", "genders"]);
/** O valor basta para dizer que é a mesma coisa, mesmo com outra etiqueta (casa, trabalho). */
const BY_VALUE = new Set<Field>(["emailAddresses", "phoneNumbers", "urls", "addresses", "nicknames", "memberships"]);

/** Grupos do próprio Google em que ninguém entra mais, só sai. */
const CLOSED = new Set(["all", "blocked", "chatBusy", "coworkers", "family", "friends"].map((g) => `contactGroups/${g}`));
export const acceptsMembers = (group: string) => !CLOSED.has(group);

function describe(field: Field, item: Item): string {
	const join = (...parts: unknown[]) => parts.filter(Boolean).join(", ");
	const special: Partial<Record<Field, () => string | undefined>> = {
		memberships: () => groupOf(item),
		organizations: () => join(item.title, item.department, item.name),
		events: () => join(item.type, dateText(item.date as GoogleDate)),
		relations: () => join(item.person, item.type),
		userDefined: () => `${item.key}: ${item.value}`,
		clientData: () => `${item.key}: ${item.value}`,
	};
	return `${LABEL[field]}: ${special[field]?.() ?? item.formattedValue ?? item.value ?? item.username ?? item.url ?? JSON.stringify(item)}`;
}

export function planMerge(keep: Person, others: Person[], day: string): MergePlan {
	const plan: MergePlan = { fields: {}, added: [], left_out: [] };
	const asNotes: string[] = [];

	planName(keep, others, plan, asNotes);
	planBirthday(keep, others, plan, asNotes);
	planGender(keep, others, plan);
	for (const field of FIELDS) if (!SINGLE.has(field)) planList(field, keep, others, plan);
	planNotes(keep, others, plan, asNotes, day);

	for (const other of others) {
		if (photoUrl(other)) {
			if (!photoUrl(keep) && !plan.photo_from) plan.photo_from = other.resourceName;
			else plan.left_out.push(`foto de ${nameOf(other)}`);
		}
		for (const skill of other.skills ?? []) plan.left_out.push(`habilidade: ${skill.value} (de ${nameOf(other)})`);
	}
	return plan;
}

function planName(keep: Person, others: Person[], plan: MergePlan, asNotes: string[]) {
	let [name] = items(keep, "names");
	for (const other of others) {
		const [theirs] = items(other, "names");
		if (!theirs) continue;
		const text = nameOf(other);
		if (!name) {
			name = theirs;
			plan.fields.names = [writable("names", theirs, false)];
			plan.added.push(`nome: ${text}`);
			continue;
		}
		// "Ana" dentro de "Ana Souza" não é outro nome.
		const words = fold(nameOf({ resourceName: "", names: [name] })).split(" ");
		if (!fold(text).split(" ").every((word) => words.includes(word))) asNotes.push(`Outro nome: ${text}`);
		for (const [key, value] of Object.entries(theirs)) {
			if (key.startsWith("phonetic") && !covers(name[key], value)) plan.left_out.push(`pronúncia: ${value} (de ${text})`);
		}
	}
}

function planBirthday(keep: Person, others: Person[], plan: MergePlan, asNotes: string[]) {
	let [birthday] = items(keep, "birthdays");
	for (const other of others) {
		const [theirs] = items(other, "birthdays");
		if (!theirs) continue;
		const a = birthday?.date as GoogleDate | undefined;
		const b = theirs.date as GoogleDate | undefined;
		const text = dateText(b) ?? String(theirs.text ?? "");
		const sameDay = !!a && !!b && a.month === b.month && a.day === b.day;
		if (!birthday || (sameDay && !a.year && b.year)) {
			birthday = theirs;
			plan.fields.birthdays = [writable("birthdays", theirs, false)];
			plan.added.push(`aniversário: ${text}`);
		} else if (!(sameDay && (!b.year || a.year === b.year)) && !covers(birthday, writable("birthdays", theirs, false))) {
			asNotes.push(`Outro aniversário: ${text}`);
		}
	}
}

function planGender(keep: Person, others: Person[], plan: MergePlan) {
	let [gender] = items(keep, "genders");
	for (const other of others) {
		const [theirs] = items(other, "genders");
		if (!theirs) continue;
		const clean = writable("genders", theirs, false);
		if (!gender) {
			gender = theirs;
			plan.fields.genders = [clean];
			plan.added.push("gênero");
		} else if (!covers(gender, clean)) {
			plan.left_out.push(`gênero anotado em ${nameOf(other)}`);
		}
	}
}

function planList(field: Field, keep: Person, others: Person[], plan: MergePlan) {
	const list = items(keep, field).map((item) => ({ original: item, item: writable(field, item), ids: idsOf(field, item) }));
	let changed = false;
	for (const other of others) {
		for (const raw of items(other, field)) {
			const item = writable(field, raw, false);
			const ids = idsOf(field, raw);
			const alike = list.filter(
				(entry) =>
					entry.ids.some((id) => ids.includes(id)) && (field !== "phoneNumbers" || samePhone(entry.original, raw)),
			);
			const match = BY_VALUE.has(field) ? alike[0] : alike.find((entry) => !conflicts(entry.item, item).length);

			if (!match) {
				const group = field === "memberships" ? groupOf(item) : undefined;
				if (group && !acceptsMembers(group)) {
					plan.left_out.push(`grupo antigo do Google: ${group.split("/")[1]} (de ${nameOf(other)})`);
					continue;
				}
				list.push({ original: raw, item, ids });
				changed = true;
				// Todo contato salvo está em myContacts: não é novidade.
				if (group !== "contactGroups/myContacts") plan.added.push(describe(field, item));
				continue;
			}

			for (const key of conflicts(match.item, item)) {
				// O mesmo valor escrito de outro jeito, como um telefone com traço.
				if (key === "value" || key === "formattedValue") continue;
				const what = key === "type" ? "etiqueta" : key;
				plan.left_out.push(
					`${describe(field, item)}: ${what} "${item[key]}" (de ${nameOf(other)}), fica "${match.item[key]}"`,
				);
			}
			const richer = complete(match.item, item);
			if (!covers(match.item, richer)) {
				match.item = richer;
				changed = true;
				plan.added.push(`${describe(field, richer)} (completado)`);
			}
		}
	}
	if (changed) plan.fields[field] = list.map((entry) => entry.item);
}

/** Junta as notas de todos e anota o que não coube em campo próprio. Nada entra duas vezes. */
function planNotes(keep: Person, others: Person[], plan: MergePlan, asNotes: string[], day: string) {
	const [own] = items(keep, "biographies");
	const before = own?.value ?? "";
	let text = before;
	// Compara linhas inteiras: "apto 10" não está dentro de "apto 101".
	const lines = (t: string) => `\n${t.trim().split(/\s*\n\s*/).map(fold).join("\n")}\n`;
	const missing = (part: string) => !lines(text).includes(lines(part));
	const append = (part: string) => {
		text = text ? `${text}\n\n${part}` : part;
	};
	for (const other of others) {
		const theirs = items(other, "biographies")[0]?.value?.trim();
		if (!theirs || !missing(theirs)) continue;
		append(theirs);
		plan.added.push(`notas de ${nameOf(other)}`);
	}
	const extra = [...new Set(asNotes)].filter(missing);
	if (extra.length) {
		append(`[Contatos juntados em ${day}]\n${extra.join("\n")}`);
		plan.added.push(...extra.map((line) => `nas notas, "${line}"`));
	}
	if (text !== before) plan.fields.biographies = [{ value: text, contentType: own?.contentType ?? "TEXT_PLAIN" }];
}
