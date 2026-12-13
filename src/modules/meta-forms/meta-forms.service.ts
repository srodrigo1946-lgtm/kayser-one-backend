import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { telefoneBloqueado } from "../leads/bloqueio";
import { InjectRepository } from "@nestjs/typeorm";
import { In, IsNull, MoreThan, Repository } from "typeorm";
import { Cron } from "@nestjs/schedule";
import { ConfigService } from "@nestjs/config";
import axios from "axios";
import { timingSafeEqual } from "crypto";
import { Lead } from "../leads/lead.entity";
import { ConversationsService, respostasDasObservacoes } from "../conversations/conversations.service";
import { LeadQueueService, nomeCurto } from "../lead-queue/lead-queue.service";
import { SettingsService } from "../settings/settings.service";
import { Property } from "../properties/property.entity";
import { detectarEmpreendimento } from "../knowledge/knowledge.service";
import { numerosSemWhatsapp } from "../../common/whatsapp-numeros";
import { comCodigoBrasil } from "../../common/telefone";import { WhatsappService } from "../whatsapp/whatsapp.service";
import { User, UserRole } from "../users/user.entity";
import { Conversation } from "../conversations/conversation.entity";
import { LeadQueueAssignment } from "../lead-queue/lead-queue-assignment.entity";
import { primeiroNome } from "../automation/automation.service";
import { Message } from "../conversations/message.entity";

/** Traduz o erro da Graph API (token vencido/invalidado, sem permissão...). */
export function erroMeta(err: any): string {
  const e = err?.response?.data?.error;
  if (!e) return `Não consegui falar com o Facebook: ${err?.message ?? "erro"}`;
  if (e.code === 190) {
    return "O Page Access Token do Meta venceu ou foi invalidado (troca de senha, saída do app ou do Business). Gere um token novo e cole em \"Page Access Token\".";
  }
  if (e.code === 10 || e.code === 200 || /permission/i.test(e.message ?? "")) {
    return `O token não tem permissão pra ler os leads (leads_retrieval / pages_manage_ads). Meta: ${e.message}`;
  }
  return `Meta recusou: ${e.message ?? "erro"}`;
}

/** Variações do telefone BR pra achar lead já cadastrado (com/sem 55). */
export function variacoesTelefone(p: string): string[] {
  const d = (p || "").replace(/\D/g, "");
  if (!d) return [];
  const sem55 = d.startsWith("55") && d.length >= 12 ? d.slice(2) : d;
  return Array.from(new Set([d, sem55, `55${sem55}`]));
}

/**
 * Compara o token recebido com o esperado. Token esperado VAZIO = sempre recusa
 * (Sofia, 29/09: senão `?token=` vazio passava e disparava WhatsApp pelo central).
 * Comparação em tempo constante.
 */
export function tokenConfere(recebido: string | undefined, esperado: string): boolean {
  if (!esperado || !recebido) return false;
  const a = Buffer.from(String(recebido));
  const b = Buffer.from(esperado);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Telefone BR só com dígitos e com o 55 (o WhatsApp responde como 55DDDNÚMERO). */
export function telefoneWhatsapp(phone: string): string {
  const d = (phone || "").replace(/\D/g, "");
  return d.length === 10 || d.length === 11 ? `55${d}` : d;
}

/**
 * Campanha SDR (Rodrigo 02/12): não cita empreendimento — o cliente se cadastrou pra saber
 * como comprar apartamento no Recreio e na Barra Olímpica. Formulário com "SDR" no nome.
 */
// "SDR" em qualquer parte do nome (SDR 4, SDR4, SDR_Recreio...) — Rodrigo 03/12: "todos os formulários SDR vão pra fila SDR".
export const ehFormSdr = (nome?: string | null) => /sdr/i.test(nome || "");
const SDR_INTERESSE = "comprar apartamento no Recreio e na Barra Olímpica";
const SDR_INTERESSE_MSG = "como comprar seu apartamento no *Recreio* e na *Barra Olímpica*";

/**
 * 1ª mensagem pro cliente que preencheu o formulário. No plantão: avisa o nome do
 * corretor. Fora dele: o Kayser se apresenta (IA) e já puxa conversa. Sem IA ligada:
 * aviso simples de que um especialista vai chamar.
 */
export function mensagemFormulario(p: {
  nome: string;
  empreendimento?: string | null;
  corretor?: string | null;
  kayser: boolean;
  sdr?: boolean;
  /** Respostas do formulário ("Renda bruta: ...") — o que já foi respondido não é perguntado de novo (07/12). */
  respostas?: string[];
}): string {
  const oi = p.nome ? `Olá, ${p.nome}!` : "Olá!";
  const sobre = p.sdr ? `sobre ${SDR_INTERESSE_MSG}` : p.empreendimento ? `sobre o *${p.empreendimento}*` : "sobre o imóvel";
  if (p.corretor) {
    return `${oi} 👋 Recebemos seu cadastro ${sobre}. Você será atendido pelo nosso especialista *${p.corretor}*, que já vai falar com você por aqui. 🏡`;
  }
  // Campanha SDR (02/12): humano, sem cardápio de opções — já puxa a próxima pergunta que FALTA.
  if (p.kayser && p.sdr) {
    const perguntas = (p.respostas ?? []).map((r) => r.split(":")[0]);
    const tem = (re: RegExp) => perguntas.some((q) => re.test(q));
    const abre = `${oi} Tudo bem? 😊 Aqui é o *Kayser*, assistente virtual da equipe. Vi que você se cadastrou pra saber ${SDR_INTERESSE_MSG} — que ótimo, são duas regiões que estão valorizando muito!`;
    const anotei = p.respostas?.length ? " Já anotei o que você respondeu no formulário 👍" : "";
    if (!tem(/mora|investi/i)) return `${abre} Me conta: você está procurando pra *morar* ou pra *investir*?`;
    if (!tem(/renda/i)) return `${abre}${anotei} Me conta: qual é a sua *renda bruta* familiar, mais ou menos?`;
    if (!tem(/entrada|fgts/i)) return `${abre}${anotei} Me conta: você tem algum valor pra *entrada* (ou FGTS)?`;
    return `${abre}${anotei} O melhor jeito de ver as condições é conhecer o decorado no nosso *stand de vendas*. Qual dia fica bom pra você?`;
  }
  if (p.kayser) {
    return `${oi} 👋 Eu sou o *Kayser*, assistente de inteligência artificial da equipe. Vi que você se cadastrou pra saber mais ${sobre} 🏡 Posso te mandar fotos, valores e condições, ou já agendar uma visita ao stand. O que prefere?`;
  }
  return `${oi} 👋 Recebemos seu cadastro ${sobre}. Em breve um dos nossos especialistas vai falar com você por aqui. 🏡`;
}

/** Marca das respostas do formulário guardadas em lead.observacoes (a IA lê). */
export const MARCA_FORMULARIO = "📋 Respostas do formulário:";

/**
 * Perguntas personalizadas do formulário (renda, morar/investir...) — tudo que não é
 * nome/telefone/e-mail. Ex.: "Renda Bruta: acima R$10.000". Rodrigo 11/11.
 */
export function respostasFormulario(fieldData: Array<{ name: string; values: string[] }>): string[] {
  const contato = /full_name|^name$|nome|phone|telefone|celular|email|e-mail/i;
  const limpa = (s: string) => String(s ?? "").replace(/_/g, " ").replace(/\s+/g, " ").trim();
  return (fieldData ?? [])
    .filter((f) => f?.name && !contato.test(f.name) && f.values?.[0])
    .map((f) => {
      const p = limpa(f.name).replace(/\?$/, "");
      return `${p.charAt(0).toUpperCase()}${p.slice(1)}: ${limpa(f.values.join(", "))}`;
    });
}

const GRAPH = "https://graph.facebook.com/v26.0";

interface DadosLead {
  name: string;
  phone: string;
  email?: string;
  /** Nome do formulário (ex.: "Ilha stay lead") — vira campanha e indica o empreendimento. */
  formulario?: string;
  /** ID do formulário (vem da Graph API — confere de novo com a lista permitida). */
  formId?: string;
  /** Respostas das perguntas personalizadas ("Renda Bruta: acima R$10.000"). */
  respostas?: string[];
  /** Campanha | conjunto | anúncio do Meta (indica o empreendimento quando o formulário não diz). */
  anuncio?: string;
}

@Injectable()
export class MetaFormsService {
  private readonly logger = new Logger(MetaFormsService.name);

  constructor(
    private readonly conversations: ConversationsService,
    private readonly leadQueue: LeadQueueService,
    @InjectRepository(Lead)
    private readonly leadsRepo: Repository<Lead>,
    private readonly config: ConfigService,
    private readonly settings: SettingsService,
    private readonly whatsapp: WhatsappService
  ) {}

  /** Tokens: primeiro o que o Diretor colou nas Configurações, senão a env. */
  private async verifyToken(): Promise<string> {
    const s = await this.settings.get().catch(() => null);
    return s?.metaVerifyToken || this.config.get<string>("META_VERIFY_TOKEN") || "";
  }
  private async pageToken(): Promise<string> {
    const s = await this.settings.get().catch(() => null);
    return s?.metaPageToken || this.config.get<string>("META_PAGE_ACCESS_TOKEN") || "";
  }

  /** Verificação do webhook (GET): devolve o challenge só se o token bater. */
  async verify(mode: string, token: string, challenge: string): Promise<string | null> {
    const esperado = await this.verifyToken();
    return mode === "subscribe" && tokenConfere(token, esperado) ? challenge : null;
  }

  /**
   * Entrada DIRETA (Zapier/Make/qualquer ferramenta que POSTa o lead pronto).
   * Não precisa da Graph API nem de app do Meta — a ferramenta parceira já manda
   * nome/telefone/email. Protegido pelo mesmo Verify Token (colado na aba Integrações).
   */
  async recebeDireto(token: string, body: any): Promise<{ ok: boolean }> {
    if (!tokenConfere(token, await this.verifyToken())) return { ok: false };
    const pega = (...ks: string[]) => {
      for (const k of ks) if (body?.[k]) return String(body[k]);
      return "";
    };
    const phone = pega("phone", "telefone", "phone_number", "celular", "whatsapp").replace(/\D/g, "");
    if (!phone) return { ok: false };
    // Vitrine (imoveis.kayserone.com.br, 12/11): manda o nome do formulário ("Vitrine SWAT — Villa Santé"
    // → fila SWAT + empreendimento) e as respostas (["Renda bruta: ...", "Objetivo: Morar"]).
    const respostas = Array.isArray(body?.respostas)
      ? body.respostas.map((r: any) => String(r ?? "").slice(0, 200)).filter(Boolean).slice(0, 10)
      : [];
    await this.criarLead({
      name: pega("name", "nome", "full_name") || "Contato do formulário",
      phone,
      email: pega("email", "e-mail") || undefined,
      formulario: pega("formulario", "form_name").slice(0, 120) || undefined,
      respostas,
    });
    return { ok: true };
  }

  /**
   * Formulário da vitrine pública (imoveis.kayserone.com.br, 12/11). Sem token (o site é público):
   * só cria lead com nome + telefone válidos, campo-isca vazio e limite por IP no controller.
   * Vai pra SWAT ("Vitrine SWAT - <imóvel>") ou pra fila geral (fila="geral").
   */
  async recebeVitrine(b: any): Promise<{ ok: boolean; erro?: string }> {
    if (b?.site) return { ok: true }; // robô preencheu o campo escondido
    const corta = (v: any, n: number) => String(v ?? "").trim().slice(0, n);
    const nome = corta(b?.nome, 80);
    const phone = String(b?.telefone ?? "").replace(/\D/g, "");
    if (nome.length < 3 || phone.length < 10 || phone.length > 13) return { ok: false, erro: "Confira o nome e o telefone com DDD." };
    const imovel = corta(b?.imovel, 80);
    const respostas = [
      b?.renda && `Renda bruta: ${corta(b.renda, 60)}`,
      b?.objetivo && `Objetivo: ${corta(b.objetivo, 30)}`,
      imovel && `Imóvel de interesse: ${imovel}`,
      `Origem: vitrine imoveis.kayserone.com.br${b?.campanha ? ` (${corta(b.campanha, 80)})` : ""}`,
    ].filter(Boolean) as string[];
    await this.criarLead({
      name: nome,
      phone,
      email: corta(b?.email, 120) || undefined,
      formulario: `${b?.fila === "geral" ? "Vitrine" : "Vitrine SWAT"} - ${imovel || "Geral"}`,
      respostas,
    });
    return { ok: true };
  }

  /** IDs dos formulários permitidos (Configurações → Integrações). Vazio = todos. */
  private async formsPermitidos(): Promise<string[]> {
    const s = await this.settings.get().catch(() => null);
    return (s?.metaFormIds || "").split(",").map((x) => x.trim()).filter(Boolean);
  }

  /** Formulários da Página (pra tela de Configurações marcar quais entram). */
  async listarFormularios(): Promise<{ id: string; name: string; leads: number; status: string; criado?: string }[]> {
    const token = await this.pageToken();
    if (!token) return [];
    const formsDaPagina = async (pageId: string, tk: string) => {
      const { data } = await axios.get(`${GRAPH}/${pageId}/leadgen_forms`, {
        params: { access_token: tk, fields: "id,name,status,leads_count,created_time", limit: 200 },
      });
      return (data?.data ?? []).map((f: any) => ({
        id: f.id,
        name: f.name,
        leads: f.leads_count ?? 0,
        status: f.status,
        criado: f.created_time,
      }));
    };
    try {
      const { data: me } = await axios.get(`${GRAPH}/me`, { params: { access_token: token, fields: "id" } });
      try {
        return await formsDaPagina(me.id, token); // token de PÁGINA: /me é a própria Página
      } catch (err: any) {
        // Token de USUÁRIO (#100 leadgen_forms não existe em User): lista pelas Páginas dele.
        if (err?.response?.data?.error?.code !== 100) throw err;
        const { data: contas } = await axios.get(`${GRAPH}/me/accounts`, {
          params: { access_token: token, fields: "id,access_token", limit: 50 },
        });
        const todas: { id: string; name: string; leads: number; status: string; criado?: string }[] = [];
        for (const p of contas?.data ?? []) {
          todas.push(...(await formsDaPagina(p.id, p.access_token || token).catch(() => [])));
        }
        return todas;
      }
    } catch (err: any) {
      throw new BadRequestException(erroMeta(err));
    }
  }

  /** Evento de leadgen: para cada lead novo, busca os dados e cria no CRM + fila. */
  async handleLeadgen(body: any): Promise<void> {
    const changes: any[] = (body?.entry ?? []).flatMap((e: any) => e?.changes ?? []);
    const permitidos = await this.formsPermitidos();
    for (const ch of changes) {
      if (ch?.field !== "leadgen") continue;
      const leadgenId = ch?.value?.leadgen_id;
      if (!leadgenId) continue;
      // Só os formulários marcados em Configurações (ex.: só o "Ilha stay lead").
      // Formulário com "SWAT" no nome entra sozinho (Rodrigo cria vários; 21/11) — os outros só se marcados.
      try {
        const dados = await this.fetchLead(leadgenId);
        // "SDR" no nome também entra sozinho (Rodrigo 02/12: campanha SDR) → cai na Fila SDR.
        const entraSozinho = /swat/i.test(dados?.formulario || "") || ehFormSdr(dados?.formulario);
        // Confere com o form_id REAL (Graph API): evento sem form_id não fura o filtro.
        if (!entraSozinho && dados?.formId && permitidos.length && !permitidos.includes(dados.formId)) {
          this.logger.log(`Formulário ${dados.formId} fora da lista — lead ${leadgenId} ignorado.`);
          continue;
        }
        if (dados?.phone) await this.criarLead(dados);
      } catch (err) {
        this.logger.warn(`Falha ao processar leadgen ${leadgenId}: ${(err as Error).message}`);
      }
    }
  }

  /** Busca os dados do lead na Graph API. Null se não há token configurado. */
  private async fetchLead(leadgenId: string): Promise<DadosLead | null> {
    const token = await this.pageToken();
    if (!token) {
      this.logger.warn("META_PAGE_ACCESS_TOKEN ausente — não busco o lead do formulário.");
      return null;
    }
    // Nome da campanha/conjunto/anúncio indica o empreendimento ("SWAT Stillo"). Sem permissão
    // de anúncios o Meta recusa esses campos → busca de novo só o básico.
    const pedir = (fields: string) => axios.get(`${GRAPH}/${leadgenId}`, { params: { access_token: token, fields } });
    const { data } = await pedir("field_data,form_id,campaign_name,adset_name,ad_name").catch(() => pedir("field_data,form_id"));
    const dados = this.mapFieldData(data?.field_data ?? []);
    dados.anuncio = [data?.campaign_name, data?.adset_name, data?.ad_name].filter(Boolean).join(" | ") || undefined;
    if (dados.anuncio) dados.respostas = [...(dados.respostas ?? []), `Anúncio: ${dados.anuncio}`];
    if (data?.form_id) dados.formId = String(data.form_id);
    if (data?.form_id) {
      const form = await axios
        .get(`${GRAPH}/${data.form_id}`, { params: { access_token: token, fields: "name" } })
        .catch(() => null);
      dados.formulario = form?.data?.name || undefined;
    }
    return dados;
  }

  /** Mapeia o field_data do Meta (nomes de campo variam) para nome/telefone/email. */
  private mapFieldData(fieldData: Array<{ name: string; values: string[] }>): DadosLead {
    const pega = (chaves: string[]): string => {
      const campo = fieldData.find((f) => chaves.some((k) => f.name?.toLowerCase().includes(k)));
      return campo?.values?.[0] ?? "";
    };
    return {
      name: pega(["full_name", "name", "nome"]) || "Contato do formulário",
      phone: pega(["phone", "telefone", "celular"]).replace(/\D/g, ""),
      email: pega(["email", "e-mail"]) || undefined,
      respostas: respostasFormulario(fieldData),
    };
  }

  /** Cria Lead + Conversa e enfileira. Idempotente por telefone (conversa já com lead = duplicata). */
  private async criarLead(dados: DadosLead, contatarAgora = true): Promise<boolean> {
    dados.phone = telefoneWhatsapp(dados.phone);
    // Já existe lead com esse telefone (planilha, manual, formulário)? Não duplica.
    const tels = variacoesTelefone(dados.phone);
    // Lead que o Diretor EXCLUIU não volta (ex.: teste BINHO voltando pelo "puxar").
    if (await telefoneBloqueado(this.leadsRepo.manager, dados.phone)) {
      this.logger.log(`Formulário: ${dados.phone} foi excluído pelo Diretor — não volta.`);
      return false;
    }
    const existente = await this.leadsRepo.findOne({ where: [{ phone: In(tels) }, { whatsapp: In(tels) }] });
    if (existente) {
      // Já é lead: continua com o dono de origem (Rodrigo 13/12) — só anota que voltou por este formulário.
      const nota = `🔁 Voltou pelo formulário "${dados.formulario || "—"}" em ${new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })}`;
      await this.leadsRepo
        .update(existente.id, { observacoes: [existente.observacoes, nota, ...(dados.respostas ?? [])].filter(Boolean).join("\n") } as any)
        .catch(() => undefined);
      this.logger.log(`Formulário: ${dados.phone} já é lead (${existente.id}) — fica com o dono, anotado.`);
      return false;
    }
    // Só entra no K1 lead que tem WhatsApp (regra do Rodrigo; Evolution fora = deixa entrar).
    const central = await Promise.resolve()
      .then(() => this.conversations.diretorCentralId())
      .catch(() => null);
    if (central) {
      const sem = await numerosSemWhatsapp(
        this.config.get("EVOLUTION_API_URL", "http://localhost:8080"),
        this.config.get("EVOLUTION_API_KEY", ""),
        `user_${central}`,
        [dados.phone]
      );
      if (sem.has(comCodigoBrasil(dados.phone))) {
        this.logger.log(`Formulário: ${dados.phone} não tem WhatsApp — não entra no K1.`);
        return false;
      }
    }
    const conv = await this.conversations.findOrCreateByPhone(dados.phone);
    if (conv.leadId) {
      this.logger.log(`Formulário: ${dados.phone} já tem lead — ignorado (duplicata).`);
      return false;
    }
    // O nome do formulário indica o empreendimento ("Ilha stay lead" → Ilha stay home Resort).
    // Empreendimento: nome do formulário → campanha/conjunto/anúncio do Meta → respostas do formulário.
    // A SWAT usa vários empreendimentos (Rodrigo 20/11): nada fixo — sem pista, fica em branco.
    let imovel: Property | null = null;
    const sdrCampanha = ehFormSdr(dados.formulario);
    const pistas = [dados.formulario, dados.anuncio, ...(dados.respostas ?? [])].filter(Boolean) as string[];
    // Campanha SDR: sem empreendimento fixo (o anúncio é de região, não de um prédio).
    if (pistas.length && !sdrCampanha) {
      const props = await this.leadsRepo.manager.getRepository(Property).find({ where: { active: true } }).catch(() => []);
      for (const p of pistas) if (!imovel) imovel = detectarEmpreendimento(p, props);
    }
    const lead = await this.leadsRepo.save(
      this.leadsRepo.create({
        name: dados.name,
        phone: dados.phone,
        whatsapp: dados.phone,
        email: dados.email,
        origem: "formulario_meta",
        source: "formulario_meta",
        campanha: dados.formulario,
        ...(dados.respostas?.length || sdrCampanha
          ? {
              observacoes: [MARCA_FORMULARIO, sdrCampanha ? `Interesse: ${SDR_INTERESSE}` : "", ...(dados.respostas ?? [])].filter(Boolean).join("\n"),
            }
          : {}),
        ...(imovel ? { propertyId: imovel.id, empreendimento: imovel.name } : {}),
      } as Partial<Lead>) as Lead
    );
    await this.conversations.setLead(conv.id, lead.id, dados.name);
    // Formulário "SWAT" → só a fila SWAT (Rodrigo 11/11).
    const swat = /swat/i.test(dados.formulario || "");
    // Só formulário com "SDR" no nome → Fila SDR (Rodrigo 02/12: "não trata Ilha Stay como SDR, fila diferente").
    // Os outros (ex.: Ilha stay lead) → fila normal do plantão.
    const atribuicao = await this.leadQueue.enqueueLead({ conversationId: conv.id, leadId: lead.id, swat, sdr: !swat && sdrCampanha });
    this.logger.log(`Formulário Meta → lead ${lead.id} (${dados.name}) criado e enfileirado.`);
    // Pedido do Rodrigo: entrou lead do formulário → o Kayser já chama no WhatsApp.
    // Em lote (puxar do Facebook) NÃO dispara aqui: o contatarPendentes manda aos poucos.
    if (contatarAgora) await this.primeiroContato(conv.id, lead, atribuicao);
    return true;
  }

  private sincronizando = false;

  /**
   * Puxa do Facebook os leads dos formulários marcados das últimas `horas` e traz
   * os que faltam pro Kayser (entram na fila). Rede de segurança do webhook:
   * roda sozinho a cada 15 min e pelo botão em Configurações.
   */
  async sincronizar(horas = 72): Promise<{ encontrados: number; novos: number; erro?: string }> {
    if (this.sincronizando) return { encontrados: 0, novos: 0, erro: "Já está puxando, aguarde." };
    this.sincronizando = true;
    let encontrados = 0;
    let novos = 0;
    try {
      const token = await this.pageToken();
      if (!token) return { encontrados, novos, erro: "Token da Página do Meta não configurado." };
      // Marcados + todo formulário ativo com "SWAT" no nome (entra sozinho, 21/11).
      const swat = (await this.listarFormularios().catch(() => []))
        .filter((f) => /swat/i.test(f.name) && f.status === "ACTIVE")
        .map((f) => f.id);
      const forms = [...new Set([...(await this.formsPermitidos()), ...swat])];
      if (!forms.length) return { encontrados, novos, erro: "Nenhum formulário marcado em Configurações." };
      const desde = Math.floor((Date.now() - horas * 3600_000) / 1000);
      for (const formId of forms) {
        const form = await axios
          .get(`${GRAPH}/${formId}`, { params: { access_token: token, fields: "name" } })
          .catch(() => null);
        let url: string | null = `${GRAPH}/${formId}/leads`;
        let params: any = {
          access_token: token,
          fields: "id,created_time,field_data",
          limit: 100,
          filtering: JSON.stringify([{ field: "time_created", operator: "GREATER_THAN", value: desde }]),
        };
        for (let pagina = 0; url && pagina < 10; pagina++) {
          const { data }: any = await axios.get(url, { params });
          for (const l of data?.data ?? []) {
            encontrados++;
            const dados = this.mapFieldData(l.field_data ?? []);
            if (!dados.phone) continue;
            dados.formId = formId;
            dados.formulario = form?.data?.name || undefined;
            try {
              if (await this.criarLead(dados, false)) novos++;
            } catch (err) {
              this.logger.warn(`Sincronizar: falha no lead ${l.id}: ${(err as Error).message}`);
            }
          }
          url = data?.paging?.next ?? null;
          params = undefined; // o "next" já vem com tudo na URL
        }
      }
      if (novos) this.logger.log(`Sincronizar formulários: ${novos} lead(s) novo(s) de ${encontrados}.`);
      return { encontrados, novos };
    } catch (err: any) {
      const msg = erroMeta(err);
      this.logger.warn(`Sincronizar formulários falhou: ${msg}`);
      return { encontrados, novos, erro: String(msg).slice(0, 200) };
    } finally {
      this.sincronizando = false;
    }
  }

  /** Automático: a cada 15 min confere o Facebook (lead não se perde se o webhook falhar). */
  @Cron("*/15 * * * *", { timeZone: "America/Sao_Paulo" })
  async sincronizarAutomatico() {
    if (!(await this.pageToken())) return;
    await this.sincronizar(24);
  }

  /**
   * Automático: WhatsApp voltou (conectado e sem pausa)? Manda a 1ª mensagem pros
   * leads de formulário das últimas 72h que ficaram SEM nenhuma mensagem. Poucos por
   * vez (3 a cada 10 min) pra não ser bloqueado de novo.
   */
  /** leadId → até quando pular (1ª mensagem falhou). Em memória: restart zera, sem problema. */
  private falhouContato = new Map<string, number>();

  @Cron("*/10 * * * *", { timeZone: "America/Sao_Paulo" })
  async contatarPendentes(limite = 3) {
    if (await this.whatsapp.pausado()) return { enviados: 0, motivo: "pausado" };
    const users = this.leadsRepo.manager.getRepository(User);
    const diretor = await users.findOne({ where: { role: UserRole.DIRETOR, empresaId: IsNull() }, order: { createdAt: "ASC" } });
    if (!diretor) return { enviados: 0 };
    if (!(await this.whatsapp.conectado(`user_${diretor.id}`))) return { enviados: 0, motivo: "desconectado" };
    const leads = await this.leadsRepo.find({
      where: { source: "formulario_meta" as any, createdAt: MoreThan(new Date(Date.now() - 72 * 3600_000)) },
      order: { createdAt: "ASC" },
      take: 200,
    });
    const convRepo = this.leadsRepo.manager.getRepository(Conversation);
    const msgRepo = this.leadsRepo.manager.getRepository(Message);
    const filaRepo = this.leadsRepo.manager.getRepository(LeadQueueAssignment);
    let enviados = 0;
    let falhas = 0;
    for (const lead of leads) {
      if (enviados >= limite) break;
      // Falhou há pouco (ex.: número sem WhatsApp)? Pula por 2h — senão esse lead
      // travava a fila e ninguém depois dele recebia a 1ª mensagem (Chico, 30/09).
      if ((this.falhouContato.get(lead.id) ?? 0) > Date.now()) continue;
      const conv = await convRepo.findOne({ where: { leadId: lead.id } });
      if (!conv) continue;
      if ((await msgRepo.count({ where: { conversationId: conv.id } })) > 0) continue;
      const atrib = await filaRepo.findOne({ where: { conversationId: conv.id }, order: { assignedAt: "DESC" } });
      // Lead colocado na mão com um corretor (sem passar pela fila): o corretor é quem chama.
      // O Kayser dizer "posso te mandar fotos" e ficar calado deixava o cliente esperando (Pedro, 01/11).
      if (!atrib && lead.responsavelId && lead.responsavelId !== diretor.id) continue;
      if (enviados > 0) await this.whatsapp.pausaEntreDisparos();
      if (await this.primeiroContato(conv.id, lead, atrib)) {
        enviados++;
        this.falhouContato.delete(lead.id);
      } else {
        this.falhouContato.set(lead.id, Date.now() + 2 * 3600_000);
        // 2 falhas na rodada = o problema é o WhatsApp: tenta de novo na próxima.
        if (++falhas >= 2) break;
      }
    }
    if (enviados) this.logger.log(`WhatsApp de volta: 1ª mensagem enviada a ${enviados} lead(s) pendente(s).`);
    return { enviados };
  }

  /**
   * Chama o cliente do formulário no WhatsApp pelo NÚMERO CENTRAL (instância do Diretor).
   * A conversa fica no número central — a resposta do cliente cai no fluxo normal
   * (Kayser fora do plantão / corretor no plantão). Falha em silêncio (não perde o lead).
   */
  private async primeiroContato(convId: string, lead: Lead, atribuicao: LeadQueueAssignment | null): Promise<boolean> {
    try {
      const users = this.leadsRepo.manager.getRepository(User);
      const diretor = await users.findOne({
        where: { role: UserRole.DIRETOR, empresaId: IsNull() },
        order: { createdAt: "ASC" },
      });
      if (!diretor) return false;
      // Conversa pertence ao número central (responder / avisar corretor pelo número certo).
      const convRepo = this.leadsRepo.manager.getRepository(Conversation);
      const conv = await convRepo.findOne({ where: { id: convId } });
      if (conv && !conv.instanceOwnerId) {
        await convRepo.update(convId, {
          instanceOwnerId: diretor.id,
          ...(conv.assignedToId ? {} : { assignedToId: diretor.id }),
        });
      }
      let corretor: string | null = null;
      if (atribuicao?.status === "pendente" && atribuicao.assignedToId) {
        const u = await users.findOne({ where: { id: atribuicao.assignedToId } });
        corretor = u?.name ? nomeCurto(u.name) : null;
      }
      const s = await this.settings.get();
      if (s.whatsappPausado) {
        this.logger.log(`Formulário: WhatsApp pausado — lead ${lead.id} na fila; 1ª mensagem sai quando voltar.`);
        return false;
      }
      const msg = mensagemFormulario({
        nome: primeiroNome(lead.name),
        empreendimento: lead.empreendimento,
        corretor,
        kayser: !corretor && !!s.aiAutoReply,
        sdr: ehFormSdr(lead.campanha),
        respostas: respostasDasObservacoes(lead.observacoes),
      });
      await this.whatsapp.sendText(`user_${diretor.id}`, lead.phone, msg);
      // isAI=true: é o Kayser/sistema falando — não conta como "humano respondeu".
      await this.conversations.addMessage(convId, msg, "out", true);
      this.logger.log(`Formulário: Kayser chamou o lead ${lead.id} no WhatsApp.`);
      return true;
    } catch (err) {
      this.logger.warn(`Formulário: não consegui chamar o lead ${lead.id} no WhatsApp: ${(err as Error).message}`);
      return false;
    }
  }
}
