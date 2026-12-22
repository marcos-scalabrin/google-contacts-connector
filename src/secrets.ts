/**
 * Chaves do conector. Um segredo só (CONNECTOR_SECRET) gera, por HKDF, uma
 * chave diferente para cada uso e para cada conta Google.
 */
const utf8 = new TextEncoder();
export const encode = (text: string) => utf8.encode(text);
export const hex = (data: ArrayBuffer) => Array.from(new Uint8Array(data), (b) => b.toString(16).padStart(2, "0")).join("");

export function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}
export const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function derive(secret: string, use: string, account: string) {
	if (!secret || secret.length < 32) throw new Error("Defina o segredo CONNECTOR_SECRET com pelo menos 32 caracteres");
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
export async function keyFor(secret: string, use: "confirm" | "backup", account: string): Promise<CryptoKey> {
	const { root, params } = await derive(secret, use, account);
	return use === "confirm"
		? crypto.subtle.deriveKey(params, root, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"])
		: crypto.subtle.deriveKey(params, root, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/** Apelido estável da conta, para nomear entradas no KV sem revelar quem é. */
export async function pseudonym(secret: string, account: string): Promise<string> {
	const { root, params } = await derive(secret, "pseudonym", account);
	return hex(await crypto.subtle.deriveBits(params, root, 128));
}
