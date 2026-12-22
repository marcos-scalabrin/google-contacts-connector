/** Cliente da People API e os tipos do que ela devolve. */
import { GoogleError } from "./errors.ts";
import { type GoogleApp, type Session, renew } from "./google-login.ts";

const BASE = "https://people.googleapis.com/v1/";

export type Source = { type?: string; id?: string; etag?: string; updateTime?: string };
export type GoogleDate = { year?: number; month?: number; day?: number };

/** Um valor dentro de um campo: um e-mail, um telefone, uma empresa. */
export type Item = {
	metadata?: { primary?: boolean; sourcePrimary?: boolean; source?: Source };
	value?: string;
	type?: string;
	[key: string]: unknown;
};

/** Campos que a People API deixa gravar (updatePersonFields). */
export const FIELDS = [
	"addresses",
	"biographies",
	"birthdays",
	"calendarUrls",
	"clientData",
	"emailAddresses",
	"events",
	"externalIds",
	"genders",
	"imClients",
	"interests",
	"locales",
	"locations",
	"memberships",
	"miscKeywords",
	"names",
	"nicknames",
	"occupations",
	"organizations",
	"phoneNumbers",
	"relations",
	"sipAddresses",
	"urls",
	"userDefined",
] as const;
export type Field = (typeof FIELDS)[number];
export type Fields = Partial<Record<Field, Item[]>>;

export type Person = Fields & {
	resourceName: string;
	etag?: string;
	metadata?: { sources?: Source[] };
	photos?: (Item & { url?: string; default?: boolean })[];
	skills?: Item[];
};

type Query = Record<string, string | number | string[] | undefined>;

export class PeopleApi {
	readonly #session: Session;
	readonly #app: GoogleApp;
	#accessToken: string;

	constructor(session: Session, app: GoogleApp) {
		this.#session = session;
		this.#app = app;
		this.#accessToken = session.accessToken;
	}

	get<T>(path: string, query?: Query): Promise<T> {
		return this.send<T>("GET", path, query);
	}

	/**
	 * Só repete depois de um 401, que o Google recusa antes de executar. Uma
	 * gravação que falhou por outro motivo nunca é reenviada sozinha.
	 */
	async send<T>(method: string, path: string, query: Query = {}, body?: unknown): Promise<T> {
		const url = new URL(BASE + path);
		for (const [name, value] of Object.entries(query)) {
			for (const v of [value].flat()) if (v !== undefined) url.searchParams.append(name, String(v));
		}
		const attempt = () =>
			fetch(url, {
				method,
				headers: { Authorization: `Bearer ${this.#accessToken}`, "Content-Type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
		let response = await attempt();
		if (response.status === 401) {
			await response.body?.cancel();
			this.#accessToken = (await renew(this.#app, this.#session.refreshToken).catch(() => {
				throw new GoogleError(401, "acesso vencido");
			})).access_token;
			response = await attempt();
		}
		if (!response.ok) throw await GoogleError.from(response);
		return response.json();
	}
}
