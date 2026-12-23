/**
 * O que cada versão mudou nas ferramentas. Serve para dizer a quem conectou numa
 * versão antiga o que há de novo, e se algo que ele já usava mudou.
 *
 * Ao lançar uma versão, acrescente a linha dela aqui, mesmo sem mudança nas
 * ferramentas. Um teste compara esta lista com o que o servidor publica de verdade.
 */
import type { Context } from "./actions.ts";
import { VERSION } from "./version.ts";

type Release = {
	version: string;
	added?: string[];
	/** mudou o que a ferramenta aceita, e o jeito antigo de chamar pode falhar */
	changed?: string[];
	/** ganhou opções; o jeito antigo de chamar continua valendo */
	extended?: string[];
	removed?: string[];
};

/** Da mais antiga para a mais nova. */
export const RELEASES: Release[] = [
	{ version: "1.0.0" },
	{ version: "1.1.0", added: ["preview_delete_label", "delete_label"] },
	{ version: "1.2.0", added: ["show_change"] },
	{ version: "1.2.1" },
	{ version: "1.3.0", added: ["get_version"] },
	{ version: "1.4.0" },
	{
		version: "1.5.0",
		added: [
			"get_contacts",
			"create_contacts",
			"update_contacts",
			"preview_delete_contacts",
			"delete_contacts",
			"save_other_contact",
			"preview_contact_photo",
			"change_contact_photo",
			"get_contact_rules",
			"preview_contact_rules",
			"save_contact_rules",
		],
		extended: ["create_contact", "update_contact"],
	},
];

export type News = { new_tools: string[]; changed_tools: string[]; extended_tools?: string[]; removed_tools: string[]; message: string };

/**
 * O que mudou entre a versão da conexão e a que está rodando, ou undefined se é a
 * mesma. Conexão feita antes da 1.3.0 não guardou versão: conta desde o começo.
 */
export function newsSince(connected: string | undefined, running = VERSION, releases = RELEASES): News | undefined {
	if (connected === running) return undefined;
	const at = releases.findIndex((r) => r.version === connected);
	const now = releases.findIndex((r) => r.version === running);
	const when = connected ? `na ${connected}` : "antes da 1.3.0";
	const reconnect = "desconecte e conecte de novo";
	if (now < 0 || at > now || (connected && at < 0)) {
		// Voltou para uma versão anterior, ou é uma cópia modificada: não dá para comparar.
		const message = `O conector está na ${running}, e esta conexão foi feita ${when}. Se alguma ferramenta falhar, ${reconnect}.`;
		return { new_tools: [], changed_tools: [], removed_tools: [], message };
	}

	const [added, changed, removed, extended] = [new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>()];
	for (const release of releases.slice(connected ? at + 1 : 0, now + 1)) {
		for (const tool of release.added ?? []) removed.delete(tool) ? changed.add(tool) : added.add(tool);
		for (const tool of release.changed ?? []) if (!added.has(tool)) changed.add(tool);
		for (const tool of release.extended ?? []) if (!added.has(tool)) extended.add(tool);
		for (const tool of release.removed ?? []) {
			changed.delete(tool);
			extended.delete(tool);
			if (!added.delete(tool)) removed.add(tool);
		}
	}

	for (const tool of changed) extended.delete(tool);
	const parts = [`O conector foi atualizado para a ${running}. Esta conexão foi feita ${when}.`];
	if (changed.size) parts.push(`Mudaram: ${[...changed].join(", ")}.`);
	if (removed.size) parts.push(`Saíram: ${[...removed].join(", ")}.`);
	const broken = changed.size + removed.size > 0;
	if (!broken) parts.push("As ferramentas que você já usava são chamadas do mesmo jeito.");
	if (extended.size) parts.push(`Ganharam opções: ${[...extended].join(", ")}.`);
	if (added.size) parts.push(`Novas: ${[...added].join(", ")}.`);
	if (broken) parts.push(`Para usar a versão nova sem erro, ${reconnect}.`);
	else if (added.size + extended.size) parts.push(`Se ${added.size ? "elas não aparecerem" : "as opções não aparecerem"}, ${reconnect}.`);
	else parts.push("As correções já valem, sem reconectar.");
	return { new_tools: [...added], changed_tools: [...changed], ...(extended.size && { extended_tools: [...extended] }), removed_tools: [...removed], message: parts.join(" ") };
}

/**
 * Quem já foi avisado, na memória deste servidor. Gravar no KV gastaria a cota do
 * dia, e a memória some de tempos em tempos: o pior que acontece é avisar de novo.
 */
const told = new Map<string, number>();
const QUIET = 12 * 3_600_000;

/** Aviso para acompanhar a resposta de outra ferramenta. Só quando a lista de ferramentas mudou. */
export function notice({ account, connectedWith }: Pick<Context, "account" | "connectedWith">, now = Date.now()): string | undefined {
	const news = newsSince(connectedWith);
	if (!news || !(news.new_tools.length + news.changed_tools.length + (news.extended_tools?.length ?? 0) + news.removed_tools.length)) return undefined;
	const who = `${account}/${connectedWith}`;
	if (now - (told.get(who) ?? Number.NEGATIVE_INFINITY) < QUIET) return undefined;
	if (told.size > 1000) told.clear();
	told.set(who, now);
	return `${news.message} Conte isto à pessoa em uma frase, uma vez só, depois de responder o que ela pediu.`;
}
