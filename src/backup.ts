/**
 * Cópias de segurança, para desfazer. O estado anterior vai para o KV antes de
 * cada mudança, cifrado, e o KV apaga sozinho em 30 dias. Se a cópia falhar, a
 * mudança não acontece.
 */
import { UserError, messageOf } from "./errors.ts";
import type { Fields, Person } from "./people-api.ts";
import type { RuleSet } from "./rules.ts";
import { encode, hex, keyFor, pseudonym, seal, unseal } from "./secrets.ts";

export const KEEP_DAYS = 30;

/** O que usamos do KV da Cloudflare. */
export interface Storage {
	get(key: string): Promise<string | null>;
	put(key: string, value: string, options?: { expirationTtl: number }): Promise<void>;
	delete(key: string): Promise<void>;
	list(options: { prefix: string; limit: number }): Promise<{ keys: { name: string }[] }>;
}

export type Saved = { person: Person; photo?: string };
/** Um contato editado: o que mudou nele, antes e depois. */
export type Edited = { contact: string; contact_id: string; name: string; before: Fields; after: Fields };
/** Um contato que o conector criou, com os dados que recebeu. */
export type Created = { contact: string; contact_id: string; name: string; fields: Fields };
export type Operation =
	| { kind: "create"; created: Created[] }
	| { kind: "edit_many"; edited: Edited[] }
	| {
			kind: "photo";
			contact: string;
			contact_id: string;
			name: string;
			/** a foto que estava lá, em base64 */
			before?: string;
			/** havia foto, mas não deu para copiar */
			before_lost?: boolean;
			/** endereço da foto depois da mudança. Diz se alguém trocou de novo */
			photo_url?: string;
	  }
	| { kind: "rules"; before?: RuleSet; after?: RuleSet }
	| { kind: "edit"; contact: string; contact_id: string; before: Fields; after: Fields }
	| {
			kind: "delete";
			deleted: Saved[];
			/** id de quem estava no pedido e não foi apagado. Pode ser igual a um dos apagados, mas não é ele */
			spared?: string[];
			/** quem já voltou numa tentativa anterior de desfazer. Se existe, houve tentativa */
			restored?: string[];
			/** id dos contatos que o desfazer criou no lugar deles */
			recreated?: string[];
	  }
	| {
			kind: "merge";
			contact: string;
			contact_id: string;
			before: Fields;
			after: Fields;
			/** endereço da foto que veio de um duplicado */
			photo_url?: string;
			deleted: Saved[];
			restored?: string[];
			/** id dos contatos que o desfazer criou no lugar deles */
			recreated?: string[];
	  }
	| { kind: "rename_label"; label: string; before: string; after: string }
	| { kind: "label_members"; label: string; added: string[]; removed: string[] }
	| {
			kind: "delete_label";
			label: string;
			name: string;
			members: string[];
			/** quem só tinha este marcador e foi posto em Meus contatos para não ficar solto */
			rescued: string[];
			/** já houve uma tentativa de desfazer que parou no meio */
			attempted?: boolean;
	  };
export type Change = Operation & { id: string; at: number; summary: string; undone?: boolean };

export class Backups {
	readonly #storage: Storage;
	readonly #ready: Promise<{ key: CryptoKey; prefix: string }>;

	constructor(storage: Storage, secret: string, account: string) {
		this.#storage = storage;
		this.#ready = Promise.all([keyFor(secret, "backup", account), pseudonym(secret, account)]).then(([key, who]) => ({
			key,
			prefix: `backup:${who}:`,
		}));
		this.#ready.catch(() => {}); // o erro aparece para quem usar
	}

	/** Guarda antes de mudar. */
	async save(summary: string, operation: Operation): Promise<Change> {
		const at = Date.now();
		// O KV lista em ordem alfabética: com o tempo ao contrário, o mais novo vem primeiro.
		const id = `${9_999_999_999_999 - at}-${hex(crypto.getRandomValues(new Uint8Array(4)).buffer)}`;
		const change: Change = { ...operation, id, at, summary };
		try {
			await this.update(change);
		} catch (err) {
			console.error("backup failed:", messageOf(err));
			throw new UserError("Não consegui guardar a cópia de segurança, então não mudei nada. Tente de novo daqui a pouco.");
		}
		return change;
	}

	/** Anota que o desfazer começou. Se ele cair no meio, a repetição sabe que precisa procurar quem já voltou. */
	async start(change: Change): Promise<void> {
		try {
			await this.update(change);
		} catch (err) {
			console.error("backup failed:", messageOf(err));
			throw new UserError("Não consegui anotar o começo do desfazer, então não desfiz nada. Tente de novo daqui a pouco.");
		}
	}

	async update(change: Change): Promise<void> {
		const { key, prefix } = await this.#ready;
		const name = prefix + change.id;
		const value = await seal(key, name, encode(JSON.stringify(change)));
		// O prazo conta da mudança, não da última gravação.
		const seconds = Math.ceil((change.at - Date.now()) / 1000) + KEEP_DAYS * 86_400;
		const put = () => this.#storage.put(name, value, { expirationTtl: Math.max(60, seconds) });
		// O KV aceita uma gravação por segundo na mesma chave: se recusou, espera e tenta mais uma vez.
		await put().catch(() => new Promise((done) => setTimeout(done, 1100)).then(put));
	}

	async #open(name: string): Promise<Change | undefined> {
		const sealed = await this.#storage.get(name);
		if (!sealed) return undefined;
		const { key } = await this.#ready;
		try {
			return JSON.parse(await unseal(key, name, sealed));
		} catch {
			throw new UserError("Não consegui abrir a cópia de segurança. O segredo CONNECTOR_SECRET foi trocado?");
		}
	}

	async get(id: string): Promise<Change> {
		const { prefix } = await this.#ready;
		const change = await this.#open(prefix + id);
		if (!change) throw new UserError(`Não achei a mudança ${id}. As cópias duram ${KEEP_DAYS} dias.`);
		return change;
	}

	/** Joga fora a cópia de uma mudança que o Google recusou. */
	async discard(id: string): Promise<void> {
		const { prefix } = await this.#ready;
		await this.#storage.delete(prefix + id).catch(() => {});
	}

	async recent(limit: number): Promise<Change[]> {
		const { prefix } = await this.#ready;
		const { keys } = await this.#storage.list({ prefix, limit });
		const changes = await Promise.all(keys.map(({ name }) => this.#open(name)));
		return changes.filter((c) => c !== undefined);
	}
}
