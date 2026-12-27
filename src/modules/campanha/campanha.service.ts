import { Injectable, Logger, BadRequestException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { ConfigService } from "@nestjs/config";
import { In, Repository } from "typeorm";
import { createHmac } from "crypto";
import { Cron } from "@nestjs/schedule";
import { Lead } from "../leads/lead.entity";
import { User } from "../users/user.entity";
import { telefoneBloqueado } from "../leads/bloqueio";
import { telefoneWhatsapp, variacoesTelefone } from "../meta-forms/meta-forms.service";
import { ConversationsService } from "../conversations/conversations.service";
import { LeadQueueService } from "../lead-queue/lead-queue.service";

const SITE = "https://www.kayserone.com.br";
const API = "https://kayser-one-backend-production.up.railway.app/api/v1";
const VIDEO = `${SITE}/campanha/barra-olimpica.mp4`;
const CAPA = `${SITE}/campanha/barra-olimpica-capa.jpg`;
const VITRINE = "https://imoveis.kayserone.com.br/";
const WHATS = "https://wa.me/5521997693841?text=" + encodeURIComponent("Olá! Vi o vídeo do apartamento na Barra Olímpica e quero saber mais.");
const FROM = "Rodrigo Kayser Imóveis <imoveis@kayserone.com.br>";

/** 23/12: "sememail123@notificalead.com.br" é preenchimento falso — volta (hard bounce) e queima o domínio. */
const EMAIL_FALSO = /^sem[._-]?e-?mail|@(notificalead\.com\.br|naotememail\.com|ffid\.tech|dsdsds\.com\.br)$/i;
export const emailValido = (e?: string | null) => !!e && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e.trim()) && !EMAIL_FALSO.test(e.trim());
/** Celular brasileiro com DDD (SMS não chega em fixo). */
export const celularValido = (t?: string | null) => /^55[1-9][1-9]9\d{8}$/.test(telefoneWhatsapp(t || ""));
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const primeiroNome = (n?: string | null) => {
  const p = (n || "").trim().split(/\s+/)[0] || "";
  return /^[A-Za-zÀ-ÿ]{2,}$/.test(p) ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : "";
};

/** E-mail de remarketing Barra Olímpica (10/12): vídeo (abre do e-mail), vitrine e WhatsApp. */
export const DESTINOS: Record<string, string> = { video: VIDEO, vitrine: VITRINE, whats: WHATS, abriu: CAPA, form: `${SITE}/barra-olimpica` };

export function htmlBarraOlimpica(nome: string, sairUrl: string, leadId?: string) {
  // Com leadId, os links passam pelo K1 (conta aberturas/cliques e redireciona). 11/12.
  const ev = (k: string) => (leadId ? `${API}/campanha/ev?l=${encodeURIComponent(leadId)}&k=${k}` : DESTINOS[k]);
  const [VIDEO, VITRINE, WHATS, CAPA, FORM] = [ev("video"), ev("vitrine"), ev("whats"), ev("abriu"), ev("form")];
  const ola = nome ? `Olá, ${esc(nome)}!` : "Olá!";
  const botao = (href: string, txt: string, fundo: string, cor: string) =>
    `<a href="${href}" style="display:block;background:${fundo};color:${cor};text-decoration:none;font-weight:bold;font-size:16px;padding:14px 20px;border-radius:10px;text-align:center;margin:10px 0">${txt}</a>`;
  return `<!DOCTYPE html><html lang="pt-BR"><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="background:#0a0a0a;padding:20px 28px;color:#facc15;font-size:13px;letter-spacing:1px">RODRIGO KAYSER · IMÓVEIS</td></tr>
<tr><td style="padding:28px 28px 8px">
<h1 style="margin:0 0 12px;font-size:24px;line-height:1.3">Seu apartamento na Barra Olímpica, com vista para a montanha</h1>
<p style="margin:0 0 12px;font-size:16px;line-height:1.6">${ola}</p>
<p style="margin:0 0 12px;font-size:16px;line-height:1.6">Separei um vídeo curto, de 30 segundos, para você conhecer por dentro um apartamento na Barra Olímpica, ideal para <b>morar ou investir</b>. Toque na imagem para assistir:</p>
</td></tr>
<tr><td align="center" style="padding:8px 28px">
<a href="${VIDEO}"><img src="${CAPA}" width="280" alt="Assistir ao vídeo do apartamento na Barra Olímpica" style="display:block;width:280px;max-width:100%;border-radius:12px;border:0"></a>
</td></tr>
<tr><td style="padding:16px 28px 0">
<table role="presentation" cellpadding="0" cellspacing="0" style="font-size:15px;line-height:1.9">
<tr><td>✔ 2 quartos, sendo 1 suíte</td></tr>
<tr><td>✔ Varanda com vista para a montanha</td></tr>
<tr><td>✔ Sala ampla e clara, cozinha americana com área de serviço</td></tr>
<tr><td>✔ Andar alto, vista livre</td></tr>
</table>
<p style="margin:16px 0 0;padding:14px 16px;background:#fff8db;border-left:4px solid #facc15;border-radius:8px;font-size:15px;line-height:1.6">
Na Barra Olímpica temos <b>apartamentos prontos para morar</b> e também <b>lançamentos</b> com condições facilitadas de pagamento direto com a construtora. Me conte o que você procura que eu separo as melhores opções.
</p>
</td></tr>
<tr><td style="padding:16px 28px 8px">
${botao(FORM, "📝 Quero receber opções (formulário rápido)", "#facc15", "#0a0a0a")}
${botao(VIDEO, "▶ Assistir ao vídeo", "#facc15", "#0a0a0a")}
${botao(VITRINE, "Ver todos os imóveis na vitrine", "#0a0a0a", "#facc15")}
${botao(WHATS, "Agendar visita pelo WhatsApp", "#25d366", "#ffffff")}
</td></tr>
<tr><td style="padding:16px 28px 28px;font-size:15px;line-height:1.6">
Fico à disposição para tirar dúvidas e mostrar as condições de pagamento.<br><br>
Um abraço,<br><b>Rodrigo Kayser</b><br>Corretor de imóveis · CRECI 81540
</td></tr>
<tr><td style="padding:0 28px 28px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#e9fbe9;border-radius:12px"><tr><td style="padding:16px;text-align:center;font-size:15px;line-height:1.5">
Fale agora pelo WhatsApp:<br>
<a href="${WHATS}" style="font-size:24px;font-weight:bold;color:#128c3e;text-decoration:none">📱 (21) 99769-3841</a><br>
<span style="font-size:13px;color:#555">Atendimento rápido, todos os dias</span>
</td></tr></table>
</td></tr>
<tr><td style="background:#fafafa;padding:16px 28px;font-size:12px;color:#777;line-height:1.5">
Você recebeu este e-mail porque demonstrou interesse em imóveis com a nossa equipe.
Não quer mais receber? <a href="${sairUrl}" style="color:#777">Cancelar o recebimento</a>.
</td></tr>
</table></td></tr></table></body></html>`;
}

/** Ano Novo (26/12): 2º e-mail, só pra quem abriu/clicou no de dezembro. Eventos com prefixo "an_". */
Object.assign(DESTINOS, {
  an_video: `${SITE}/campanha/ano-novo.mp4`,
  an_abriu: `${SITE}/campanha/ano-novo-capa.jpg`,
  an_vitrine: VITRINE,
  an_form: DESTINOS.form,
  // "vídeo" + "Barra Olímpica" na frase: é assim que o K1 reconhece quem veio do e-mail (ehRespostaCampanha).
  an_whats: "https://wa.me/5521997693841?text=" + encodeURIComponent("Olá! Vi o vídeo do apartamento na Barra Olímpica e quero planejar meu 2027."),
});
const DIAS_ANO_NOVO = ["2026-12-28", "2026-12-29"];
type Modelo = "dezembro" | "anoNovo";
export const assunto = (nome: string, modelo: Modelo = "dezembro") =>
  modelo === "anoNovo"
    ? `${nome ? nome + ", q" : "Q"}ue tal começar 2027 na casa nova?`
    : `${nome ? nome + ", c" : "C"}onheça por dentro: apartamento na Barra Olímpica 🎬`;

export function htmlAnoNovo(nome: string, sairUrl: string, leadId: string) {
  const ev = (k: string) => `${API}/campanha/ev?l=${encodeURIComponent(leadId)}&k=an_${k}`;
  return `<!DOCTYPE html><html lang="pt-BR"><body style="margin:0;background:#f4f4f4;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
<div style="display:none;max-height:0;overflow:hidden">Veja o mesmo apartamento vazio e mobiliado, na Barra Olímpica.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden">
<tr><td style="background:#0a0a0a;padding:20px 28px;color:#facc15;font-size:14px;font-weight:bold">Rodrigo Kayser Imóveis</td></tr>
<tr><td style="padding:28px 28px 8px">
<h1 style="margin:0 0 14px;font-size:26px;line-height:1.25">Que tal começar 2027 na casa nova?</h1>
<p style="margin:0 0 12px;font-size:16px;line-height:1.6">${nome ? `Olá, ${esc(nome)}!` : "Olá!"}</p>
<p style="margin:0 0 12px;font-size:16px;line-height:1.6">Fim de ano é quando a gente decide o que vai mudar. Se um apartamento está nos seus planos, preparei um vídeo de 20 segundos: o mesmo imóvel na <b>Barra Olímpica</b>, primeiro vazio e depois mobiliado, para você se imaginar morando nele.</p>
</td></tr>
<tr><td style="padding:8px 28px"><a href="${ev("video")}"><img src="${ev("abriu")}" width="504" alt="Assistir ao vídeo: apartamento na Barra Olímpica vazio e mobiliado" style="display:block;width:100%;border-radius:12px;border:0"></a></td></tr>
<tr><td style="padding:18px 28px 0;font-size:16px;line-height:1.6">
<b>2 quartos, sendo 1 suíte, com varanda e vista para a montanha.</b> Serve para morar ou para investir.<br><br>
Temos apartamentos <b>prontos para morar</b> e também <b>lançamentos</b>, com condições facilitadas de pagamento direto com a construtora.
</td></tr>
<tr><td style="padding:20px 28px 4px">
<a href="${ev("whats")}" style="display:block;background:#25d366;color:#0a0a0a;text-decoration:none;font-weight:bold;font-size:17px;padding:16px 20px;border-radius:10px;text-align:center;margin:0 0 10px">Quero planejar meu 2027 no WhatsApp</a>
<a href="${ev("form")}" style="display:block;background:#facc15;color:#0a0a0a;text-decoration:none;font-weight:bold;font-size:16px;padding:14px 20px;border-radius:10px;text-align:center;margin:0 0 14px">Receber opções para o meu perfil</a>
<p style="margin:0;text-align:center;font-size:14px"><a href="${ev("vitrine")}" style="color:#1a1a1a;text-decoration:underline">Ver todos os imóveis</a></p>
</td></tr>
<tr><td style="padding:22px 28px 28px;font-size:16px;line-height:1.6">
Se preferir, só responda no WhatsApp <a href="${ev("whats")}" style="color:#1a1a1a"><b>(21) 99769-3841</b></a> com o bairro que você procura. Eu cuido do resto.<br><br>
Um ótimo Ano Novo para você e sua família!<br><br><b>Rodrigo Kayser</b><br>Corretor de imóveis, CRECI 81540
</td></tr>
<tr><td style="background:#fafafa;padding:16px 28px;font-size:12px;color:#666;line-height:1.5">Você recebeu este e-mail porque demonstrou interesse em imóveis com a nossa equipe. Não quer mais receber? <a href="${sairUrl}" style="color:#666;text-decoration:underline">Cancelar o recebimento</a>.</td></tr>
</table></td></tr></table></body></html>`;
}

@Injectable()
export class CampanhaService {
  private readonly logger = new Logger(CampanhaService.name);
  private rodando = false;
  private motivoParada: string | null = null;

  constructor(
    @InjectRepository(Lead) private readonly leadsRepo: Repository<Lead>,
    private readonly config: ConfigService,
    private readonly conversations: ConversationsService,
    private readonly leadQueue: LeadQueueService
  ) {}

  private token(leadId: string) {
    return createHmac("sha256", this.config.get<string>("JWT_SECRET") || "k1").update(`sair:${leadId}`).digest("hex").slice(0, 24);
  }
  private sairUrl(leadId: string) {
    return `${API}/campanha/sair?l=${leadId}&t=${this.token(leadId)}`;
  }

  /** Quem recebe: e-mail válido, fora de Venda Perdida, sem "não perturbe", ainda não recebeu. 1 por e-mail. */
  private async publico() {
    const leads: (Lead & { risco: boolean })[] = await this.leadsRepo.query(
      `SELECT id, name, email, ("createdAt" BETWEEN '2026-12-10 17:25:00+00' AND '2026-12-10 17:35:00+00') AS risco FROM leads
        WHERE email IS NOT NULL AND email <> '' AND status::text <> 'venda_perdida'
          AND COALESCE("naoPerturbe", false) = false AND "emailCampanhaEm" IS NULL
          AND lower(trim(email)) NOT IN (SELECT email FROM campanha_envios)
        -- ponytail: os 200 primeiros (10/12) foram recriados pela importação das 14h29 e perderam a marca;
        -- esse lote ("risco") vai por último e o disparar() não o envia sem nova ordem.
        ORDER BY ("createdAt" BETWEEN '2026-12-10 17:25:00+00' AND '2026-12-10 17:35:00+00'), "createdAt" DESC`
    );
    return this.umPorEmail(leads);
  }

  private umPorEmail<T extends { email?: string | null }>(leads: T[]): T[] {
    const vistos = new Set<string>();
    return leads.filter((l) => {
      const e = (l.email || "").trim().toLowerCase();
      if (!emailValido(e) || vistos.has(e)) return false;
      vistos.add(e);
      return true;
    });
  }

  /** Ano Novo: quem abriu ou clicou no e-mail de dezembro e ainda não recebeu este. Clicou vai primeiro. */
  private async publicoAnoNovo(): Promise<Lead[]> {
    const leads: Lead[] = await this.leadsRepo.query(
      `SELECT l.id, l.name, l.email FROM leads l
         JOIN (SELECT "leadId", bool_or(tipo <> 'abriu') AS clicou FROM campanha_eventos WHERE tipo NOT LIKE 'an\\_%' GROUP BY 1) e ON e."leadId" = l.id::text
        WHERE l.email IS NOT NULL AND l.status::text NOT IN ('venda_perdida', 'venda_ganha')
          AND COALESCE(l."naoPerturbe", false) = false AND l."emailSairEm" IS NULL
          AND lower(trim(l.email)) NOT IN (SELECT email FROM campanha_envios_ano_novo)
        ORDER BY e.clicou DESC, l."createdAt" DESC`
    );
    return this.umPorEmail(leads);
  }

  /** Conta 1 vez por chave; falha aqui nunca derruba a página nem o formulário. */
  async registrarSms(chave: string, tipo: "abriu" | "dono" | "fila") {
    await this.leadsRepo
      .query(`INSERT INTO campanha_sms (chave, tipo) VALUES ($1, $2) ON CONFLICT (chave) DO NOTHING`, [chave, tipo])
      .catch((e) => this.logger.warn(`SMS: não registrou ${tipo}: ${e?.message}`));
    return { ok: true };
  }

  /** Painel do SMS (aba Campanha e-mail): quem abriu, quem preencheu e pra onde foi. */
  async painelSms() {
    const [a] = await this.leadsRepo.query(`SELECT count(*)::int AS n FROM campanha_sms WHERE tipo = 'abriu'`);
    const leads = await this.leadsRepo.query(
      `SELECT l.id, l.name AS nome, l.phone AS telefone, l.status::text AS etapa, u.name AS corretor, s.em AS ultimo, s.tipo AS destino,
              CASE WHEN l.swat THEN 'SWAT' WHEN l.sdr THEN 'SDR' ELSE 'normal' END AS fila
         FROM campanha_sms s JOIN leads l ON l.id::text = s.chave
         LEFT JOIN users u ON u.id::text = l."responsavelId"::text
        WHERE s.tipo IN ('dono', 'fila') ORDER BY s.em DESC LIMIT 2000`
    );
    return { abriram: a?.n ?? 0, leads };
  }

  /** SMS Ano Novo: 1 por celular, fora venda fechada/sem interesse e quem pediu pra não receber. */
  async previaSms() {
    const leads: { fone: string; quente: boolean; recente: boolean; abriu: boolean }[] = await this.leadsRepo.query(
      `SELECT COALESCE(NULLIF(whatsapp, ''), phone) AS fone,
              status::text IN ('documentacao', 'agendamento', 'visita_agendada', 'visita_realizada', 'simulacao', 'subida_pasta', 'aprovacao', 'reprovacao') AS quente,
              "createdAt" > now() - interval '30 days' AS recente,
              id::text IN (SELECT "leadId" FROM campanha_eventos) AS abriu
         FROM leads
        WHERE status::text NOT IN ('venda_perdida', 'venda_ganha') AND COALESCE("naoPerturbe", false) = false`
    );
    const conta = (f: (l: (typeof leads)[number]) => boolean) => new Set(leads.filter((l) => celularValido(l.fone) && f(l)).map((l) => telefoneWhatsapp(l.fone))).size;
    return { total: conta(() => true), quentes: conta((l) => l.quente), ultimos30dias: conta((l) => l.recente), abriramEmail: conta((l) => l.abriu) };
  }

  async previa() {
    const p = await this.publico();
    return { vaoReceber: p.length, rodando: this.rodando };
  }

  private async enviar(lotes: { to: string; nome: string; leadId: string }[], modelo: Modelo = "dezembro") {
    // 21/12: com BREVO_API_KEY a campanha sai pelo Brevo (300/dia grátis) e o Resend fica pros e-mails do K1.
    const brevo = this.config.get<string>("BREVO_API_KEY");
    if (brevo) {
      for (const d of lotes) {
        const r = await fetch("https://api.brevo.com/v3/smtp/email", {
          method: "POST",
          headers: { "api-key": brevo, "Content-Type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            sender: { name: "Rodrigo Kayser Imóveis", email: "imoveis@kayserone.com.br" },
            to: [{ email: d.to }],
            subject: assunto(d.nome, modelo),
            htmlContent: (modelo === "anoNovo" ? htmlAnoNovo : htmlBarraOlimpica)(d.nome, this.sairUrl(d.leadId), d.leadId),
            headers: { "List-Unsubscribe": `<${this.sairUrl(d.leadId)}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
          }),
        });
        // Brevo: cota do dia acabou → 402/429 ("quota"); o disparo para e continua amanhã.
        if (!r.ok) throw new Error(`Brevo ${r.status}: ${(await r.text()).slice(0, 200)}${r.status === 402 || r.status === 429 ? " quota" : ""}`);
        // Marca na hora: se parar no meio do lote, quem já recebeu não recebe de novo amanhã.
        if (d.leadId !== "teste" && modelo === "anoNovo") {
          await this.leadsRepo.query(`INSERT INTO campanha_envios_ano_novo (email) VALUES ($1) ON CONFLICT DO NOTHING`, [d.to.trim().toLowerCase()]);
        } else if (d.leadId !== "teste") {
          await this.leadsRepo.query(`UPDATE leads SET "emailCampanhaEm" = now() WHERE id::text = $1`, [d.leadId]);
          await this.leadsRepo.query(`INSERT INTO campanha_envios (email) VALUES ($1) ON CONFLICT DO NOTHING`, [d.to.trim().toLowerCase()]);
        }
      }
      return;
    }
    if (modelo === "anoNovo") throw new BadRequestException("O e-mail de Ano Novo sai só pelo Brevo (BREVO_API_KEY).");
    const apiKey = this.config.get<string>("RESEND_API_KEY");
    if (!apiKey) throw new BadRequestException("RESEND_API_KEY não configurada.");
    const res = await fetch("https://api.resend.com/emails/batch", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(
        lotes.map((d) => ({
          from: FROM,
          to: [d.to],
          subject: assunto(d.nome),
          html: htmlBarraOlimpica(d.nome, this.sairUrl(d.leadId), d.leadId),
          headers: { "List-Unsubscribe": `<${this.sairUrl(d.leadId)}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
        }))
      ),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }

  /** Teste: manda 1 e-mail só pra quem pediu (o Diretor). */
  async teste(user: User, modelo: Modelo = "dezembro") {
    if (!user.email) throw new BadRequestException("Seu usuário não tem e-mail.");
    await this.enviar([{ to: user.email, nome: primeiroNome(user.name), leadId: "teste" }], modelo);
    return { ok: true, para: user.email };
  }

  /**
   * Disparo em 2º plano: lotes de 50 a cada 30 s (~6.000/h). Para sozinho se o Resend recusar
   * (ex.: cota do plano) — quem não recebeu fica pendente e o próximo disparo continua dele.
   */
  async disparar(max?: number, modelo: Modelo = "dezembro") {
    if (this.rodando) return { ok: false, motivo: "Já está enviando." };
    // Não manda o lote da importação 10/12 14h29 (pode repetir pra quem já recebeu) sem nova ordem.
    const todos: Lead[] = modelo === "anoNovo" ? await this.publicoAnoNovo() : (await this.publico()).filter((l) => !l.risco);
    const p = todos.slice(0, max ?? Infinity);
    this.rodando = true;
    this.motivoParada = null;
    void (async () => {
      let enviados = 0;
      try {
        for (let i = 0; i < p.length; i += 50) {
          const lote = p.slice(i, i + 50);
          await this.enviar(lote.map((l) => ({ to: l.email.trim(), nome: primeiroNome(l.name), leadId: l.id })), modelo);
          // Ano Novo já marca um a um no enviar().
          if (modelo === "dezembro") {
            await this.leadsRepo.query(`UPDATE leads SET "emailCampanhaEm" = now() WHERE id = ANY($1)`, [lote.map((l) => l.id)]);
            await this.leadsRepo.query(
              `INSERT INTO campanha_envios (email) SELECT unnest($1::varchar[]) ON CONFLICT DO NOTHING`,
              [lote.map((l) => l.email.trim().toLowerCase())]
            );
          }
          enviados += lote.length;
          await new Promise((r) => setTimeout(r, 30_000));
        }
      } catch (err) {
        const msg = (err as Error).message;
        this.motivoParada = /quota/i.test(msg)
          ? this.config.get<string>("BREVO_API_KEY") ? "Cota do dia do Brevo acabou (grátis = 300 por dia)." : "Cota do plano do Resend acabou (grátis = 100 por dia)."
          : msg.slice(0, 200);
        this.logger.warn(`Campanha Barra Olímpica parou em ${enviados}/${p.length}: ${msg}`);
      } finally {
        this.rodando = false;
        this.logger.log(`Campanha Barra Olímpica: ${enviados}/${p.length} e-mails enviados.`);
      }
    })();
    return { ok: true, vaoReceber: p.length };
  }

  /** Link "cancelar o recebimento" do e-mail: lead sai de campanhas e do follow-up. */
  async sair(leadId: string, t: string) {
    if (!leadId || t !== this.token(leadId)) return false;
    await this.leadsRepo.query(`UPDATE leads SET "naoPerturbe" = true, "emailSairEm" = COALESCE("emailSairEm", now()) WHERE id::text = $1`, [leadId]);
    return true;
  }

  // Entregas no Brevo (23/12): hoje e desde o 1º envio por lá. Guardado 5 min.
  private brevoCache: { em: number; dados: { hoje: any; total: any } | null } = { em: 0, dados: null };
  private async statusBrevo() {
    if (Date.now() - this.brevoCache.em < 5 * 60_000) return this.brevoCache.dados;
    const chave = this.config.get<string>("BREVO_API_KEY");
    if (!chave) return null;
    const dia = (ms: number) => new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    const hoje = dia(Date.now());
    // ponytail: o Brevo aceita até 90 dias por consulta; depois disso o total vira "últimos 90 dias".
    const noventa = dia(Date.now() - 89 * 86_400_000);
    const inicio = noventa > "2026-12-21" ? noventa : "2026-12-21";
    const busca = async (de: string) => {
      const r = await fetch(`https://api.brevo.com/v3/smtp/statistics/aggregatedReport?startDate=${de}&endDate=${hoje}`, {
        headers: { "api-key": chave, accept: "application/json" },
      });
      if (!r.ok) throw new Error(`Brevo ${r.status}`);
      const j: any = await r.json();
      // O delivered do Brevo inclui quem volta depois (Entregue → Hard bounce): entregue de verdade = enviado − devolvido.
      const enviados = j.requests ?? 0, devolvidos = (j.hardBounces ?? 0) + (j.softBounces ?? 0);
      return { enviados, entregues: Math.max(0, enviados - devolvidos), devolvidos, spam: j.spamReports ?? 0 };
    };
    try {
      this.brevoCache = { em: Date.now(), dados: { hoje: await busca(hoje), total: await busca(inicio) } };
    } catch (err) {
      this.logger.warn(`Painel campanha: Brevo indisponível (${(err as Error).message})`);
      this.brevoCache = { em: Date.now(), dados: null };
    }
    return this.brevoCache.dados;
  }

  /**
   * Retoma sozinho todo dia às 9h (Rodrigo 10/12: "continua zero"): manda o que a cota do Resend
   * deixar (grátis ≈ 100/dia) e para; com plano pago, vai até o fim. Quem já recebeu não recebe de novo.
   */
  // 21/12: às 10h (depois dos relatórios das 9h/9h30) e no máximo 80 por dia — sobram ~20
  // da cota grátis do Resend (100/dia) pros e-mails do sistema (relatórios, Tathy, senha).
  @Cron("0 10 * * *", { timeZone: "America/Sao_Paulo" })
  async retomarDiario() {
    // 28 e 29/12: Ano Novo no lugar do de dezembro (juntos passariam da cota do Brevo).
    // ponytail: datas fixas; apagar este bloco depois de 29/12/2026.
    const hoje = new Date().toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });
    if (!this.rodando && DIAS_ANO_NOVO.includes(hoje) && (await this.publicoAnoNovo()).length) {
      this.logger.log("Campanha Ano Novo: disparo das 10h (até 290).");
      await this.disparar(290, "anoNovo");
      return;
    }
    if (this.rodando || !(await this.publico()).some((l: any) => !l.risco)) return;
    // Brevo: 50/dia desde 24/12 pra medir a devolução (estava em 56%); se baixar, volta pra 290 (cota 300). Só Resend (100/dia, dividido com o K1) → até 80.
    const max = this.config.get<string>("BREVO_API_KEY") ? 50 : 80;
    this.logger.log(`Campanha Barra Olímpica: retomada automática das 10h (até ${max}).`);
    await this.disparar(max);
  }

  /** Abertura (imagem da capa) ou clique (vídeo/vitrine/WhatsApp): grava e devolve o destino. */
  async evento(leadId: string, k: string): Promise<string> {
    // Formulário leva o leadId junto: quem preencher é o mesmo lead do e-mail.
    const destino = (k === "form" || k === "an_form") && leadId && leadId !== "teste" ? `${DESTINOS.form}?l=${encodeURIComponent(leadId)}` : DESTINOS[k] ?? SITE;
    if (leadId && leadId !== "teste" && DESTINOS[k]) {
      await this.leadsRepo
        .query(`INSERT INTO campanha_eventos ("leadId", tipo) VALUES ($1, $2)`, [leadId.slice(0, 64), k])
        .catch(() => undefined);
    }
    return destino;
  }

  /**
   * Formulário do e-mail (10/12): nome, telefone, bairro de interesse e renda bruta → lead no K1
   * (o mesmo do e-mail, ou acha pelo telefone, ou cria) → FILA NORMAL. Público (sem login).
   */
  async formulario(d: { leadId?: string; nome: string; telefone: string; bairro: string; renda: string; canal?: "sms" }) {
    const sms = d.canal === "sms";
    const nome = (d.nome || "").trim().slice(0, 120);
    const phone = telefoneWhatsapp((d.telefone || "").replace(/\D/g, ""));
    if (nome.length < 2 || phone.replace(/\D/g, "").length < 10) throw new BadRequestException("Preencha nome e telefone com DDD.");
    if (await telefoneBloqueado(this.leadsRepo.manager, phone)) return { ok: true };
    const bairro = (d.bairro || "").trim().slice(0, 120);
    const rendaTxt = (d.renda || "").trim().slice(0, 60);
    // "5.000,50" / "R$ 8 mil" → número (o texto original vai nas observações).
    const n = parseFloat(rendaTxt.replace(/[^\d,]/g, "").replace(",", "."));
    const renda = Number.isFinite(n) ? (/mil/i.test(rendaTxt) && n < 1000 ? n * 1000 : n) : null;
    const nota = `${sms ? "📱 Formulário do SMS Ano Novo" : "📧 Formulário do e-mail Barra Olímpica"} (${new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })}) — Bairro: ${bairro || "—"} · Renda bruta: ${rendaTxt || "—"}`;

    const porId = d.leadId && /^[0-9a-f-]{36}$/i.test(d.leadId) ? await this.leadsRepo.findOne({ where: { id: d.leadId } }) : null;
    let lead = porId ?? (await this.leadsRepo.findOne({ where: [{ phone: In(variacoesTelefone(phone)) }, { whatsapp: In(variacoesTelefone(phone)) }] }));
    if (lead) {
      await this.leadsRepo.update(lead.id, {
        ...(lead.whatsapp ? {} : { whatsapp: phone }),
        ...(bairro ? { bairro } : {}),
        ...(renda ? { renda } : {}),
        observacoes: [lead.observacoes, nota].filter(Boolean).join("\n"),
        // Selo e painel são da campanha de e-mail: quem vem do SMS fica só com a nota.
        ...(sms ? {} : { remarketingEm: lead.remarketingEm ?? new Date() }),
      } as any);
    } else {
      lead = await this.leadsRepo.save(
        this.leadsRepo.create({
          name: nome, phone, whatsapp: phone, origem: sms ? "sms_campanha" : "email_campanha", source: sms ? "sms_campanha" : "email_campanha",
          campanha: sms ? "SMS Ano Novo" : "E-mail Barra Olímpica", bairro: bairro || undefined, renda: renda ?? undefined,
          observacoes: nota, ...(sms ? {} : { remarketingEm: new Date() }),
        } as Partial<Lead>) as Lead
      );
    }
    const conv = await this.conversations.findOrCreateByPhone(lead.whatsapp || phone);
    if (!conv.leadId) await this.conversations.setLead(conv.id, lead.id, nome);
    // Já tem dono (Rodrigo 13/12) → volta pro dono de origem; sem dono → fila normal.
    const comDono = await this.leadQueue.devolverAoDono(conv.id, conv.leadId || lead.id, !sms);
    if (sms) await this.registrarSms(conv.leadId || lead.id, comDono ? "dono" : "fila");
    if (comDono) return { ok: true };
    // SMS sem dono (Rodrigo 27/12) → fila de origem: SWAT na SWAT, SDR na SDR, o resto na normal.
    const origem = sms ? { swat: !!lead.swat, sdr: !lead.swat && !!lead.sdr } : {};
    await this.leadQueue.enqueueLead({ conversationId: conv.id, leadId: conv.leadId || lead.id, ...origem });
    this.logger.log(`Campanha: formulário do ${sms ? "SMS" : "e-mail"} → lead ${lead.id} na fila${lead.swat && sms ? " SWAT" : lead.sdr && sms ? " SDR" : " normal"}.`);
    return { ok: true };
  }

  /**
   * Botão "Atualizar" do painel (10/12): procura nas conversas quem mandou a frase do botão do e-mail
   * e ainda não tem o selo (ex.: falou no número que não é o central) e marca; renova os números do Brevo.
   */
  async puxar() {
    // UPDATE no driver pg volta [linhas, quantidade].
    const r = await this.leadsRepo.query(
      `UPDATE leads l SET "remarketingEm" = x.em FROM (
         SELECT c."leadId"::text AS lid, min(m."createdAt") AS em
           FROM messages m JOIN conversations c ON c.id::text = m."conversationId"::text
          WHERE m.direction = 'in' AND m."createdAt" >= '2026-12-10 15:05:00+00' AND c."leadId" IS NOT NULL
            AND m.content ~* 'barra ol[ií]mpica' AND m.content ~* 'v[ií]deo'
          GROUP BY 1) x
        WHERE l.id::text = x.lid AND l."remarketingEm" IS NULL RETURNING l.id`
    );
    this.brevoCache.em = 0;
    return { marcados: Number(r?.[1] ?? 0) };
  }

  /** Painel da campanha (Diretor): envio, entregas, descadastros e os LEADS QUE VIERAM do e-mail. */
  async painel() {
    const [t] = await this.leadsRepo.query(
      // +200: 1º lote de 10/12 (15h05–15h17 UTC) cuja marca a importação de planilha apagou.
      `SELECT (200 + (SELECT count(*) FROM campanha_envios))::int AS enviados,
              '2026-12-10 15:05:00+00'::timestamptz AS inicio, (SELECT max("enviadoEm") FROM campanha_envios) AS ultimo,
              count(*) FILTER (WHERE "remarketingEm" IS NOT NULL)::int AS vieram,
              count(*) FILTER (WHERE "emailSairEm" IS NOT NULL)::int AS descadastros
         FROM leads`
    );
    const etapas = await this.leadsRepo.query(
      `SELECT status::text AS etapa, count(*)::int AS n FROM leads WHERE "remarketingEm" IS NOT NULL GROUP BY 1 ORDER BY 2 DESC`
    );
    const leads = await this.leadsRepo.query(
      `SELECT l.id, l.name AS nome, l.status::text AS etapa, l."remarketingEm" AS "vieramEm", u.name AS corretor,
              EXISTS (SELECT 1 FROM lead_queue_assignments a WHERE a."leadId"::text = l.id::text AND a.status = 'aguardando') AS "comIa"
         FROM leads l LEFT JOIN users u ON u.id::text = l."responsavelId"::text
        WHERE l."remarketingEm" IS NOT NULL ORDER BY l."remarketingEm" DESC LIMIT 300`
    );
    const ev = await this.leadsRepo.query(
      `SELECT tipo, count(DISTINCT "leadId")::int AS n FROM campanha_eventos WHERE tipo NOT LIKE 'an\\_%' GROUP BY tipo`
    );
    const [cliq] = await this.leadsRepo.query(
      `SELECT count(DISTINCT "leadId")::int AS n FROM campanha_eventos WHERE tipo <> 'abriu' AND tipo NOT LIKE 'an\\_%'`
    );
    const eventos: Record<string, number> = { abriu: 0, video: 0, vitrine: 0, whats: 0, clicaram: cliq?.n ?? 0 };
    for (const e of ev) eventos[e.tipo] = e.n;
    // Quem recebeu (com registro) e mandou QUALQUER mensagem no WhatsApp depois do e-mail.
    const [resp] = await this.leadsRepo.query(
      `SELECT count(DISTINCT l.id)::int AS n FROM campanha_envios ce
         JOIN leads l ON lower(trim(l.email)) = ce.email
         JOIN conversations c ON c."leadId"::text = l.id::text
         JOIN messages m ON m."conversationId"::text = c.id::text AND m.direction = 'in' AND m."createdAt" > ce."enviadoEm"`
    );
    // Quem abriu/clicou: leads quentes pro corretor chamar. Clicou primeiro, depois o mais recente.
    const interessados = await this.leadsRepo.query(
      `SELECT l.id, l.name AS nome, l.phone AS telefone, l.status::text AS etapa, u.name AS corretor,
              array_agg(DISTINCT e.tipo) AS tipos, max(e.em) AS ultimo, bool_or(e.tipo <> 'abriu') AS clicou,
              (SELECT c.id FROM conversations c WHERE c."leadId"::text = l.id::text ORDER BY c."updatedAt" DESC LIMIT 1) AS "conversaId"
         FROM campanha_eventos e
         JOIN leads l ON l.id::text = e."leadId"
         LEFT JOIN users u ON u.id::text = l."responsavelId"::text
        WHERE e.tipo NOT LIKE 'an\\_%'
        GROUP BY l.id, u.name
        ORDER BY bool_or(e.tipo <> 'abriu') DESC, max(e.em) DESC LIMIT 2000`
    );
    // Quem pediu pra sair (19/12: caixa "Pediram pra sair" abre a lista).
    const sairam = await this.leadsRepo.query(
      `SELECT l.id, l.name AS nome, l.phone AS telefone, l.status::text AS etapa, u.name AS corretor, l."emailSairEm" AS ultimo
         FROM leads l LEFT JOIN users u ON u.id::text = l."responsavelId"::text
        WHERE l."emailSairEm" IS NOT NULL ORDER BY l."emailSairEm" DESC LIMIT 500`
    );
    const [an] = await this.leadsRepo.query(
      `SELECT (SELECT count(*) FROM campanha_envios_ano_novo)::int AS enviados,
              count(DISTINCT "leadId") FILTER (WHERE tipo = 'an_abriu')::int AS abriram,
              count(DISTINCT "leadId") FILTER (WHERE tipo LIKE 'an\\_%' AND tipo <> 'an_abriu')::int AS clicaram,
              count(DISTINCT "leadId") FILTER (WHERE tipo = 'an_whats')::int AS whats
         FROM campanha_eventos`
    );
    const anoNovo = { ...an, faltam: (await this.publicoAnoNovo()).length };
    const faltam = (await this.publico()).length;
    return { ...t, faltam, anoNovo, responderam: resp?.n ?? 0, rodando: this.rodando, motivoParada: this.motivoParada, eventos, etapas, leads, interessados, sairam, brevo: await this.statusBrevo() };
  }
}
