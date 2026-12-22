/**
 * Quem pode pedir acesso: só o Claude.
 *
 * O Claude se identifica por um documento publicado em claude.ai e recebe a
 * resposta num endereço fixo; o Claude Code recebe num programa local, em
 * qualquer porta. Fonte: https://claude.com/docs/connectors/building/authentication
 *
 * Para usar o conector com outro aplicativo, acrescente aqui o endereço dele.
 */
const CLIENT_HOSTS = ["claude.ai", "claude.com"];
const RETURNS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];
const LOCAL = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/callback$/;

/** Para onde o acesso pode ir. Compara o texto inteiro: nada de "começa com". */
export const knownReturn = (address: string | null): boolean => !!address && (RETURNS.includes(address) || LOCAL.test(address));

/**
 * Aplicativo que se identifica por endereço faz o Worker buscar esse endereço e
 * guardar o que veio. Só os do Claude passam. Um código comum é de quem se
 * registrou numa versão antiga do conector, e continua valendo.
 */
export function knownClient(id: string | null): boolean {
	if (!id?.includes(":")) return true;
	try {
		const url = new URL(id);
		return url.protocol === "https:" && !url.port && CLIENT_HOSTS.includes(url.hostname);
	} catch {
		return false;
	}
}
