/** A busca do Google. */
import type { PeopleApi, Person } from "./people-api.ts";

/** O que basta para mostrar uma linha de resultado. */
export const SUMMARY = "names,emailAddresses,phoneNumbers,organizations,metadata";

/** Usa um cache que às vezes está frio: se nada aparece, uma busca vazia o aquece e tentamos de novo. */
export async function search(api: PeopleApi, path: string, queries: string[], readMask: string, pageSize: number): Promise<Person[]> {
	const run = async (query: string, size = pageSize) =>
		(await api.get<{ results?: { person: Person }[] }>(path, { query, readMask, pageSize: size })).results ?? [];
	const all = async () => (await Promise.all(queries.map((q) => run(q)))).flat();
	let results = await all();
	if (!results.length && queries.length) {
		await run("", 1);
		await new Promise((done) => setTimeout(done, 1500));
		results = await all();
	}
	return results.map((r) => r.person);
}
