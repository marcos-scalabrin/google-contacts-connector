/**
 * Chaves do conector. Um segredo só (CONNECTOR_SECRET) gera, por HKDF, uma
 * chave diferente para cada uso e para cada conta Google.
 */
const utf8 = new TextEncoder();
export const encode = (text: string) => utf8.encode(text);
export const hex = (data: ArrayBuffer) => Array.from(new Uint8Array(data), (b) => b.toString(16).padStart(2, "0")).join("");

// O Worker tem a conversão pronta, umas 25 vezes mais rápida que a de baixo. Com
// foto, é a diferença entre caber ou não nos 10 ms do plano grátis. O Node 22, dos testes, não tem.
type Native = { toBase64?: () => string };
type NativeStatic = { fromBase64?: (text: string) => Uint8Array<ArrayBuffer> };

export function toBase64(bytes: Uint8Array): string {
	const native = (bytes as Native).toBase64?.();
	if (native !== undefined) return native;
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}
export const fromBase64 = (text: string): Uint8Array<ArrayBuffer> =>
	(Uint8Array as NativeStatic).fromBase64?.(text) ?? Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** Por que este CONNECTOR_SECRET não serve, ou undefined. O valor de exemplo de versões antigas é público. */
export function secretProblem(secret: string): string | undefined {
	if (secret.startsWith("troque-por")) return "CONNECTOR_SECRET ainda é o valor de exemplo";
	if (secret.length < 32) return "CONNECTOR_SECRET precisa de pelo menos 32 caracteres";
	return undefined;
}

async function derive(secret: string, use: string, account: string) {
	const problem = secretProblem(secret);
	if (problem) throw new Error(problem);
	const root = await crypto.subtle.importKey("raw", encode(secret), "HKDF", false, ["deriveKey", "deriveBits"]);
	const params = {
		name: "HKDF",
		hash: "SHA-256",
		salt: encode("google-contacts-connector/v1"),
		info: encode(`${use}/${account}`),
	};
	return { root, params };
}

/** Chave para assinar (HMAC) ou cifrar (AES-GCM). */
export async function keyFor(secret: string, use: "confirm" | "backup" | "rules", account: string): Promise<CryptoKey> {
	const { root, params } = await derive(secret, use, account);
	return use === "confirm"
		? crypto.subtle.deriveKey(params, root, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"])
		: crypto.subtle.deriveKey(params, root, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** Resumo de um arquivo, para prender a confirmação a ele. */
export const hash = async (text: string) => hex(await crypto.subtle.digest("SHA-256", encode(text)));

/** Cifra um valor do KV. O nome da entrada entra na conta: um valor trocado de lugar não abre. */
export async function seal(key: CryptoKey, name: string, data: Uint8Array<ArrayBuffer>): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encode(name) }, key, data);
	return `${toBase64(iv)}.${toBase64(new Uint8Array(sealed))}`;
}

export async function unseal(key: CryptoKey, name: string, sealed: string): Promise<string> {
	const [iv, data] = sealed.split(".").map(fromBase64) as [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>];
	return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: encode(name) }, key, data));
}

/** Apelido estável da conta, para nomear entradas no KV sem revelar quem é. */
export async function pseudonym(secret: string, account: string): Promise<string> {
	const { root, params } = await derive(secret, "pseudonym", account);
	return hex(await crypto.subtle.deriveBits(params, root, 128));
}
