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
import { Confirmer } from "./confirm.ts";
import { GoogleError, messageOf } from "./errors.ts";
import { type Session, mayEnter, renew } from "./google-login.ts";
import { type AuthEnv, loginPages } from "./login-page.ts";
import { PeopleApi } from "./people-api.ts";
import { createServer } from "./server.ts";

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
		clientRegistrationEndpoint: "/register",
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
function missingSecrets(env: Env): string[] {
	const names = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "CONNECTOR_SECRET", "ALLOWED_EMAILS"] as const;
	return names.filter((name) => !env[name]?.trim());
}

export default {
	fetch(request, env, ctx) {
		const missing = missingSecrets(env);
		if (missing.length) {
			return new Response(`Conector publicado. Falta definir: ${missing.join(", ")}. Veja o passo 3 do GUIA.md.\n`, { status: 503 });
		}
		// O endereço do conector é o do próprio pedido: não há URL para configurar.
		return provider(new URL(request.url).origin, env).fetch(request, env, ctx);
	},
} satisfies ExportedHandler<Env>;
