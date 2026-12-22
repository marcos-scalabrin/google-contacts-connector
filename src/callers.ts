/**
 * Quem pode receber acesso: só o Claude.
 *
 * O nome que aparece na página é o que o aplicativo quiser. O que não dá para
 * fingir é o endereço que recebe o acesso, então é ele que decide. O Claude usa
 * um endereço fixo; o Claude Code, um programa local, em qualquer porta.
 * Fonte: https://claude.com/docs/connectors/building/authentication
 *
 * Para usar o conector com outro aplicativo, acrescente aqui o endereço dele.
 */
const HOSTS = ["claude.ai", "claude.com"];
const RETURNS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/callback$/;

/** Para onde o acesso pode ir. Compara o texto inteiro: nada de "começa com". */
export const knownReturn = (address: string | null): boolean => !!address && (RETURNS.includes(address) || LOCAL.test(address));

/**
 * Documento de aplicativo que vale guardar no KV, para o login funcionar se o
 * site dele cair. Os de estranhos são lidos e esquecidos: guardar gastaria a cota.
 */
export function worthKeeping(id: string): boolean {
	const url = new URL(id);
	return url.protocol === "https:" && !url.port && HOSTS.includes(url.hostname);
}
