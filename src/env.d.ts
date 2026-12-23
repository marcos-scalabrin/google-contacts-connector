/** Segredos definidos com `wrangler secret`. O KV vem de worker-configuration.d.ts. */
interface Env {
	GOOGLE_CLIENT_ID: string;
	GOOGLE_CLIENT_SECRET: string;
	/** 32 caracteres ou mais. Assina as confirmações e cifra as cópias de segurança. */
	CONNECTOR_SECRET: string;
	/** contas Google que podem entrar, separadas por vírgula */
	ALLOWED_EMAILS: string;
	/** aplicativos liberados além do Claude, separados por vírgula. Opcional */
	ALLOWED_APPS?: string;
	/** sites de onde o conector pode baixar foto, separados por vírgula. Opcional: sem ela, foto só em arquivo */
	PHOTO_SITES?: string;
}
