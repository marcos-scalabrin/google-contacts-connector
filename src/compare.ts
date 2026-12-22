/** Quando dois valores são o mesmo, quando um completa o outro e quando divergem. */
import { groupOf } from "./contact.ts";
import type { Field, Item } from "./people-api.ts";

export const fold = (value: unknown) => String(value ?? "").normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Formas de um telefone: a internacional que o Google calcula e a digitada.
 * Números só batem com os mesmos dígitos. Na dúvida, ficam os dois.
 */
export function phoneForms(phone: Item): string[] {
	const forms = [phone.canonicalForm, phone.value].map((v) => fold(v).replace(/[^\d+*#,;a-z]/g, ""));
	return [...new Set(forms.filter(Boolean))];
}

/**
 * O mesmo telefone, com ou sem código do país. O Google pode dar a mesma forma
 * internacional a dois ramais; o que foi digitado desempata.
 */
export function samePhone(a: Item, b: Item): boolean {
	const [x, y] = [a, b].map((p) => (phoneForms({ value: p.value })[0] ?? "").replace(/^\+?0*/, "")) as [string, string];
	const shared = phoneForms(a).some((form) => phoneForms(b).includes(form));
	return shared && (x.endsWith(y) || y.endsWith(x));
}

export function blank(value: unknown): boolean {
	if (Array.isArray(value)) return value.length === 0;
	if (typeof value === "object" && value !== null) return Object.values(value).every(blank);
	return !value; // undefined, "", false e 0: a API trata todos como ausentes
}

/** Tudo que `part` diz, `whole` também diz. */
export function covers(whole: unknown, part: unknown): boolean {
	if (blank(part)) return true;
	if (typeof part !== "object" || part === null) return fold(whole) === fold(part);
	if (typeof whole !== "object" || whole === null) return false;
	return Object.entries(part).every(([k, v]) => k === "metadata" || covers((whole as Record<string, unknown>)[k], v));
}

/** Cada item de `parts` tem um par só seu em `whole`. */
function pairs(whole: Item[], parts: Item[], match: (item: Item, part: Item) => boolean): boolean {
	const free = [...whole];
	return parts.every((part) => {
		const at = free.findIndex((item) => match(item, part));
		if (at < 0) return false;
		free.splice(at, 1);
		return true;
	});
}

/** Tudo de `parts` chegou em `whole`. Os itens mais completos escolhem o par primeiro. */
export const coversAll = (whole: Item[], parts: Item[]) =>
	pairs(whole, [...parts].sort((a, b) => JSON.stringify(b).length - JSON.stringify(a).length), covers);

/** Igual até na maiúscula. É a régua do desfazer: qualquer diferença conta. */
function equal(a: unknown, b: unknown): boolean {
	if (blank(a) || blank(b)) return blank(a) && blank(b);
	if (typeof a !== "object" || typeof b !== "object") return String(a).trim() === String(b).trim();
	const [x, y] = [a, b] as [Record<string, unknown>, Record<string, unknown>];
	return [...new Set([...Object.keys(x), ...Object.keys(y)])].every((k) => k === "metadata" || equal(x[k], y[k]));
}

/** O Google desmonta o endereço por extenso em rua e cidade, e escreve a data por extenso: não é mudança de ninguém. */
function essence(field: Field, item: Item): Item {
	if (field === "addresses" && item.formattedValue) return { formattedValue: item.formattedValue, type: item.type };
	if (field === "birthdays" && !blank(item.date)) return { date: item.date };
	return item;
}

/** As duas listas dizem exatamente o mesmo, em qualquer ordem. */
export const sameList = (field: Field, a: Item[], b: Item[]) =>
	a.length === b.length && pairs(a, b, (x, y) => equal(essence(field, x), essence(field, y)));

/** O que identifica um item no campo. Duas listas com um valor em comum falam da mesma coisa. */
export function idsOf(field: Field, item: Item): string[] {
	const id = (...parts: unknown[]) => (parts.every(blank) ? [] : [JSON.stringify(parts.map(fold))]);
	switch (field) {
		case "phoneNumbers":
			return phoneForms(item);
		case "addresses":
			return item.formattedValue ? id(item.formattedValue) : id(item.streetAddress, item.city, item.postalCode);
		case "organizations":
			return id(item.name);
		case "memberships":
			return id(groupOf(item));
		case "relations":
			return id(item.person, item.type);
		case "events":
			return id(blank(item.date) ? "" : JSON.stringify(item.date), item.type);
		case "imClients":
			return id(item.username, item.protocol);
		case "userDefined":
		case "clientData":
			return id(item.key, item.value);
		case "externalIds":
			return id(item.value, item.type);
		case "calendarUrls":
			return id(item.url);
		default:
			return id(item.value);
	}
}

/** Subcampos preenchidos nos dois lados com valores diferentes. */
export const conflicts = (a: Item, b: Item) =>
	Object.keys(b).filter((k) => k !== "metadata" && !blank(a[k]) && !covers(a[k], b[k]));

/** `item` com os vazios preenchidos por `extra`. */
export function complete(item: Item, extra: Item): Item {
	const missing = Object.entries(extra).filter(([k, v]) => k !== "metadata" && blank(item[k]) && !blank(v));
	return { ...item, ...Object.fromEntries(missing) };
}
