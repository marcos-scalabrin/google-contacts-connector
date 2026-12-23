/** Qual versão do conector está no ar, e se a conexão é de uma mais antiga. */
import { z } from "zod";
import { newsSince } from "../releases.ts";
import { VERSION } from "../version.ts";
import { READS, type Register } from "./shared.ts";

export const registerVersion: Register = (server, { connectedWith }) => {
	server.registerTool(
		"get_version",
		{
			title: "Versão do conector",
			description:
				"Diz qual versão deste conector está rodando, em qual versão a pessoa conectou e o que mudou nas ferramentas entre as duas. " +
				"Não lê nem muda contatos.",
			inputSchema: z.strictObject({}),
			annotations: READS,
		},
		// Só versões: nada da conta nem de onde o conector está publicado.
		() => {
			const news = newsSince(connectedWith);
			const answer = { running: VERSION, connected_with: connectedWith ?? "antes da 1.3.0", up_to_date: !news, ...news };
			return { content: [{ type: "text" as const, text: JSON.stringify(answer, null, 1) }] };
		},
	);
};
