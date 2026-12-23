/** Login no Google: endereço de autorização, troca de código e renovação. */
import { GoogleError } from "./errors.ts";

const AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN = "https://oauth2.googleapis.com/token";
const USERINFO = "https://openidconnect.googleapis.com/v1/userinfo";

export const CONTACTS = "https://www.googleapis.com/auth/contacts";
export const OTHER_CONTACTS = "https://www.googleapis.com/auth/contacts.other.readonly";
const SCOPES = ["openid", "email", CONTACTS, OTHER_CONTACTS];

export type GoogleApp = { clientId: string; clientSecret: string };
export type GoogleTokens = { access_token: string; expires_in: number; refresh_token?: string; scope?: string };

/** O que fica cifrado dentro da autorização do Claude. */
export type Session = {
	/** id fixo da conta Google */
	account: string;
	email: string;
	accessToken: string;
	refreshToken: string;
	expiresAt: number;
	scopes: string[];
	/** versão do conector no dia do login. A renovação não mexe nela. Falta em conexões de antes da 1.3.0 */
	connectedWith?: string;
	/** aplicativo que recebeu o acesso, como em callers.ts. Falta em conexões de antes da 1.4.0 */
	app?: string;
};

/** Conferido no login, a cada renovação e a cada chamada: tirar alguém da lista corta o acesso na hora. */
export const mayEnter = (allowed: string, email: string) =>
	allowed.toLowerCase().split(/[\s,;]+/).filter(Boolean).includes(email.toLowerCase());

export function authorizeUrl(options: { clientId: string; redirectUri: string; state: string; challenge: string }): string {
	return `${AUTHORIZE}?${new URLSearchParams({
		client_id: options.clientId,
		redirect_uri: options.redirectUri,
		response_type: "code",
		scope: SCOPES.join(" "),
		state: options.state,
		code_challenge: options.challenge,
		code_challenge_method: "S256",
		// offline + consent: sem isso o Google não devolve o refresh token.
		access_type: "offline",
		prompt: "consent select_account",
	})}`;
}

async function postToken(app: GoogleApp, body: Record<string, string>): Promise<GoogleTokens> {
	const response = await fetch(TOKEN, {
		method: "POST",
		body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...body }),
	});
	if (!response.ok) throw await GoogleError.from(response);
	return response.json();
}

export const exchangeCode = (app: GoogleApp, code: string, verifier: string, redirectUri: string) =>
	postToken(app, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri });

export const renew = (app: GoogleApp, refreshToken: string) =>
	postToken(app, { grant_type: "refresh_token", refresh_token: refreshToken });

export async function whoIs(accessToken: string): Promise<{ sub: string; email?: string; email_verified?: boolean }> {
	const response = await fetch(USERINFO, { headers: { Authorization: `Bearer ${accessToken}` } });
	if (!response.ok) throw await GoogleError.from(response);
	return response.json();
}
