/** Foto do contato. No contato ela é só leitura: para mudar de dono, é baixar e enviar. */
import type { PeopleApi, Person } from "./people-api.ts";
import { toBase64 } from "./secrets.ts";

const MAX_BYTES = 5 * 1024 * 1024;

/** Foto posta no contato. Ignora a inicial colorida e a foto do perfil público. */
export const photoUrl = (person: Person): string | undefined =>
	person.photos?.find((p) => p.url && !p.default && (p.metadata?.source?.type ?? "CONTACT") === "CONTACT")?.url;

/** Baixa a foto em base64, só dos servidores de imagem do Google. Devolve undefined se não der. */
export async function downloadPhoto(address: string): Promise<string | undefined> {
	try {
		const url = new URL(address);
		if (url.protocol !== "https:" || !url.hostname.endsWith(".googleusercontent.com")) return undefined;
		url.searchParams.set("sz", "1000"); // lado em pixels, como a documentação de Photo.url manda
		const response = await fetch(url, { redirect: "manual" });
		if (!response.ok || Number(response.headers.get("Content-Length")) > MAX_BYTES) return undefined;
		const bytes = new Uint8Array(await response.arrayBuffer());
		const magic = [...bytes.subarray(0, 4)].map((b) => b.toString(16).padStart(2, "0")).join("");
		const accepted = magic.startsWith("ffd8ff") || magic === "89504e47"; // o Google aceita JPEG e PNG
		return accepted && bytes.length <= MAX_BYTES ? toBase64(bytes) : undefined;
	} catch {
		return undefined;
	}
}

export const setPhoto = (api: PeopleApi, name: string, photoBytes: string) =>
	api.send("PATCH", `${name}:updateContactPhoto`, {}, { photoBytes });

export const removePhoto = (api: PeopleApi, name: string) => api.send("DELETE", `${name}:deleteContactPhoto`);
