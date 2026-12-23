/**
 * Confirmação: prende uma gravação à prévia que foi mostrada.
 *
 * A prévia devolve um código assinado sobre a operação e a versão exata de cada
 * contato. Apagar e juntar só andam com ele. Assim não dá para pular a prévia,
 * trocar os contatos no caminho nem gravar em cima de algo que mudou depois.
 * O servidor não guarda nada.
 */
import { UserError } from "./errors.ts";
import { encode, fromBase64, keyFor, toBase64 } from "./secrets.ts";

const VALID_MS = 24 * 60 * 60 * 1000;

export class Confirmer {
	readonly #key: Promise<CryptoKey>;

	constructor(secret: string, account: string) {
		this.#key = keyFor(secret, "confirm", account);
		this.#key.catch(() => {}); // o erro aparece para quem usar a chave
	}

	async issue(operation: unknown, at: number): Promise<string> {
		const signature = await crypto.subtle.sign("HMAC", await this.#key, encode(JSON.stringify([at, operation])));
		return `${at}.${toBase64(new Uint8Array(signature))}`;
	}

	/** Hora em que a prévia foi feita. Só vale depois de `check`. */
	timeOf(token: string): number {
		const at = /^(\d{13})\.[A-Za-z0-9+/]{43}=$/.exec(token)?.[1];
		if (!at) throw new UserError("Código de confirmação inválido. Faça a prévia de novo e use o código que ela devolver.");
		return Number(at);
	}

	async check(token: string, operation: unknown, what = "estes contatos"): Promise<void> {
		const at = this.timeOf(token);
		const signature = fromBase64(token.slice(token.indexOf(".") + 1));
		const data = encode(JSON.stringify([at, operation]));
		if (!(await crypto.subtle.verify("HMAC", await this.#key, signature, data))) {
			throw new UserError(
				`O código não vale para ${what}: algo mudou depois da prévia, ou o código é de outra operação. Não alterei nada. Faça a prévia de novo.`,
			);
		}
		if (Date.now() - at > VALID_MS) {
			throw new UserError("A prévia tem mais de 24 horas. Não alterei nada. Faça a prévia de novo.");
		}
	}
}
