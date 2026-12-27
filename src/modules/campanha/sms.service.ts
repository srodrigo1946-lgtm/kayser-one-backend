import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Cron } from "@nestjs/schedule";
import { InjectRepository } from "@nestjs/typeorm";
import { createHmac, randomUUID } from "crypto";
import { Repository } from "typeorm";
import { telefoneBloqueado } from "../leads/bloqueio";
import { Lead } from "../leads/lead.entity";
import { telefoneWhatsapp, tokenConfere, variacoesTelefone } from "../meta-forms/meta-forms.service";
import { pedeParar } from "../whatsapp/whatsapp.service";
import { API, celularValido } from "./campanha.service";

// Até 160 letras e sem acento: cabe em 1 SMS só.
export const TEXTO_SMS =
  "Ano novo, ape novo! Prontos e lancamentos na Barra Olimpica: kayserone.com.br/ape WhatsApp 21 99769-3841 Rodrigo Kayser Imoveis. Nao quer receber? Responda SAIR";
const GATEWAY = "https://api.sms-gate.app/3rdparty/v1";
export const MAX_DIA = 50;

/** Erros do aplicativo (docs.sms-gate.app/faq/errors) em português, com o que fazer no celular. */
export function motivoFalha(m: any): string {
  const erro: string = m?.recipients?.find((r: any) => r?.error)?.error ?? "";
  if (/SEND_SMS/i.test(erro)) return "o celular não deu permissão de SMS ao SMS Gateway (Configurações > Aplicativos > SMS Gateway > Permissões > SMS)";
  if (/NO_DEFAULT_SMS_APP/i.test(erro)) return "o celular está sem chip padrão para SMS (Configurações > Conexões > Gerenciador de SIM > Mensagens)";
  if (/LIMIT_EXCEEDED/i.test(erro)) return "o Android ou a operadora bloqueou por excesso de SMS";
  if (/No SIM/i.test(erro)) return "o aplicativo não achou o chip (confira a permissão de Telefone)";
  if (/GENERIC_FAILURE/i.test(erro)) return "a operadora ou o chip recusou (confira sinal e pacote)";
  return erro || "o aplicativo não informou o motivo";
}

/**
 * SMS Ano Novo automático (Rodrigo 27/12): sai pela linha dele, por um Android com o app
 * SMS Gateway (docs.sms-gate.app). Nasce DESLIGADO; só o Diretor liga. 1 SMS a cada 13 min.
 */
@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);
  private motivo: string | null = null;
  private ocupado = false;

  constructor(@InjectRepository(Lead) private readonly leadsRepo: Repository<Lead>, private readonly config: ConfigService) {}

  private get chave() {
    const u = this.config.get<string>("SMS_GATEWAY_USER");
    const p = this.config.get<string>("SMS_GATEWAY_PASS");
    return u && p ? `${u}:${p}` : "";
  }
  private get tokenWebhook() {
    return createHmac("sha256", this.chave).update("sms-recebido").digest("hex");
  }

  private async api(caminho: string, corpo?: unknown): Promise<any> {
    const r = await fetch(GATEWAY + caminho, {
      method: corpo ? "POST" : "GET",
      headers: { Authorization: `Basic ${Buffer.from(this.chave).toString("base64")}`, "Content-Type": "application/json" },
      body: corpo ? JSON.stringify(corpo) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    if (!r.ok) throw Object.assign(new Error(`o aplicativo de SMS respondeu ${r.status}`), { recusou: r.status < 500, status: r.status });
    return r.json().catch(() => ({}));
  }

  private mandar(phone: string, id: string) {
    // priority fica no padrão de propósito: acima de 100 o app ignora os limites do aparelho.
    return this.api("/messages", { id, textMessage: { text: TEXTO_SMS }, phoneNumbers: [`+${phone}`], ttl: 6 * 3600 });
  }

  async ligado(): Promise<boolean> {
    return (await this.leadsRepo.query(`SELECT 1 FROM campanha_sms WHERE chave = 'envio-ligado'`)).length > 0;
  }

  async ligar(on: boolean) {
    if (!on) {
      await this.leadsRepo.query(`DELETE FROM campanha_sms WHERE chave = 'envio-ligado'`);
      return { ligado: false };
    }
    if (!this.chave) throw new BadRequestException("O celular ainda não está conectado (faltam as chaves no Railway).");
    try {
      const url = `${API}/campanha/sms/recebido?t=${this.tokenWebhook}`;
      const atuais = await this.api("/webhooks");
      if (!(Array.isArray(atuais) && atuais.some((w: any) => w.url === url))) await this.api("/webhooks", { url, event: "sms:received" });
    } catch (e) {
      // Sem isto o SAIR não chegaria: não liga.
      throw new BadRequestException(`Não consegui falar com o celular: ${(e as Error).message}.`);
    }
    this.motivo = null;
    // Se nenhum SMS saiu até hoje, a falha foi do celular: os clientes voltam pra lista.
    await this.leadsRepo.query(
      `DELETE FROM campanha_sms_envios WHERE estado = 'Failed' AND NOT EXISTS (SELECT 1 FROM campanha_sms_envios WHERE estado IN ('Sent', 'Delivered', 'Saiu'))`
    );
    await this.leadsRepo.query(`INSERT INTO campanha_sms (chave, tipo) VALUES ('envio-ligado', 'config') ON CONFLICT (chave) DO NOTHING`);
    return { ligado: true };
  }

  private async parar(motivo: string) {
    this.motivo = motivo;
    this.logger.warn(`SMS: envio parado — ${motivo}`);
    await this.ligar(false);
  }

  /** Quem falta: etapa avançada primeiro, depois quem abriu o e-mail. O resto da base só com novo ok do Rodrigo. */
  private async publico(): Promise<string[]> {
    const linhas: { fone: string }[] = await this.leadsRepo.query(
      `SELECT fone FROM (
         SELECT COALESCE(NULLIF(whatsapp, ''), phone) AS fone, "createdAt",
                status::text IN ('documentacao', 'agendamento', 'visita_agendada', 'visita_realizada', 'simulacao', 'subida_pasta', 'aprovacao', 'reprovacao') AS quente,
                id::text IN (SELECT "leadId" FROM campanha_eventos) AS abriu
           FROM leads
          WHERE status::text NOT IN ('venda_perdida', 'venda_ganha') AND COALESCE("naoPerturbe", false) = false
            AND id::text NOT IN (SELECT chave FROM campanha_sms)) x
        WHERE quente OR abriu ORDER BY quente DESC, "createdAt" DESC`
    );
    const ja = new Set((await this.leadsRepo.query(`SELECT phone FROM campanha_sms_envios`)).map((e: any) => e.phone));
    return [...new Set(linhas.filter((l) => celularValido(l.fone)).map((l) => telefoneWhatsapp(l.fone)))].filter((f) => !ja.has(f));
  }

  // ponytail: ritmo fixo no cron (5 por hora, 9h às 19h52); virar configuração se ele quiser mudar com frequência.
  @Cron("*/13 9-19 * * *", { timeZone: "America/Sao_Paulo" })
  async proximo() {
    if (this.ocupado || !this.chave || !(await this.ligado())) return;
    this.ocupado = true;
    try {
      if (!(await this.atualizarEstados())) return;
      const [{ n }] = await this.leadsRepo.query(
        `SELECT count(*)::int AS n FROM campanha_sms_envios WHERE (em AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date`
      );
      if (n >= MAX_DIA) return;
      for (const phone of await this.publico()) {
        if (await telefoneBloqueado(this.leadsRepo.manager, phone)) continue;
        await this.enviar(phone);
        return;
      }
      await this.parar("todos da lista já receberam.");
    } catch (e) {
      // Recusado (chave errada etc.) para; queda de internet só espera a próxima vez.
      if ((e as any).recusou) await this.parar((e as Error).message);
      else this.logger.warn(`SMS: tento de novo em 13 min — ${(e as Error).message}`);
    } finally {
      this.ocupado = false;
    }
  }

  /** Grava ANTES de mandar: se cair no meio, o cliente não recebe 2x. */
  private async enviar(phone: string) {
    const id = randomUUID();
    const novo = await this.leadsRepo.query(
      `INSERT INTO campanha_sms_envios (phone, "msgId") VALUES ($1, $2) ON CONFLICT (phone) DO NOTHING RETURNING phone`,
      [phone, id]
    );
    if (!novo.length) return;
    try {
      await this.mandar(phone, id);
    } catch (e) {
      // Recusado na hora (senha errada etc.): não saiu, pode tentar depois. Queda de conexão: na dúvida, não repete.
      if ((e as any).recusou) await this.leadsRepo.query(`DELETE FROM campanha_sms_envios WHERE phone = $1`, [phone]);
      throw e;
    }
  }

  /** false = não mandar agora: o celular está desligado (mensagem na espera) ou a operadora está recusando. */
  private async atualizarEstados(): Promise<boolean> {
    const abertas = await this.leadsRepo.query(
      `SELECT phone, "msgId" FROM campanha_sms_envios WHERE estado IN ('Pending', 'Processed', 'Sent') AND em > now() - interval '2 days' ORDER BY em DESC LIMIT 10`
    );
    let esperando = false;
    for (const m of abertas) {
      // 404 = o aplicativo nunca recebeu esta mensagem (caiu a conexão na hora do envio).
      const estado = await this.api(`/messages/${m.msgId}`).then((x) => x?.state, (e) => {
        if (e.status === 404) return "Failed";
        throw e;
      });
      if (!estado) continue;
      if (estado === "Pending") esperando = true;
      await this.leadsRepo.query(`UPDATE campanha_sms_envios SET estado = $2 WHERE phone = $1`, [m.phone, estado]);
    }
    const ultimas = await this.leadsRepo.query(`SELECT estado FROM campanha_sms_envios ORDER BY em DESC LIMIT 3`);
    if (ultimas.length === 3 && ultimas.every((u: any) => u.estado === "Failed")) {
      await this.parar("3 SMS seguidos falharam. Confira o sinal, o pacote e se a operadora bloqueou a linha.");
      return false;
    }
    return !esperando;
  }

  async teste(telefone: string) {
    if (!this.chave) throw new BadRequestException("O celular ainda não está conectado (faltam as chaves no Railway).");
    if (!celularValido(telefone)) throw new BadRequestException("Digite um celular com DDD.");
    const id = randomUUID();
    try {
      await this.mandar(telefoneWhatsapp(telefone), id);
    } catch (e) {
      throw new BadRequestException(`Não consegui enviar: ${(e as Error).message}.`);
    }
    // Espera até ~16 s o celular dizer se saiu; o painel mostra o resultado de verdade.
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const m = await this.api(`/messages/${id}`).catch(() => null);
      if (m?.state === "Failed") return { aviso: `O SMS NÃO saiu: ${motivoFalha(m)}.` };
      if (m?.state === "Sent" || m?.state === "Delivered") return { aviso: "O SMS saiu do celular. Confira se chegou." };
    }
    return { aviso: "O celular ainda não confirmou. Veja se ele está ligado, com internet e com o SMS Gateway aberto." };
  }

  private async ultimaFalha(): Promise<string | null> {
    const [u] = await this.leadsRepo.query(`SELECT "msgId" FROM campanha_sms_envios WHERE estado = 'Failed' ORDER BY em DESC LIMIT 1`);
    return u && this.chave ? this.api(`/messages/${u.msgId}`).then(motivoFalha, () => null) : null;
  }

  /** Chega TODO SMS do celular dele: só o SAIR é usado; o resto é descartado sem gravar nem registrar. */
  async recebido(t: string, corpo: any) {
    if (!this.chave || !tokenConfere(t, this.tokenWebhook)) return { ok: false };
    const { message, sender } = corpo?.payload ?? {};
    if (typeof message !== "string" || typeof sender !== "string" || !pedeParar(message) || !celularValido(sender)) return { ok: true };
    const tels = variacoesTelefone(telefoneWhatsapp(sender));
    await this.leadsRepo.query(`UPDATE leads SET "naoPerturbe" = true WHERE phone = ANY($1) OR whatsapp = ANY($1)`, [tels]);
    await this.leadsRepo.query(`UPDATE campanha_sms_envios SET estado = 'Saiu' WHERE phone = ANY($1)`, [tels]);
    return { ok: true };
  }

  async situacao() {
    const [e] = await this.leadsRepo.query(
      `SELECT count(*)::int AS enviados, count(*) FILTER (WHERE estado = 'Delivered')::int AS entregues,
              count(*) FILTER (WHERE estado = 'Failed')::int AS falharam, count(*) FILTER (WHERE estado = 'Saiu')::int AS sairam,
              count(*) FILTER (WHERE (em AT TIME ZONE 'America/Sao_Paulo')::date = (now() AT TIME ZONE 'America/Sao_Paulo')::date)::int AS hoje
         FROM campanha_sms_envios`
    );
    return { ...e, faltam: (await this.publico()).length, conectado: !!this.chave, ligado: await this.ligado(), motivo: this.motivo, falha: await this.ultimaFalha(), maxDia: MAX_DIA, texto: TEXTO_SMS };
  }
}
