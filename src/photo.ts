/** Foto do contato. No contato ela é só leitura: para mudar de dono, é baixar e enviar. */
import { UserError } from "./errors.ts";
import type { PeopleApi, Person } from "./people-api.ts";
import { fromBase64, toBase64 } from "./secrets.ts";

const MAX_BYTES = 5 * 1024 * 1024;
/** Para foto que vem de fora. O Google reduz de qualquer jeito. */
const MAX_NEW = 2 * 1024 * 1024;

/** Foto posta no contato. Ignora a inicial colorida e a foto do perfil público. */
export const photoUrl = (person: Person): string | undefined =>
	person.photos?.find((p) => p.url && !p.default && (p.metadata?.source?.type ?? "CONTACT") === "CONTACT")?.url;

/** O Google aceita JPEG e PNG. Vale o começo do arquivo, não o nome nem o que o site diz. */
function kindOf(bytes: Uint8Array): "image/jpeg" | "image/png" | undefined {
	const magic = [...bytes.subarray(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
	return magic.startsWith("ffd8ff") ? "image/jpeg" : magic === "89504e470d0a1a0a" ? "image/png" : undefined;
}
export const mimeOf = (photo: string) => kindOf(fromBase64(photo.slice(0, 16))) ?? "image/jpeg";

/** Baixa a foto em base64, só dos servidores de imagem do Google. Devolve undefined se não der. */
export async function downloadPhoto(address: string): Promise<string | undefined> {
	try {
		const url = new URL(address);
		if (url.protocol !== "https:" || !url.hostname.endsWith(".googleusercontent.com")) return undefined;
		url.searchParams.set("sz", "1000"); // lado em pixels, como a documentação de Photo.url manda
		const response = await fetch(url, { redirect: "manual" });
		if (!response.ok || Number(response.headers.get("Content-Length")) > MAX_BYTES) return undefined;
		const bytes = new Uint8Array(await response.arrayBuffer());
		return kindOf(bytes) && bytes.length <= MAX_BYTES ? toBase64(bytes) : undefined;
	} catch {
		return undefined;
	}
}

/** Nome de site público: com domínio, sem número de IP nem rede interna. O final em letras barra IP escrito de outro jeito. */
const isPublic = (host: string) =>
	/^([a-z0-9-]+\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host) &&
	!/\.(local|localhost|internal|intranet|lan|home|corp|private|arpa|test|invalid|onion)$/.test(host);

/**
 * Lê PHOTO_SITES. Um pedido para fora pode levar dado no próprio endereço, então quem
 * publica escolhe os sites, e sem lista não há busca. O nome vale exato, sem os subdomínios.
 */
export const photoSites = (setting = ""): string[] => [
	...new Set(setting.split(/[,;\s]+/).map((site) => site.toLowerCase()).filter(isPublic)),
];

/** https, porta normal, sem senha, e num site da lista. Vale para o endereço pedido e para cada redirecionamento. */
function allowedAddress(sites: string[], address: string, base?: URL): URL {
	const url = URL.canParse(address, base) ? new URL(address, base) : undefined;
	if (!url || url.protocol !== "https:" || url.port || url.username || url.password || !sites.includes(url.hostname)) {
		throw new UserError(
			sites.length
				? `Só busco foto por https nestes sites: ${sites.join(", ")}. Para outra, mande o arquivo em image_base64.`
				: "Buscar foto na internet está desligado neste conector. Mande o arquivo em image_base64.",
		);
	}
	return url;
}

/** Busca a foto num site liberado. Não manda nada da conta, confere cada redirecionamento e para no limite de tamanho. */
export async function publicPhoto(address: string, sites: string[]): Promise<string> {
	let url = allowedAddress(sites, address);
	const signal = AbortSignal.timeout(10_000);
	for (let hop = 0; hop <= 3; hop++) {
		const response = await fetch(url, { redirect: "manual", signal, headers: { Accept: "image/jpeg, image/png" } }).catch(() => {
			throw new UserError(`Não consegui baixar a foto de ${url.hostname}.`);
		});
		const next = response.status >= 300 && response.status < 400 && response.headers.get("Location");
		if (next) {
			await response.body?.cancel();
			url = allowedAddress(sites, next, url);
			continue;
		}
		if (!response.ok) {
			await response.body?.cancel();
			throw new UserError(`${url.hostname} não entregou a foto (resposta ${response.status}).`);
		}
		return checked(await limited(response, url.hostname));
	}
	throw new UserError("O endereço da foto redireciona vezes demais.");
}

async function limited(response: Response, host: string): Promise<Uint8Array> {
	const bytes = new Uint8Array(MAX_NEW);
	let size = 0;
	try {
		for await (const part of response.body ?? []) {
			if (size + part.length > MAX_NEW) throw new UserError("A foto passa de 2 MB. Use uma menor.");
			bytes.set(part, size);
			size += part.length;
		}
	} catch (err) {
		if (err instanceof UserError) throw err;
		throw new UserError(`A foto de ${host} não chegou inteira.`);
	}
	return bytes.slice(0, size);
}

function checked(bytes: Uint8Array): string {
	if (!kindOf(bytes)) throw new UserError("O arquivo não é uma foto JPEG nem PNG, os dois tipos que o Google aceita.");
	return toBase64(bytes);
}

/** Foto mandada no pedido, em base64. */
export function typedPhoto(text: string): string {
	let bytes: Uint8Array;
	try {
		bytes = fromBase64(text.replace(/^data:image\/\w+;base64,/, ""));
	} catch {
		throw new UserError("A foto não veio em base64 válido.");
	}
	if (bytes.length > MAX_NEW) throw new UserError("A foto passa de 2 MB. Use uma menor.");
	return checked(bytes);
}

export const setPhoto = (api: PeopleApi, name: string, photoBytes: string) =>
	api.send("PATCH", `${name}:updateContactPhoto`, {}, { photoBytes });

export const removePhoto = (api: PeopleApi, name: string) => api.send("DELETE", `${name}:deleteContactPhoto`);
