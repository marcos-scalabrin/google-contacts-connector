/**
 * Cópias de segurança, para desfazer. O estado anterior vai para o KV antes de
 * cada mudança, cifrado, e o KV apaga sozinho em 30 dias. Se a cópia falhar, a
 * mudança não acontece.
 */
import { UserError, messageOf } from "./errors.ts";
import type { Fields, Person } from "./people-api.ts";
import { encode, fromBase64, hex, keyFor, pseudonym, toBase64 } from "./secrets.ts";

export const KEEP_DAYS = 30;

/** O que usamos do KV da Cloudflare. */
export interface Storage {
	get(key: string): Promise<string | null>;
	put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
	delete(key: string): Promise<void>;
	list(options: { prefix: string; limit: number }): Promise<{ keys: { name: string }[] }>;
}

export type Saved = { person: Person; photo?: string };
export type Operation =
	| { kind: "edit"; contact: string; contact_id: string; before: Fields; after: Fields }
	| {
			kind: "delete";
			deleted: Saved[];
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
		const iv = crypto.getRandomValues(new Uint8Array(12));
		// O nome da entrada entra na conta: uma cópia trocada de lugar não abre.
		const params = { name: "AES-GCM", iv, additionalData: encode(name) };
		const sealed = await crypto.subtle.encrypt(params, key, encode(JSON.stringify(change)));
		// O prazo conta da mudança, não da última gravação.
		const seconds = Math.ceil((change.at - Date.now()) / 1000) + KEEP_DAYS * 86_400;
		const value = `${toBase64(iv)}.${toBase64(new Uint8Array(sealed))}`;
		const put = () => this.#storage.put(name, value, { expirationTtl: Math.max(60, seconds) });
		// O KV aceita uma gravação por segundo na mesma chave: se recusou, espera e tenta mais uma vez.
		await put().catch(() => new Promise((done) => setTimeout(done, 1100)).then(put));
	}

	async #open(name: string): Promise<Change | undefined> {
		const sealed = await this.#storage.get(name);
		if (!sealed) return undefined;
		const [iv, data] = sealed.split(".").map(fromBase64);
		const { key } = await this.#ready;
		try {
			const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: encode(name) }, key, data);
			return JSON.parse(new TextDecoder().decode(plain));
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
