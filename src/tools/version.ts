/** Qual versão do conector está no ar. */
import { z } from "zod";
import { VERSION } from "../version.ts";
import { READS, type Register } from "./shared.ts";

export const registerVersion: Register = (server) => {
	server.registerTool(
		"get_version",
		{
			title: "Versão do conector",
			description: "Diz qual versão deste conector está rodando no servidor. Não lê nem muda contatos.",
			inputSchema: z.strictObject({}),
			annotations: READS,
		},
		// Só a versão: nada da conta nem de onde o conector está publicado.
		() => ({ content: [{ type: "text" as const, text: JSON.stringify({ version: VERSION }) }] }),
	);
};
