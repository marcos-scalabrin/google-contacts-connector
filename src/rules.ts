/**
 * Padrão de cadastro: como a pessoa gosta dos contatos. O texto é dela e fica no
 * KV, cifrado, por conta. O aplicativo lê antes de criar ou editar.
 *
 * Uma parte o conector sabe conferir sozinho (`checks`). O que não bate vira aviso
 * no resultado, nunca bloqueio. E o padrão nunca dispensa prévia nem confirmação:
 * qualquer aplicativo conectado pode propor uma mudança nele.
 */
import type { Storage } from "./backup.ts";
import { fold } from "./compare.ts";
import { items } from "./contact.ts";
import { UserError } from "./errors.ts";
import type { Item, Person } from "./people-api.ts";
import { encode, hash, keyFor, pseudonym, seal, unseal } from "./secrets.ts";

export const MAX_RULES = 8000;

/** O que o conector sabe conferir. A chave é o nome que vai em `checks`. */
export const CHECKS = {
	full_name: "nome e sobrenome preenchidos",
	suffix_company_title: 'sufixo do nome igual a "Empresa, Cargo"',
	linkedin_url: "endereço do LinkedIn entre os sites",
	note_on_create: "nota ao criar, com a origem do contato",
	previous_job_in_notes: "empresa e cargo antigos continuam nas notas quando mudam",
	keep_old_phones: "telefone antigo fica no contato, com o tipo old, em vez de sair",
} as const;
export type Check = keyof typeof CHECKS;
export const CHECK_NAMES = Object.keys(CHECKS) as [Check, ...Check[]];

export type RuleSet = { text: string; checks: Check[] };

/** Só um ponto de partida, para quem ainda não escreveu o seu. */
export const EXAMPLE: RuleSet = {
	text: `- Antes de criar, procure se a pessoa já existe.
- Nome e sobrenome nos campos próprios. Outros nomes vão no nome do meio.
- Empresa e cargo nos campos próprios.
- Telefone com o código do país.
- Nas notas, escreva como o contato chegou e quando. Acrescente às notas, nunca troque.`,
	checks: [],
};

export class Rules {
	readonly #storage: Storage;
	readonly #ready: Promise<{ key: CryptoKey; name: string }>;

	constructor(storage: Storage, secret: string, account: string) {
		this.#storage = storage;
		this.#ready = Promise.all([keyFor(secret, "rules", account), pseudonym(secret, account)]).then(([key, who]) => ({ key, name: `rules:${who}` }));
		this.#ready.catch(() => {}); // o erro aparece para quem usar
	}

	/** O padrão da pessoa, ou undefined se ela ainda não escreveu um. */
	async load(): Promise<RuleSet | undefined> {
		const { rules, unreadable } = await this.state();
		if (unreadable) throw new UserError("Não consegui abrir o padrão de cadastro: o que está guardado se estragou. Faça a prévia com o texto de novo e grave por cima.");
		return rules;
	}

	/** O mesmo, sem falhar se o guardado não abre, e com uma marca que muda a cada gravação. */
	async state(): Promise<{ rules?: RuleSet; unreadable: boolean; stamp: string }> {
		const { key, name } = await this.#ready;
		const sealed = await this.#storage.get(name);
		if (!sealed) return { unreadable: false, stamp: "" };
		const stamp = await hash(sealed);
		try {
			return { rules: JSON.parse(await unseal(key, name, sealed)) ?? undefined, unreadable: false, stamp };
		} catch {
			return { unreadable: true, stamp };
		}
	}

	/** Sem prazo: fica até a pessoa mudar. undefined volta ao exemplo, e grava um vazio para a marca mudar também. */
	async save(rules: RuleSet | undefined): Promise<void> {
		const { key, name } = await this.#ready;
		await this.#storage.put(name, await seal(key, name, encode(JSON.stringify(rules ?? null))));
	}
}

export const sameRules = (a: RuleSet | undefined, b: RuleSet | undefined) =>
	a?.text === b?.text && JSON.stringify([...(a?.checks ?? [])].sort()) === JSON.stringify([...(b?.checks ?? [])].sort());

const jobs = (person?: Person) => (person ? items(person, "organizations") : []);
const text = (value: unknown) => String(value ?? "").trim();

/** O que ficou fora do padrão neste contato. `before` só vem numa edição. */
export function review(checks: Check[], after: Person, before?: Person): string[] {
	const notes = fold(items(after, "biographies")[0]?.value);
	const [name] = items(after, "names");
	const run: Record<Check, () => (string | false | undefined)[]> = {
		full_name: () => [!(name?.givenName && name.familyName) && "Falta o nome ou o sobrenome nos campos próprios."],
		suffix_company_title: () => {
			const job = jobs(after).find((o) => o.current) ?? jobs(after)[0];
			const wanted = [text(job?.name), text(job?.title)].filter(Boolean).join(", ");
			const now = text(name?.honorificSuffix);
			return [fold(now) !== fold(wanted) && `O sufixo é "${now}", e pelo padrão seria "${wanted}".`];
		},
		linkedin_url: () => [!items(after, "urls").some((u) => /(^|[/.])linkedin\.com\//i.test(text(u.value))) && "Falta o endereço do LinkedIn."],
		note_on_create: () => [!before && !notes && "Falta a nota com a origem do contato."],
		previous_job_in_notes: () => {
			const kept = (value: string) => notes.includes(fold(value)) || jobs(after).some((o) => [o.name, o.title].some((v) => fold(v) === fold(value)));
			const lost = jobs(before).flatMap((o: Item) => [text(o.name), text(o.title)]).filter((v) => v && !kept(v));
			return [lost.length > 0 && `Saiu do contato e não está nas notas: ${[...new Set(lost)].join(", ")}.`];
		},
		keep_old_phones: () => {
			const now = new Set(items(after, "phoneNumbers").map((p) => fold(p.value)));
			const lost = before ? items(before, "phoneNumbers").map((p) => text(p.value)).filter((v) => !now.has(fold(v))) : [];
			return [lost.length > 0 && `Telefone tirado: ${lost.join(", ")}. Pelo padrão ele ficaria, com o tipo old.`];
		},
	};
	return checks.flatMap((check) => run[check]?.() ?? []).filter((line): line is string => !!line);
}
