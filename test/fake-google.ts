/**
 * Google de mentira, em memória. Segue as regras escritas na documentação da
 * People API e recusa o que ela diz que recusa: etag velho, dois nomes no mesmo
 * contato, máscara desconhecida, contato sem grupo, gravações em paralelo.
 */
import { FIELDS, type Field, type Fields, type Item, type Person } from "../src/people-api.ts";

type Stored = { id: string; version: number; fields: Fields; photo?: string; profile?: Fields };
type Group = { resourceName: string; name: string; groupType: string; version: number };
type Call = { method: string; path: string; query: URLSearchParams; body: any };

const SINGLE = ["names", "birthdays", "biographies", "genders"];
const READABLE = [...FIELDS, "photos", "skills", "metadata", "ageRanges", "coverPhotos"];
export const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]).toString("base64");

export class Refusal extends Error {
	status: number;
	code: string;
	constructor(status: number, code: string, message: string) {
		super(message);
		this.status = status;
		this.code = code;
	}
}
const invalid = (message: string) => new Refusal(400, "INVALID_ARGUMENT", message);
const notFound = () => new Refusal(404, "NOT_FOUND", "Requested entity was not found.");

export class FakeGoogle {
	contacts = new Map<string, Stored>();
	groups = new Map<string, Group>();
	others: Person[] = [];
	photos = new Map<string, string>();
	/** sites de fora, de onde pode vir uma foto */
	sites = new Map<string, (request: Request) => Response | Promise<Response>>();
	calls: Call[] = [];
	tokens = new Set(["token-1"]);
	refreshTokens = new Set(["refresh-1"]);
	/** a busca só acha depois de aquecida, como no Google */
	searchIsCold = false;
	/** roda antes de cada chamada: serve para falhar ou para mexer em algo no meio */
	before: (call: Call) => void | Promise<void> = () => {};
	/** a API não garante a ordem dos itens de um campo */
	shuffle = false;
	/** endereços que o Google troca depois da próxima gravação */
	moves = new Map<string, string>();
	#next = 1;
	#writing = false;

	constructor() {
		for (const g of ["myContacts", "starred", "friends"]) this.#group(`contactGroups/${g}`, g, "SYSTEM_CONTACT_GROUP");
	}

	#group(resourceName: string, name: string, groupType: string) {
		const group = { resourceName, name, groupType, version: 1 };
		this.groups.set(resourceName, group);
		return group;
	}
	addGroup(name: string) {
		return this.#group(`contactGroups/g${this.#next++}`, name, "USER_CONTACT_GROUP").resourceName;
	}
	add(fields: Fields, more: { photo?: string; profile?: Fields } = {}): string {
		const id = `id${this.#next++}`;
		const name = `people/c${id}`;
		const memberships = fields.memberships ?? [inGroup("contactGroups/myContacts")];
		this.contacts.set(name, { id, version: 1, fields: structuredClone({ ...fields, memberships }), ...more });
		return name;
	}
	/** Alguém mexe no contato por fora do conector. */
	touch(name: string, fields: Fields) {
		const contact = this.contacts.get(name)!;
		Object.assign(contact.fields, fields);
		contact.version++;
	}
	/** O Worker que estava no meio de uma gravação morreu: outro pode gravar. */
	revive() {
		this.before = () => {};
		this.#writing = false;
	}
	writes() {
		return this.calls.filter((c) => c.method !== "GET");
	}

	/** O contato como a API o devolve. */
	person(name: string, sources: string[] = []): Person {
		const contact = this.contacts.get(name);
		if (!contact) throw notFound();
		const source = { type: "CONTACT", id: contact.id };
		const person: Person = {
			resourceName: name,
			etag: `p${contact.version}`,
			metadata: { sources: [{ ...source, etag: `e${contact.version}`, updateTime: "2026-01-01T00:00:00Z" }] },
		};
		const dress = (field: Field, item: Item, i: number, from: object): Item => {
			const out: Item = { ...item, metadata: { primary: i === 0, ...item.metadata, source: from } };
			if (item.type) out.formattedType = item.type.toUpperCase();
			if (field === "names") {
				// Como no Google: "Dra. Ana Souza, Acme".
				const words = [item.honorificPrefix, item.givenName, item.middleName, item.familyName].filter(Boolean).join(" ");
				const parts = [words, item.honorificSuffix].filter(Boolean).join(", ");
				out.displayName = parts || item.unstructuredName;
				out.unstructuredName ??= parts;
			}
			if (field === "phoneNumbers") {
				// A forma internacional não leva ramal.
				const digits = item.value!.replace(/ramal.*/, "").replace(/\D/g, "");
				if (item.value!.startsWith("+")) out.canonicalForm = `+${digits}`;
				else if (digits.length >= 10) out.canonicalForm = `+55${digits}`;
			}
			return out;
		};
		for (const field of FIELDS) {
			const own = (contact.fields[field] ?? []).map((item, i) => dress(field, item, i, source));
			const withProfile = !sources.length || sources.includes("READ_SOURCE_TYPE_PROFILE");
			const profile = withProfile ? (contact.profile?.[field] ?? []) : [];
			const all = [...own, ...profile.map((item, i) => dress(field, item, i + 1, { type: "PROFILE", id: "p" }))];
			if (this.shuffle) all.sort(() => Math.random() - 0.5);
			if (all.length) person[field] = all;
		}
		if (contact.photo) {
			const url = `https://lh3.googleusercontent.com/${contact.id}-${contact.photo.length}`;
			this.photos.set(url, contact.photo);
			person.photos = [{ url, metadata: { source } }];
		} else person.photos = [{ url: "https://lh3.googleusercontent.com/letra", default: true }];
		return person;
	}

	fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		if (url.hostname === "lh3.googleusercontent.com") {
			url.search = "";
			const photo = this.photos.get(url.href);
			return photo ? new Response(Buffer.from(photo, "base64")) : new Response("", { status: 404 });
		}
		const site = this.sites.get(url.href);
		if (site) return site(request);
		if (url.hostname === "oauth2.googleapis.com") return this.#token(new URLSearchParams(await request.text()));
		const token = request.headers.get("Authorization")?.replace("Bearer ", "") ?? "";
		if (!this.tokens.has(token)) return refuse(new Refusal(401, "UNAUTHENTICATED", "Invalid Credentials"));
		if (url.hostname === "openidconnect.googleapis.com") {
			return Response.json({ sub: "1001", email: "Ana@Example.com", email_verified: true });
		}

		const text = await request.text();
		const call: Call = {
			method: request.method,
			path: decodeURIComponent(url.pathname.replace("/v1/", "")),
			query: url.searchParams,
			body: text ? JSON.parse(text) : undefined,
		};
		this.calls.push(call);
		const writing = call.method !== "GET";
		try {
			if (writing && this.#writing) throw new Error("duas gravações ao mesmo tempo");
			if (writing) this.#writing = true;
			await this.before(call);
			await new Promise((done) => setImmediate(done));
			return Response.json(this.#route(call));
		} catch (err) {
			if (err instanceof Refusal) return refuse(err);
			throw err;
		} finally {
			if (writing) this.#writing = false;
		}
	};

	#token(form: URLSearchParams): Response {
		const known = form.get("grant_type") === "authorization_code" || this.refreshTokens.has(form.get("refresh_token")!);
		if (!known) return Response.json({ error: "invalid_grant", error_description: "Token has been revoked." }, { status: 400 });
		const access_token = `token-${this.#next++}`;
		this.tokens.add(access_token);
		return Response.json({
			access_token,
			expires_in: 3599,
			refresh_token: "refresh-1",
			scope: "openid https://www.googleapis.com/auth/contacts https://www.googleapis.com/auth/contacts.other.readonly",
		});
	}

	#route({ method, path, query, body }: Call): unknown {
		const sources = query.getAll("sources");
		const mask = (name: string, allowed: readonly string[], required = true) => {
			const fields = query.get(name)?.split(",") ?? [];
			if (required && !fields.length) throw invalid(`${name} mask is required.`);
			for (const f of fields) if (!allowed.includes(f)) throw invalid(`Invalid ${name} mask path: "${f}".`);
			return fields;
		};
		const [, other] = /^(otherContacts\/\w+):copyOtherContactToMyContactsGroup$/.exec(path) ?? [];
		if (other && method === "POST") {
			const person = this.others.find((p) => p.resourceName === other);
			if (!person) throw notFound();
			const copied = String(body.copyMask).split(",");
			for (const f of copied) if (!["names", "emailAddresses", "phoneNumbers"].includes(f)) throw invalid(`Invalid copyMask path: "${f}".`);
			for (const f of String(body.readMask).split(",")) if (!READABLE.includes(f)) throw invalid(`Invalid readMask path: "${f}".`);
			return this.person(this.add(pickFields(Object.fromEntries(copied.map((f) => [f, person[f as Field]])))), body.sources);
		}
		const [, name, action] = /^(people\/c\w+)(?::(\w+))?$/.exec(path) ?? [];

		if (method === "GET" && name) {
			mask("personFields", READABLE);
			return this.person(name, sources);
		}
		if (method === "GET" && path === "people:batchGet") {
			mask("personFields", READABLE);
			const names = query.getAll("resourceNames");
			if (names.length > 200) throw invalid("Too many resource names.");
			return {
				responses: names.map((n) =>
					this.contacts.has(n)
						? { person: this.person(n, sources), requestedResourceName: n, httpStatusCode: 200 }
						: { requestedResourceName: n, httpStatusCode: 404, status: { code: 5, message: "Requested entity was not found." } },
				),
			};
		}
		if (method === "GET" && path === "people/me/connections") {
			mask("personFields", READABLE);
			const all = [...this.contacts.keys()];
			const from = Number(query.get("pageToken") ?? 0);
			const to = from + Number(query.get("pageSize") ?? 100);
			return {
				connections: all.slice(from, to).map((n) => this.person(n, sources)),
				totalItems: all.length,
				...(to < all.length && { nextPageToken: String(to) }),
			};
		}
		if (method === "GET" && (path === "people:searchContacts" || path === "otherContacts:search")) {
			mask("readMask", path.startsWith("other") ? ["emailAddresses", "metadata", "names", "phoneNumbers"] : READABLE);
			if (Number(query.get("pageSize")) > 30) throw invalid("pageSize must be at most 30.");
			const q = query.get("query")!.toLowerCase();
			if (!q) {
				this.searchIsCold = false;
				return {};
			}
			if (this.searchIsCold) return {};
			const pool = path.startsWith("other") ? this.others : [...this.contacts.keys()].map((n) => this.person(n));
			const words = (p: Person) =>
				["names", "nicknames", "emailAddresses", "phoneNumbers", "organizations"]
					.flatMap((f) => p[f as Field] ?? [])
					.flatMap((i) => [i.displayName, i.value, i.canonicalForm, i.name])
					.flatMap((v) => [String(v), ...String(v).split(" ")]);
			const results = pool.filter((p) => words(p).some((w) => w.toLowerCase().startsWith(q))).map((person) => ({ person }));
			return results.length ? { results: results.slice(0, Number(query.get("pageSize"))) } : {};
		}
		if (method === "POST" && path === "people:createContact") {
			mask("personFields", READABLE);
			this.#validate(body);
			return this.person(this.add(pickFields(body)), sources);
		}
		if (name && action === "updateContact" && method === "PATCH") {
			const fields = mask("updatePersonFields", FIELDS) as Field[];
			mask("personFields", READABLE, false);
			const contact = this.contacts.get(name);
			if (!contact) throw notFound();
			const source = body.metadata?.sources?.find((s: { type: string }) => s.type === "CONTACT");
			if (!source) throw invalid("Request person.metadata.sources is required.");
			if (source.etag !== `e${contact.version}`) {
				throw new Refusal(400, "FAILED_PRECONDITION", "Request person.etag is different than the current person.etag.");
			}
			this.#validate(body, contact);
			if (fields.includes("memberships") && !body.memberships?.length) throw invalid("memberships cannot be empty.");
			const incoming = pickFields(body);
			for (const f of fields) contact.fields[f] = incoming[f] ?? [];
			contact.version++;
			const moved = this.moves.get(name) ?? name;
			this.contacts.delete(name);
			this.contacts.set(moved, contact);
			return this.person(moved, sources);
		}
		if (name && action === "deleteContact" && method === "DELETE") {
			if (!this.contacts.delete(name)) throw notFound();
			return {};
		}
		if (name && action === "updateContactPhoto" && method === "PATCH") {
			const contact = this.contacts.get(name);
			if (!contact) throw notFound();
			contact.photo = body.photoBytes;
			contact.version++;
			return {};
		}
		if (name && action === "deleteContactPhoto" && method === "DELETE") {
			const contact = this.contacts.get(name);
			if (!contact) throw notFound();
			delete contact.photo;
			contact.version++;
			return {};
		}
		return this.#routeGroups(method, path, query, body);
	}

	#routeGroups(method: string, path: string, query: URLSearchParams, body: any): unknown {
		const members = (group: string) =>
			[...this.contacts].filter(([, c]) => c.fields.memberships?.some((m) => groupName(m) === group)).map(([n]) => n);
		const show = ({ version, ...group }: Group) => ({
			...group,
			etag: `g${version}`,
			formattedName: group.name,
			memberCount: members(group.resourceName).length,
		});
		const unique = (name: string, except?: string) => {
			if ([...this.groups.values()].some((g) => g.name === name && g.resourceName !== except)) {
				throw new Refusal(409, "ALREADY_EXISTS", "Contact group name already exists.");
			}
		};
		if (path === "contactGroups" && method === "GET") return { contactGroups: [...this.groups.values()].map(show) };
		if (path === "contactGroups" && method === "POST") {
			unique(body.contactGroup.name);
			return show(this.groups.get(this.addGroup(body.contactGroup.name))!);
		}
		const [, name, modify] = /^(contactGroups\/\w+)(\/members:modify)?$/.exec(path) ?? [];
		const group = this.groups.get(name ?? "");
		if (!group) throw notFound();
		if (modify && method === "POST") {
			const { resourceNamesToAdd: add, resourceNamesToRemove: remove } = body;
			if (add.length + remove.length > 1000) throw invalid("Too many resource names.");
			if (add.length && group.name === "friends") throw invalid("Cannot add members to this group.");
			const missing = [...add, ...remove].filter((n: string) => !this.contacts.has(n));
			const stuck: string[] = [];
			for (const n of add) this.contacts.get(n)?.fields.memberships!.push(inGroup(group.resourceName));
			for (const n of remove) {
				const contact = this.contacts.get(n);
				if (!contact) continue;
				const left = contact.fields.memberships!.filter((m) => groupName(m) !== group.resourceName);
				if (left.length) contact.fields.memberships = left;
				else stuck.push(n);
			}
			return { notFoundResourceNames: missing, canNotRemoveLastContactGroupResourceNames: stuck };
		}
		if (method === "DELETE") {
			if (group.groupType !== "USER_CONTACT_GROUP") throw invalid("Cannot delete a system contact group.");
			const inside = members(group.resourceName);
			this.groups.delete(group.resourceName);
			for (const n of inside) {
				const contact = this.contacts.get(n)!;
				contact.fields.memberships = contact.fields.memberships!.filter((m) => groupName(m) !== group.resourceName);
				// A documentação não diz o que acontece com quem fica sem grupo. Aqui vale o pior caso: some.
				if (query.get("deleteContacts") === "true" || !contact.fields.memberships.length) this.contacts.delete(n);
			}
			return {};
		}
		if (method === "PUT") {
			if (body.contactGroup.etag !== `g${group.version}`) throw new Refusal(400, "FAILED_PRECONDITION", "etag");
			unique(body.contactGroup.name, group.resourceName);
			group.name = body.contactGroup.name;
			group.version++;
			return show(group);
		}
		if (method === "GET") {
			return { ...show(group), memberResourceNames: members(group.resourceName).slice(0, Number(query.get("maxMembers") ?? 0)) };
		}
		throw notFound();
	}

	#validate(body: Fields, contact?: Stored) {
		for (const f of SINGLE) if ((body[f as Field]?.length ?? 0) > 1) throw invalid(`${f} is a singleton.`);
		for (const f of FIELDS) {
			if ((body[f]?.filter((i) => i.metadata?.sourcePrimary).length ?? 0) > 1) throw invalid(`${f}: more than one source_primary.`);
		}
		const already = contact?.fields.memberships?.map(groupName) ?? [];
		for (const m of body.memberships ?? []) {
			const group = groupName(m) ?? "";
			if (!this.groups.has(group) || (group === "contactGroups/friends" && !already.includes(group))) throw invalid(`Invalid contact group: ${group}`);
		}
	}
}

export const inGroup = (group: string): Item => ({ contactGroupMembership: { contactGroupResourceName: group } });
const groupName = (m: Item) => (m.contactGroupMembership as { contactGroupResourceName?: string })?.contactGroupResourceName;

/** Guarda só o que a API aceita; o que é calculado por ela não entra. */
function pickFields(body: Fields): Fields {
	const out: Fields = {};
	for (const field of FIELDS) {
		if (!body[field]) continue;
		out[field] = body[field].map((item) => {
			const { formattedType: _a, canonicalForm: _b, displayName, metadata, ...rest } = item;
			const kept = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== ""));
			return {
				...kept,
				...(field === "emailAddresses" && displayName ? { displayName } : {}),
				...(metadata?.sourcePrimary ? { metadata: { sourcePrimary: true } } : {}),
			};
		});
	}
	return out;
}

const refuse = (r: Refusal) =>
	Response.json({ error: { code: r.status, message: r.message, status: r.code } }, { status: r.status });
