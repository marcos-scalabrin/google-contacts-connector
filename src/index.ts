/**
 * Conector dos Contatos do Google para o Claude (servidor MCP remoto).
 *
 *   Claude --OAuth--> este Worker --OAuth--> Google People API
 *
 * O Worker é servidor de login para o Claude e cliente de login do Google. Os
 * tokens do Google ficam cifrados dentro da autorização do Claude.
 */
import OAuthProvider, { OAuthError } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Backups } from "./backup.ts";
import { knownClient } from "./callers.ts";
import { Confirmer } from "./confirm.ts";
import { GoogleError, messageOf } from "./errors.ts";
import { type Session, mayEnter, renew } from "./google-login.ts";
import { type AuthEnv, loginPages } from "./login-page.ts";
import { PeopleApi } from "./people-api.ts";
import { secretProblem } from "./secrets.ts";
import { createServer } from "./server.ts";

export { LoginGate } from "./login-gate.ts";

const DAY = 86_400;
const app = (env: Env) => ({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET });

/** O token do Claude vence um pouco antes do token do Google que ele carrega. */
const lifetime = (session: Session) => Math.max(60, Math.floor((session.expiresAt - Date.now()) / 1000) - 120);

async function mcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
	const session = (ctx as ExecutionContext & { props: Session }).props;
	if (!mayEnter(env.ALLOWED_EMAILS, session.email)) return new Response("Esta conta saiu de ALLOWED_EMAILS.", { status: 403 });
	const handler = createMcpHandler(() =>
		createServer({
			api: new PeopleApi(session, app(env)),
			email: session.email,
			scopes: session.scopes,
			backups: new Backups(env.OAUTH_KV, env.CONNECTOR_SECRET, session.account),
			confirmer: new Confirmer(env.CONNECTOR_SECRET, session.account),
		}),
	);
	return handler.fetch(request);
}

const provider = (origin: string, env: Env) =>
	new OAuthProvider<Env>({
		apiRoute: "/mcp",
		apiHandler: { fetch: mcp as ExportedHandlerFetchHandler<Env> },
		defaultHandler: { fetch: (request, env) => loginPages(request, env as AuthEnv) },
		authorizeEndpoint: "/authorize",
		tokenEndpoint: "/token",
		// Sem registro aberto: o Claude se identifica pelo documento que publica em claude.ai.
		clientIdMetadataDocumentEnabled: true,
		resourceMetadata: { resource: `${origin}/mcp`, resource_name: "Contatos do Google" },
		// Quem usa continua conectado; parado por 60 dias, sai.
		refreshTokenTTL: 60 * DAY,
		refreshTokenIdleTTL: 60 * DAY,

		async tokenExchangeCallback({ grantType, props }) {
			const session = props as Session;
			if (!mayEnter(env.ALLOWED_EMAILS, session.email)) {
				throw new OAuthError("invalid_grant", { description: "Esta conta não está mais autorizada." });
			}
			if (grantType !== "refresh_token") return { accessTokenTTL: lifetime(session) };
			try {
				const tokens = await renew(app(env), session.refreshToken);
				const newProps: Session = {
					...session,
					accessToken: tokens.access_token,
					refreshToken: tokens.refresh_token ?? session.refreshToken,
					expiresAt: Date.now() + tokens.expires_in * 1000,
				};
				return { newProps, accessTokenTTL: lifetime(newProps) };
			} catch (err) {
				// O Google revogou ou deixou vencer: o Claude precisa pedir login de novo.
				if (err instanceof GoogleError && err.code === "invalid_grant") {
					throw new OAuthError("invalid_grant", { description: "O acesso ao Google venceu. Conecte de novo." });
				}
				console.error("google refresh failed:", messageOf(err));
				throw new OAuthError("temporarily_unavailable", { description: "O Google não respondeu.", statusCode: 503 });
			}
		},
	});

/** Enquanto faltar segredo, o conector não atende ninguém e diz o que falta. */
function setupProblem(env: Env): string | undefined {
	const names = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "CONNECTOR_SECRET", "ALLOWED_EMAILS"] as const;
	const missing = names.filter((name) => !env[name]?.trim());
	return missing.length ? `Falta definir: ${missing.join(", ")}` : secretProblem(env.CONNECTOR_SECRET);
}

/** Pedido de token em nome de um aplicativo que não é o Claude. Barrado antes de o Worker buscar o endereço dele. */
async function fromStranger(request: Request): Promise<boolean> {
	if (request.method !== "POST" || new URL(request.url).pathname !== "/token") return false;
	const basic = /^Basic (.+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
	try {
		const inHeader = basic ? decodeURIComponent(atob(basic).split(":")[0]!) : null;
		const inBody = new URLSearchParams(await request.clone().text()).getAll("client_id");
		return ![inHeader, ...inBody].every(knownClient);
	} catch {
		return true;
	}
}

export default {
	async fetch(request, env, ctx) {
		const problem = setupProblem(env);
		if (problem) return new Response(`Conector publicado. ${problem}. Veja o passo 3 do GUIA.md.\n`, { status: 503 });
		if (await fromStranger(request)) return Response.json({ error: "invalid_client" }, { status: 401 });
		// O endereço do conector é o do próprio pedido: não há URL para configurar.
		return provider(new URL(request.url).origin, env).fetch(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
