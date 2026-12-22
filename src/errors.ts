/** Problema que a pessoa ou o Claude resolve. A mensagem já vai pronta para mostrar. */
export class UserError extends Error {
	override name = "UserError";
}

/** Resposta de erro do Google. */
export class GoogleError extends Error {
	override name = "GoogleError";
	readonly status: number;
	/** código do Google, ex.: FAILED_PRECONDITION */
	readonly code: string | undefined;

	constructor(status: number, message: string, code?: string) {
		super(message);
		this.status = status;
		this.code = code;
	}

	/** 4xx: o Google recusou, então com certeza nada mudou. Em 5xx ou queda de rede não dá para saber. */
	get refused(): boolean {
		return this.status >= 400 && this.status < 500;
	}

	static async from(response: Response): Promise<GoogleError> {
		const text = await response.text();
		try {
			const { error, error_description } = JSON.parse(text);
			// A People API manda um objeto; o servidor de login manda um texto.
			return typeof error === "string"
				? new GoogleError(response.status, error_description ?? error, error)
				: new GoogleError(response.status, error.message, error.status);
		} catch {
			return new GoogleError(response.status, text.slice(0, 500));
		}
	}
}

export const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Traduz qualquer erro para um texto que diz o que fazer. */
export function explain(err: unknown): string {
	if (err instanceof UserError) return err.message;
	const check = "Se era uma gravação, confira o contato antes de repetir.";
	if (!(err instanceof GoogleError)) return `Erro inesperado: ${messageOf(err)}. ${check}`;
	switch (err.status) {
		case 400:
			return err.code === "FAILED_PRECONDITION"
				? "O contato mudou no Google enquanto eu gravava, então não alterei nada. Leia de novo e repita."
				: `O Google recusou os dados: ${err.message}`;
		case 401:
			return "O acesso ao Google venceu ou foi revogado. Desconecte e conecte o conector de novo.";
		case 403:
			return `O Google negou acesso: ${err.message}. Veja se a People API está ativada no projeto.`;
		case 404:
			return "O Google não achou esse item. Ele pode ter sido apagado ou trocado de endereço: busque de novo.";
		case 409:
			return `O Google recusou por conflito: ${err.message}. Já existe um marcador com esse nome?`;
		case 429:
			return "O limite de chamadas do Google foi atingido. Espere um minuto e repita.";
		default:
			return `O Google respondeu ${err.status}: ${err.message}. ${check}`;
	}
}
