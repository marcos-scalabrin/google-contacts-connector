/**
 * Quem pode receber acesso: o Claude, sempre, e os aplicativos que quem publicou
 * o conector puser em ALLOWED_APPS.
 *
 * O nome que aparece na página é o que o aplicativo quiser. O que não dá para um
 * site fingir é o endereço que recebe o acesso. Por isso cada aplicativo daqui é
 * um par conferido na fonte dele: o endereço do documento que o identifica
 * (client_id) e os endereços de retorno. Os dois são comparados inteiros.
 *
 * Para acrescentar outro, veja "Outros aplicativos" no GUIA.md.
 */
export type App = {
	/** o nome que vai em ALLOWED_APPS, e que fica guardado na conexão */
	id: string;
	/** como aparece para a pessoa */
	label: string;
	/** outros nomes aceitos em ALLOWED_APPS, em minúsculas e sem espaço nem hífen */
	aliases?: string[];
	clients: string[];
	/** endereços exatos, ou LOCAL: um programa neste computador, em qualquer porta */
	returns: (string | typeof LOCAL)[];
};

const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/callback$/;
const bothLocal = (...ports: number[]) => ports.flatMap((port) => [`http://localhost:${port}/callback`, `http://127.0.0.1:${port}/callback`]);

export const APPS: App[] = [
	{
		// O documento do Cursor traz um retorno em grok.com, e o Grok conecta por ele: não dá para
		// liberar um sem o outro. É dedução: a documentação do Grok não diz com que documento ele pede.
		id: "cursor",
		label: "Cursor ou Grok",
		aliases: ["grok"],
		clients: ["https://cursor.com/oauth/mcp-client.json"],
		returns: [
			"https://www.cursor.com/agents/mcp/oauth/callback",
			"https://www.cursor.com/bot/mcp/oauth/callback",
			"https://grok.com/connectors-oauth-exchange-code/",
			...bothLocal(8787),
		],
	},
	{
		// Fonte: https://developers.openai.com/plugins/build/auth
		id: "chatgpt",
		label: "ChatGPT",
		clients: ["https://chatgpt.com/oauth/client.json"],
		returns: ["https://chatgpt.com/connector_platform_oauth_redirect"],
	},
	{
		// Fonte: codex-rs/rmcp-client/src/oauth_client_registration.rs, em https://github.com/openai/codex
		id: "codex",
		label: "Codex",
		clients: ["https://chatgpt.com/oauth/codex/client.json"],
		returns: [LOCAL],
	},
	{
		// Fonte: https://antigravity.google/docs/build-mcp-servers/
		id: "antigravity",
		label: "Google Antigravity",
		clients: ["https://antigravity.google/oauth/client-metadata.json"],
		returns: ["https://antigravity.google/oauth-callback"],
	},
	{
		// O segundo endereço é o das versões anteriores.
		// Fonte: tools/mcp/auth/flows.py, em https://github.com/NousResearch/hermes-agent
		id: "hermes",
		label: "Hermes Agent",
		aliases: ["hermesagent"],
		clients: [
			"https://hermesagent.com/oauth/client-metadata.json",
			"https://nousresearch.github.io/hermes-agent/docs/oauth/client-metadata.json",
		],
		returns: bothLocal(27890, 27891, 27892, 27893, 27894),
	},
];

/**
 * O Claude usa um endereço de retorno fixo, e ele basta: a documentação não diz
 * onde fica o documento do Claude da web. O Claude Code é um programa local, e aí o
 * retorno não diz nada: quem o identifica é o documento, publicado em claude.ai.
 * Fonte: https://claude.com/docs/connectors/building/authentication
 */
const CLAUDE = { id: "claude", label: "Claude" };
const CLAUDE_RETURNS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];

function byClaude(client: string): boolean {
	if (!URL.canParse(client)) return false;
	const url = new URL(client);
	return url.protocol === "https:" && !url.port && ["claude.ai", "claude.com"].includes(url.hostname);
}

/** Lê ALLOWED_APPS. Nome que o conector não conhece não libera nada, e aparece em `unknown`. */
export function allowedApps(setting = ""): { apps: App[]; unknown: string[] } {
	const apps = new Set<App>();
	const unknown: string[] = [];
	for (const written of setting.split(/[,;\n]/).map((name) => name.trim()).filter(Boolean)) {
		const name = written.toLowerCase().replace(/[\s_-]/g, "");
		const app = APPS.find((a) => a.id === name || a.aliases?.includes(name));
		if (app) apps.add(app);
		else if (name !== CLAUDE.id) unknown.push(written);
	}
	return { apps: [...apps], unknown };
}

/** O aplicativo deste pedido, se for um par conhecido. Não diz se ele está liberado. */
export function whichApp(client: string | null, back: string | null): Pick<App, "id" | "label"> | undefined {
	if (!client || !back) return undefined;
	if (CLAUDE_RETURNS.includes(back) || (LOCAL.test(back) && byClaude(client))) return CLAUDE;
	return APPS.find((app) => app.clients.includes(client) && app.returns.some((to) => (typeof to === "string" ? to === back : to.test(back))));
}

/**
 * Conferido no login, a cada renovação e a cada chamada: tirar o aplicativo da lista
 * corta o acesso. Conexão de antes da 1.4.0 não guardou o aplicativo e continua valendo.
 */
export const appMayEnter = (setting: string | undefined, id: string | undefined): boolean =>
	id === undefined || id === CLAUDE.id || allowedApps(setting).apps.some((app) => app.id === id);

/**
 * Documento de aplicativo que vale guardar no KV, para o login funcionar se o
 * site dele cair. Os de estranhos são lidos e esquecidos: guardar gastaria a cota.
 */
export const worthKeeping = (setting: string | undefined, client: string): boolean =>
	byClaude(client) || allowedApps(setting).apps.some((app) => app.clients.includes(client));
