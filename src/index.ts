/**
 * Conector dos Contatos do Google para o Claude (servidor MCP remoto).
 *
 *   Claude --OAuth--> este Worker --OAuth--> Google People API
 *
 * O Worker é servidor de login para o Claude e cliente de login do Google. Os
 * tokens do Google ficam cifrados dentro da autorização do Claude. O mesmo vale
 * para outro aplicativo que quem publicou tenha liberado: veja callers.ts.
 */
import OAuthProvider, { OAuthError } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { Backups } from "./backup.ts";
import { appMayEnter, worthKeeping } from "./callers.ts";
import { Confirmer } from "./confirm.ts";
import { GoogleError, messageOf } from "./errors.ts";
import { type Session, mayEnter, renew } from "./google-login.ts";
import { type AuthEnv, loginPages } from "./login-page.ts";
import { PeopleApi } from "./people-api.ts";
import { photoSites } from "./photo.ts";
import { Rules } from "./rules.ts";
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
	if (!appMayEnter(env.ALLOWED_APPS, session.app)) return new Response("Este aplicativo saiu de ALLOWED_APPS.", { status: 403 });
	const handler = createMcpHandler(() =>
		createServer({
			api: new PeopleApi(session, app(env)),
			account: session.account,
			email: session.email,
			connectedWith: session.connectedWith,
			scopes: session.scopes,
			backups: new Backups(env.OAUTH_KV, env.CONNECTOR_SECRET, session.account),
			confirmer: new Confirmer(env.CONNECTOR_SECRET, session.account),
			rules: new Rules(env.OAUTH_KV, env.CONNECTOR_SECRET, session.account),
			photoSites: photoSites(env.PHOTO_SITES),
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
		// Sem registro aberto: o Claude se identifica por um documento que ele publica.
		clientIdMetadataDocumentEnabled: true,
		clientIdMetadataDocumentFallback: { eligible: (client) => worthKeeping(env.ALLOWED_APPS, client) },
		resourceMetadata: { resource: `${origin}/mcp`, resource_name: "Contatos do Google" },
		// Quem usa continua conectado; parado por 60 dias, sai.
		refreshTokenTTL: 60 * DAY,
		refreshTokenIdleTTL: 60 * DAY,

		async tokenExchangeCallback({ grantType, props }) {
			const session = props as Session;
			if (!mayEnter(env.ALLOWED_EMAILS, session.email)) {
				throw new OAuthError("invalid_grant", { description: "Esta conta não está mais autorizada." });
			}
			if (!appMayEnter(env.ALLOWED_APPS, session.app)) {
				throw new OAuthError("invalid_grant", { description: "Este aplicativo não está mais autorizado." });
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

/**
 * Todo aplicativo daqui se apresenta sem assinatura. A biblioteca aceita também os que
 * assinam o pedido, e anota cada assinatura no KV antes de conferir o resto: um
 * estranho, sem login, gastaria assim as gravações do dia.
 */
async function signsItself(request: Request): Promise<boolean> {
	if (request.method !== "POST" || !/^application\/x-www-form-urlencoded/i.test(request.headers.get("Content-Type")?.trim() ?? "")) return false;
	// A mesma leitura que a biblioteca faz. O que não dá para ler, ela recusa.
	const form = await request.clone().formData().catch(() => undefined);
	return !!form && (form.has("client_assertion") || form.has("client_assertion_type"));
}

/**
 * A biblioteca anuncia que aceita pedido assinado, e o ChatGPT, podendo, assina. Como
 * signsItself recusa, o anúncio tem que dizer a verdade: só sem assinatura, com PKCE.
 */
async function announceUnsigned(response: Response): Promise<Response> {
	if (!response.ok) return response;
	const { token_endpoint_auth_signing_alg_values_supported: _, ...metadata } = (await response.json()) as Record<string, unknown>;
	const headers = new Headers(response.headers);
	headers.delete("Content-Length");
	return Response.json({ ...metadata, token_endpoint_auth_methods_supported: ["none"] }, { headers });
}

export default {
	async fetch(request, env, ctx) {
		const problem = setupProblem(env);
		if (problem) return new Response(`Conector publicado. ${problem}. Veja o passo 3 do GUIA.md.\n`, { status: 503 });
		if (await signsItself(request)) return Response.json({ error: "invalid_client" }, { status: 401, headers: { "Cache-Control": "no-store" } });
		// O endereço do conector é o do próprio pedido: não há URL para configurar.
		const { origin, pathname } = new URL(request.url);
		const response = await provider(origin, env).fetch(request, env, ctx);
		return pathname === "/.well-known/oauth-authorization-server" && request.method === "GET" ? announceUnsigned(response) : response;
	},
} satisfies ExportedHandler<Env>;
