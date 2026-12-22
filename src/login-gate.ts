/**
 * Teto diário de tentativas de login.
 *
 * Abrir a página de acesso grava no KV antes de saber quem é a pessoa, e o plano
 * grátis dá mil gravações por dia, as mesmas que as cópias de segurança usam.
 * Com o teto, um estranho que abre a página sem parar impede só conexões novas,
 * até o dia seguinte. Quem já está conectado continua lendo e gravando.
 *
 * A conta fica num Durable Object porque ele, ao contrário do KV, soma certo com
 * pedidos ao mesmo tempo e tem cota própria.
 */
import { DurableObject } from "cloudflare:workers";

/** Cada tentativa gasta até duas gravações no KV antes do login no Google. */
export const LOGINS_PER_DAY = 100;

export class LoginGate extends DurableObject {
	async enter(): Promise<boolean> {
		const day = new Date().toISOString().slice(0, 10); // a cota da Cloudflare também vira à meia-noite UTC
		const last = await this.ctx.storage.get<{ day: string; count: number }>("logins");
		const count = last?.day === day ? last.count : 0;
		if (count >= LOGINS_PER_DAY) return false;
		await this.ctx.storage.put("logins", { day, count: count + 1 });
		return true;
	}
}
