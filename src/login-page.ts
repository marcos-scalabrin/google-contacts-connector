/**
 * Entrada no conector: o aplicativo (o Claude, ou outro liberado) pede acesso, a pessoa
 * aprova nesta página, faz login no Google e volta para ele. A biblioteca da Cloudflare cuida do
 * que é delicado: formulário preso ao navegador, state de uso único, tokens cifrados.
 */
import {
	AuthorizationError,
	type ConsentDescription,
	type OAuthHelpers,
	authorizationErrorRedirect,
} from "@cloudflare/workers-oauth-provider";
import { APPS, allowedApps, appMayEnter, whichApp } from "./callers.ts";
import { messageOf } from "./errors.ts";
import { CONTACTS, type Session, authorizeUrl, exchangeCode, mayEnter, whoIs } from "./google-login.ts";
import { VERSION } from "./version.ts";

export type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

export async function loginPages(request: Request, env: AuthEnv): Promise<Response> {
	const { pathname } = new URL(request.url);
	try {
		if (pathname === "/authorize" && request.method === "GET") return await askConsent(request, env);
		if (pathname === "/authorize" && request.method === "POST") return await answerConsent(request, env);
		if (pathname === "/callback" && request.method === "GET") return await backFromGoogle(request, env);
		if (pathname === "/") {
			return html("Contatos do Google", `<p>Conector no ar. No Claude, adicione este endereço com <code>/mcp</code> no fim.</p>${appsProblem(env.ALLOWED_APPS)}`);
		}
		return html("Página não encontrada", "", 404);
	} catch (err) {
		if (err instanceof AuthorizationError) {
			if (err.redirectTo) return redirect(err.redirectTo); // só chega aqui com retorno conhecido
			return html("Este pedido de acesso não vale mais", "<p>Volte ao aplicativo e conecte de novo.</p>", 400);
		}
		console.error("login failed:", messageOf(err));
		return html("Não deu para conectar", "<p>Volte ao aplicativo e tente de novo. O motivo está nos logs do Worker.</p>", 500);
	}
}

async function askConsent(request: Request, { OAUTH_PROVIDER: oauth, LOGIN_GATE: gate, ALLOWED_APPS }: AuthEnv) {
	// Os dois vêm antes de tudo, sem gravar nem buscar nada.
	const query = new URL(request.url).searchParams;
	const app = whichApp(query.get("client_id"), query.get("redirect_uri"));
	if (!app || !appMayEnter(ALLOWED_APPS, app.id)) return html("Este aplicativo não pode usar o conector", refusal(app, ALLOWED_APPS), 400);
	if (!gate) return html("Conector atualizado pela metade", "<p>Quem publicou o conector precisa usar o <code>wrangler.jsonc</code> novo. Veja Atualizar no GUIA.md.</p>", 503);
	if (!(await gate.getByName("logins").enter())) {
		return html("Muitas tentativas de conexão hoje", "<p>Tente de novo amanhã. Quem já está conectado continua funcionando.</p>", 429);
	}
	const wanted = await oauth.parseAuthRequest(request);
	// O pedido que vale é o que a biblioteca leu. Se não for o mesmo que passou acima, não segue.
	if (whichApp(wanted.clientId, wanted.redirectUri)?.id !== app.id) return html("Este pedido de acesso não vale", "", 400);
	const details = await oauth.describeConsent(wanted);
	const { handle, headers } = await oauth.beginConsent(wanted);
	return html("Conectar aos seus Contatos do Google?", consentForm(details, handle, app), 200, headers);
}

async function answerConsent(request: Request, env: AuthEnv) {
	const form = await request.formData();
	const handle = String(form.get("handle"));
	if (form.get("decision") !== "allow") {
		const { redirectTo, headers } = await env.OAUTH_PROVIDER.denyConsent(request, handle);
		return redirect(redirectTo, headers);
	}
	const approved = await env.OAUTH_PROVIDER.approveConsent(request, handle);
	const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
	const { state, headers } = await env.OAUTH_PROVIDER.beginUpstream(approved.request, {
		data: { verifier },
		headers: approved.headers,
	});
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	const redirectUri = new URL("/callback", request.url).href;
	const challenge = base64url(new Uint8Array(digest));
	return redirect(authorizeUrl({ clientId: env.GOOGLE_CLIENT_ID, redirectUri, state, challenge }), headers);
}

async function backFromGoogle(request: Request, env: AuthEnv) {
	const url = new URL(request.url);
	const oauth = env.OAUTH_PROVIDER;
	const { request: wanted, data, headers } = await oauth.finishUpstream<{ verifier: string }>(request);
	const code = url.searchParams.get("code");
	if (!code) return redirect(authorizationErrorRedirect(wanted, "access_denied"), headers);

	// Conferido de novo: a lista pode ter mudado com a pessoa na tela do Google.
	const app = whichApp(wanted.clientId, wanted.redirectUri);
	if (!app || !appMayEnter(env.ALLOWED_APPS, app.id)) {
		return html("Este aplicativo não pode usar o conector", refusal(app, env.ALLOWED_APPS), 403, headers);
	}

	const google = { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET };
	const tokens = await exchangeCode(google, code, data.verifier, new URL("/callback", url).href);
	const scopes = (tokens.scope ?? "").split(" ");
	if (!scopes.includes(CONTACTS) || !tokens.refresh_token) {
		return html(
			"Faltou a permissão de contatos",
			"<p>Volte ao aplicativo e conecte de novo. Na tela do Google, deixe marcada a caixa de ver, editar e excluir contatos.</p>",
			403,
			headers,
		);
	}

	const user = await whoIs(tokens.access_token);
	const email = user.email?.toLowerCase() ?? "";
	if (!user.email_verified || !mayEnter(env.ALLOWED_EMAILS, email)) {
		return html(
			"Esta conta não pode usar o conector",
			`<p>${escape(email)} não está em ALLOWED_EMAILS. Quem publicou o conector precisa incluir a conta.</p>`,
			403,
			headers,
		);
	}

	const session: Session = {
		account: user.sub,
		email,
		accessToken: tokens.access_token,
		refreshToken: tokens.refresh_token,
		expiresAt: Date.now() + tokens.expires_in * 1000,
		scopes,
		connectedWith: VERSION,
		app: app.id,
	};
	const { redirectTo } = await oauth.completeAuthorization({
		request: wanted,
		userId: user.sub,
		metadata: {},
		scope: wanted.scope,
		props: session,
	});
	return redirect(redirectTo, headers);
}

const base64url = (bytes: Uint8Array) =>
	btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");

function redirect(location: string, headers = new Headers()) {
	headers.set("Location", location);
	return new Response(null, { status: 302, headers });
}

/** Tudo que vem de fora passa por aqui antes de virar página. */
const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Nome errado em ALLOWED_APPS não libera nada. Quem publicou precisa ver isso. */
function appsProblem(setting: string | undefined) {
	const { unknown } = allowedApps(setting);
	if (!unknown.length) return "";
	return `<p><strong>ALLOWED_APPS tem nome que o conector não conhece: ${escape(unknown.join(", "))}.</strong> Os nomes são: ${APPS.map((app) => app.id).join(", ")}.</p>`;
}

function refusal(app: { id: string; label: string } | undefined, setting: string | undefined) {
	const how = app
		? `<p>O pedido veio com a identificação de <strong>${escape(app.label)}</strong>, que não está liberado. Se foi você que começou esta conexão, quem publicou o conector pode liberar com o nome <code>${escape(app.id)}</code> em <code>ALLOWED_APPS</code>.</p>`
		: "<p>O conector não conhece este aplicativo, ou o endereço para onde ele quer mandar o acesso.</p>";
	return `<p>Se você chegou aqui por um link que recebeu, feche a página.</p>${how}${appsProblem(setting)}<p>Veja Outros aplicativos no GUIA.md.</p>`;
}

function consentForm(app: ConsentDescription, handle: string, known: { id: string; label: string }) {
	const origin = app.clientDomain
		? `Publicado por <strong>${escape(app.clientDomain)}</strong>.`
		: "O nome foi informado pelo próprio aplicativo e não é verificado.";
	const local = app.redirectIsLoopback
		? "<p><strong>O acesso vai para um programa neste computador.</strong></p>"
		: "";
	return `<p><strong>${escape(app.clientName)}</strong> quer usar este conector. ${origin}</p>
<p>O acesso será enviado para <strong>${escape(app.redirectHost)}</strong>.</p>${local}
<p><strong>Só continue se foi você que começou esta conexão agora, no ${escape(known.label)}.</strong> Se recebeu este link de alguém, cancele.</p>
<p>Ele vai poder ver, criar, editar, juntar e apagar contatos e marcadores.${known.id === "claude" ? "" : " Se ele vai te perguntar antes de cada mudança, depende dele."} No próximo passo, o Google pede o seu login.</p>
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<button name="decision" value="allow">Continuar para o Google</button>
<button name="decision" value="deny" class="quiet">Cancelar</button>
</form>`;
}

const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:12vh auto;padding:0 1.25rem;color:#1f1f1f;background:#fff}
h1{font-size:1.5rem;line-height:1.25}
button{font:inherit;padding:.6rem 1.1rem;margin:.5rem .5rem 0 0;border:1px solid #1a5fb4;border-radius:.5rem;background:#1a5fb4;color:#fff;cursor:pointer}
button.quiet{background:transparent;color:inherit;border-color:#888}
@media(prefers-color-scheme:dark){body{color:#eee;background:#161616}}`;

function html(title: string, body: string, status = 200, headers = new Headers()) {
	headers.set("Content-Type", "text/html; charset=utf-8");
	headers.set("X-Content-Type-Options", "nosniff");
	headers.set("Referrer-Policy", "no-referrer");
	// Junta com o que a biblioteca já pôs, que proíbe abrir a página dentro de outra.
	headers.append("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'");
	return new Response(
		`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><style>${STYLE}</style><h1>${title}</h1>${body}</html>`,
		{ status, headers },
	);
}
