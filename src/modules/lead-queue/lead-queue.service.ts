import { BadRequestException, Injectable, Logger, NotFoundException, Inject, forwardRef, Optional } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, LessThan, Like, MoreThan, Repository } from "typeorm";
import { Cron, CronExpression } from "@nestjs/schedule";
import { LeadQueueSettings } from "./lead-queue-settings.entity";
import { LeadQueueAssignment } from "./lead-queue-assignment.entity";
import { Conversation } from "../conversations/conversation.entity";
import { User, UserRole } from "../users/user.entity";
import { Lead, LeadStatus } from "../leads/lead.entity";
import { Appointment, AppointmentStatus, AppointmentType } from "../appointments/appointment.entity";
import { LeadHistory, LeadHistoryType } from "../lead-history/lead-history.entity";
import { Property } from "../properties/property.entity";

/** Marca nas notas do agendamento criado pela IA (fora do plantão). */
export const MARCA_VISITA_IA = "🤖 Agendado pela IA (fora do plantão)";

/** "sáb., 28/09 às 10:00" no horário de Brasília. */
export function formatarVisita(d: Date): string {
  const dia = d.toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo", weekday: "short", day: "2-digit", month: "2-digit" });
  const hora = d.toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });
  return `${dia} às ${hora}`;
}
import { EscalaService } from "../escala/escala.service";
import { PlantaoService, hojeSP } from "../plantao/plantao.service";
import { ConversationsService } from "../conversations/conversations.service";
import { WhatsappService } from "../whatsapp/whatsapp.service";
import { ConfigService } from "@nestjs/config";

/** Fila SWAT: prazo do corretor pro 1º contato (Rodrigo 11/11). */
export const SWAT_SLA_MIN = 15;

/**
 * Fila SDR (Rodrigo 01/12): a IA Kayser atende o lead primeiro e tenta agendar visita no stand;
 * marcou a visita (ou passou este tempo) → vai pro corretor SDR de plantão.
 * ponytail: conta com a IA ligada (aiAutoReply); desligada, o lead só espera esse tempo.
 */
export const IA_SDR_MIN = 30;

/**
 * Posição de quem é o próximo do rodízio: pela PESSOA gravada (proximoId) quando ela
 * ainda está no turno; senão pela posição antiga (pointer). A lista muda com check-in/saída,
 * e só a posição fazia o "Próximo" andar sem lead entregue (Rodrigo 21/11).
 */
export function indiceDoProximo(membros: string[], proximoId: string | null | undefined, pointer: number | null | undefined): number {
  const n = membros.length;
  if (!n) return 0;
  const i = proximoId ? membros.indexOf(proximoId) : -1;
  if (i >= 0) return i;
  return (((pointer ?? 0) % n) + n) % n;
}
export const SWAT_MAX = 16;

/** Filas com grupo próprio escolhido pelo Diretor: SWAT (11/11) e SDR (30/11). Mesmo check-in e prazo de 15 min. */
export type Grupo = "swat" | "sdr";
export const grupoDe = (a: { swat?: boolean | null; sdr?: boolean | null }): Grupo | null => (a.swat ? "swat" : a.sdr ? "sdr" : null);

// Origem paga (anúncio / formulário Meta): o aviso na tela usa frase própria.
const ANUNCIO = ["anuncio", "formulario_meta"];

/** Nome do corretor pro cliente: 1º nome + sobrenome, pulando "de/da/dos..." ("Anita de Alvarenga Silva" → "Anita Alvarenga"). */
export function nomeCurto(nome: string): string {
  const p = nome.trim().split(/\s+/);
  const sobrenome = p.slice(1).find((x) => !/^(de|da|do|das|dos|e)$/i.test(x));
  return [p[0], sobrenome].filter(Boolean).join(" ");
}

@Injectable()
export class LeadQueueService {
  private readonly logger = new Logger(LeadQueueService.name);

  constructor(
    @InjectRepository(LeadQueueSettings)
    private readonly settingsRepo: Repository<LeadQueueSettings>,
    @InjectRepository(LeadQueueAssignment)
    private readonly assignRepo: Repository<LeadQueueAssignment>,
    @InjectRepository(Conversation)
    private readonly convRepo: Repository<Conversation>,
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
    @InjectRepository(Lead)
    private readonly leadsRepo: Repository<Lead>,
    @InjectRepository(Appointment)
    private readonly apptRepo: Repository<Appointment>,
    private readonly escala: EscalaService,
    private readonly conversations: ConversationsService,
    @Inject(forwardRef(() => WhatsappService))
    private readonly whatsapp: WhatsappService,
    private readonly config: ConfigService,
    @Optional() private readonly plantao?: PlantaoService
  ) {}

  /**
   * Dispara e-mail pro CORRETOR só AVISANDO que caiu um lead pra ele — SEM dados do
   * cliente (nome/telefone ficam só no sistema). Usa nome/e-mail do próprio corretor.
   * Best-effort via Resend: sem RESEND_API_KEY, é no-op. Nunca quebra a atribuição.
   */
  async notificarLeadPorEmail(userId: string) {
    try {
      const apiKey = this.config.get<string>("RESEND_API_KEY");
      if (!apiKey || !userId) return;
      const user = await this.usersRepo.findOne({ where: { id: userId } });
      if (!user?.email) return;
      const primeiroNome = (user.name || "").split(" ")[0] || "corretor";
      const from = this.config.get<string>("SUPPORT_FROM", "K1 <onboarding@resend.dev>");
      const html = `
        <div style="font-family:Arial,sans-serif">
          <h2>📥 Você recebeu um novo lead!</h2>
          <p>Olá, ${primeiroNome}! Caiu um novo lead pra você no K1.</p>
          <p>Entre no sistema e atenda o quanto antes — o tempo conta na distribuição da fila.</p>
          <p><a href="https://www.kayserone.com.br/whatsapp">Abrir o K1</a></p>
        </div>`;
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          from,
          to: [user.email],
          subject: "📥 Você recebeu um novo lead — K1",
          html,
        }),
      });
      if (!res.ok) this.logger.warn(`Resend (lead) falhou (${res.status})`);
    } catch (err) {
      this.logger.warn(`Falha ao notificar lead por e-mail: ${(err as Error).message}`);
    }
  }

  /**
   * Avisa o cliente, quando o turno abre e o lead aguardando é distribuído, que
   * agora será atendido pelo especialista X (nome do corretor). Best-effort:
   * registra no histórico e envia pelo número central (instanceOwnerId da conversa).
   */
  private async avisarEspecialistaNoTurno(conversationId: string, userId: string) {
    try {
      const conv = await this.convRepo.findOne({ where: { id: conversationId } });
      if (!conv?.remoteJid || !conv.instanceOwnerId) return;
      const u = await this.usersRepo.findOne({ where: { id: userId } });
      const nome = u?.name ? nomeCurto(u.name) : "um especialista";
      // A IA já marcou visita fora do plantão? Manda o CARTÃO da visita: corretor,
      // data e o stand de vendas onde ele vai receber o cliente.
      const visita = conv.leadId ? await this.visitaIAdoLead(conv.leadId) : null;
      let msg = `Olá! 👋 Você agora será atendido pelo nosso especialista *${nome}*, que já vai falar com você. 🏡`;
      if (visita) {
        const stand = await this.standDaVisita(visita);
        msg = [
          `📋 *Sua visita está marcada!*`,
          ``,
          `👤 Especialista: *${nome}*`,
          `📅 Data: *${formatarVisita(new Date(visita.scheduledAt))}*`,
          stand ? `📍 Stand de vendas${stand.nome ? ` — ${stand.nome}` : ""}: ${stand.endereco}` : "",
          ``,
          `O(a) ${nome.split(" ")[0]} vai te receber no stand de vendas. Qualquer dúvida é só chamar aqui! 🏡`,
        ]
          .filter((l, i, arr) => l !== "" || (arr[i - 1] ?? "") !== "")
          .join("\n");
      }
      await this.conversations.addMessage(conv.id, msg, "out", false).catch(() => {});
      await this.whatsapp.sendText(`user_${conv.instanceOwnerId}`, conv.remoteJid, msg);
    } catch (err) {
      this.logger.warn(`Falha ao avisar especialista no turno: ${(err as Error).message}`);
    }
  }

  /**
   * Atribuir na fila tem que refletir NO LEAD também: antes só a conversa
   * ganhava atendente, e a lista de Leads mostrava "Responsável —" — parecia
   * que a fila não tinha distribuído nada.
   */
  private async atribuir(conversationId: string, leadId: string | undefined, userId: string) {
    await this.convRepo.update(conversationId, { assignedToId: userId });
    if (leadId) await this.leadsRepo.update(leadId, { responsavelId: userId });
    // Visita marcada pela IA fora do plantão vai junto pra agenda do corretor.
    if (leadId) {
      await this.apptRepo
        .update(
          { leadId, status: AppointmentStatus.AGENDADO, scheduledAt: MoreThan(new Date()), notes: Like(`%${MARCA_VISITA_IA}%`) },
          { userId }
        )
        .catch((err) => this.logger.warn(`Falha ao passar visita da IA: ${(err as Error).message}`));
    }
    // Avisa o corretor por e-mail que caiu um lead (sem bloquear a atribuição).
    void this.notificarLeadPorEmail(userId);
  }

  /** Teste do disparo de e-mail: manda o aviso de "novo lead" pro próprio Diretor. */
  async testarEmail(requester: User): Promise<{ ok: boolean; to?: string; motivo?: string }> {
    if (!this.config.get<string>("RESEND_API_KEY")) {
      return { ok: false, motivo: "RESEND_API_KEY não está configurada no Railway — o e-mail está desligado." };
    }
    if (!requester.email) return { ok: false, motivo: "Seu usuário não tem e-mail cadastrado." };
    await this.notificarLeadPorEmail(requester.id);
    return { ok: true, to: requester.email };
  }

  /**
   * Filtra ids mantendo só quem pode atender: ativo + aprovado + CORRETOR.
   * Regra do Rodrigo: gerente pra cima NÃO entra no rodízio, só corretor.
   * Empresa parceira (corretor + empresaId) também fica de fora.
   */
  private async filtrarAtivos(ids: string[]): Promise<string[]> {
    if (!ids || ids.length === 0) return [];
    const users = await this.usersRepo.find({ where: { id: In(ids) } });
    const validos = new Set(
      users
        .filter(
          (u) =>
            u.active !== false &&
            u.approved !== false &&
            u.role === UserRole.CORRETOR &&
            !u.empresaId
        )
        .map((u) => u.id)
    );
    return ids.filter((id) => validos.has(id));
  }

  /** Atendentes de plantão AGORA = turno ativo ∩ usuários válidos. Vazio fora de plantão. */
  private async atendentesDoTurno(now = new Date()): Promise<string[]> {
    const turno = await this.escala.turnoAtivo(now);
    if (!turno) return [];
    // Plantão (check-in GPS, plantão livre, bloqueios) decide quem pode; aqui só
    // garante que é corretor ativo.
    const ids = this.plantao ? await this.plantao.idsDoTurno(turno).catch(() => turno.atendenteIds) : turno.atendenteIds;
    return this.filtrarAtivos(ids);
  }

  /** Grupo (SWAT ou SDR) de plantão AGORA: atendentes do turno que estão na lista do grupo. */
  private async grupoDoTurno(s: LeadQueueSettings, g: Grupo, now = new Date()): Promise<string[]> {
    const lista = ((g === "swat" ? s.swatMemberIds : s.sdrMemberIds) ?? []).filter(Boolean);
    if (!lista.length) return [];
    const doTurno = new Set(await this.atendentesDoTurno(now));
    return lista.filter((id) => doTurno.has(id));
  }
  private swatDoTurno(s: LeadQueueSettings, now = new Date()) {
    return this.grupoDoTurno(s, "swat", now);
  }

  /** Grava quem é o próximo do rodízio do grupo (ponteiro próprio de cada grupo). */
  private async gravarPonteiroGrupo(s: LeadQueueSettings, g: Grupo, membros: string[], pos: number) {
    const p = pos % membros.length;
    const campos = g === "swat" ? { swatPointer: p, swatProximoId: membros[p] } : { sdrPointer: p, sdrProximoId: membros[p] };
    Object.assign(s, campos);
    await this.settingsRepo.update(s.id, campos as any);
  }

  /** Próximo do rodízio do grupo (ponteiro próprio, gravado na hora). */
  private async proximoGrupo(s: LeadQueueSettings, g: Grupo, membros: string[]): Promise<string> {
    const idx = g === "swat" ? indiceDoProximo(membros, s.swatProximoId, s.swatPointer) : indiceDoProximo(membros, s.sdrProximoId, s.sdrPointer);
    await this.gravarPonteiroGrupo(s, g, membros, idx + 1);
    return membros[idx];
  }

  private prazoSwat(): Date {
    return new Date(Date.now() + SWAT_SLA_MIN * 60_000);
  }

  /**
   * Lead qualificado pela IA (pediu visita / informou renda) que ainda está esperando
   * corretor da fila normal → vai pra SWAT. Corretor que já atendeu não perde o lead.
   */
  async promoverSwat(leadId: string): Promise<boolean> {
    const s = await this.getSettings();
    if (!s.enabled || !(s.swatMemberIds ?? []).length) return false;
    const aberta = await this.assignRepo.findOne({
      where: [
        { leadId, status: "pendente" },
        { leadId, status: "aguardando" },
      ],
    });
    // Lead SDR continua SDR (Rodrigo 01/12): a visita marcada só libera pro corretor SDR.
    if (!aberta || aberta.swat || aberta.sdr) return false;
    aberta.status = "expirado";
    await this.assignRepo.save(aberta);
    const nova = await this.enqueueLead({ conversationId: aberta.conversationId, leadId, swat: true });
    this.logger.log(`Lead ${leadId} qualificado pela IA → fila SWAT (${nova?.status}).`);
    return !!nova;
  }

  /** Próximo do rodízio (avança o ponteiro em `s`; caller salva `s`). */
  private proximo(s: LeadQueueSettings, membros: string[]): string {
    const idx = indiceDoProximo(membros, s.proximoId, s.pointer);
    s.pointer = (idx + 1) % membros.length;
    s.proximoId = membros[s.pointer];
    return membros[idx];
  }

  /**
   * Grava SÓ o ponteiro do rodízio. Antes salvava a config inteira (objeto lido lá
   * atrás) e um cron podia regravar o ponteiro velho → "a fila não anda".
   */
  private async salvarPonteiro(s: LeadQueueSettings) {
    await this.settingsRepo.update(s.id, { pointer: s.pointer, proximoId: s.proximoId } as any);
  }

  /** Quem acabou de receber um lead: o próximo do rodízio passa a ser o seguinte a ele. */
  private async avancarDepoisDe(userId: string, membros: string[]) {
    const idx = membros.indexOf(userId);
    if (idx < 0) return;
    const s = await this.getSettings();
    s.pointer = (idx + 1) % membros.length;
    s.proximoId = membros[s.pointer];
    await this.salvarPonteiro(s);
  }

  /**
   * A fila do plantão SÓ anda com lead de anúncio (formulário Meta, anúncio do WhatsApp, vitrine)
   * ou contato novo que chegou sozinho no número central. Repique, planilha do Diretor e dos
   * gestores e cadastro manual NÃO entram (Rodrigo 21/11).
   */
  async leadDeAnuncio(leadId: string): Promise<boolean> {
    const l = await this.leadsRepo.findOne({ where: { id: leadId }, select: ["id", "source"] as any });
    return !!l && ["anuncio", "formulario_meta", "whatsapp"].includes(String(l.source));
  }

  private prazo(s: LeadQueueSettings): Date {
    return new Date(Date.now() + s.slaMinutes * 60_000);
  }

  /** Configuração única da fila (cria o singleton se ainda não existir). */
  async getSettings(): Promise<LeadQueueSettings> {
    let s = await this.settingsRepo.findOne({ where: {} });
    if (!s) {
      s = await this.settingsRepo.save(
        this.settingsRepo.create({ enabled: false, slaMinutes: 5, memberIds: [], pointer: 0 })
      );
    }
    return s;
  }

  async updateSettings(dto: { enabled?: boolean; slaMinutes?: number; memberIds?: string[]; swatMemberIds?: string[]; sdrMemberIds?: string[] }) {
    const s = await this.getSettings();
    if (dto.enabled !== undefined) s.enabled = dto.enabled;
    if (dto.slaMinutes !== undefined) s.slaMinutes = Math.max(1, dto.slaMinutes);
    if (dto.memberIds !== undefined) {
      s.memberIds = dto.memberIds;
      s.pointer = 0;
    }
    if (dto.swatMemberIds !== undefined) {
      // Só corretor ativo, sem repetir, no máximo 16.
      const unicos = [...new Set(dto.swatMemberIds.filter(Boolean))];
      s.swatMemberIds = (await this.filtrarAtivos(unicos)).slice(0, SWAT_MAX);
      s.swatPointer = 0;
    }
    if (dto.sdrMemberIds !== undefined) {
      const unicos = [...new Set(dto.sdrMemberIds.filter(Boolean))];
      s.sdrMemberIds = (await this.filtrarAtivos(unicos)).slice(0, SWAT_MAX);
      s.sdrPointer = 0;
    }
    return this.settingsRepo.save(s);
  }

  /**
   * Enfileira um lead (anúncio ou formulário). Distribui entre os atendentes do
   * turno ativo; se ninguém está de plantão, fica `aguardando` o próximo turno
   * (assignedToId "" = sem dono). Null se a fila estiver desligada.
   */
  async enqueueLead(input: {
    conversationId: string;
    leadId?: string;
    // Lead SWAT: só gira entre os SWAT de plantão; sem nenhum, espera um SWAT (não vai pra fila normal).
    swat?: boolean;
    // Lead SDR (formulário Meta): igual SWAT, entre os SDR. Sem nenhum SDR cadastrado → fila normal.
    sdr?: boolean;
  }): Promise<LeadQueueAssignment | null> {
    const s = await this.getSettings();
    if (!s.enabled) return null;

    // Já tem atribuição em aberto pra esta conversa? Não duplica (várias mensagens
    // do mesmo cliente de anúncio não podem virar vários leads na fila).
    const aberta = await this.assignRepo.findOne({
      where: [
        { conversationId: input.conversationId, status: "pendente" },
        { conversationId: input.conversationId, status: "aguardando" },
      ],
    });
    if (aberta) return aberta;

    // Lead SDR NUNCA cai na fila normal (Rodrigo 30/11): sem SDR de plantão, espera.
    const g: Grupo | null = input.swat ? "swat" : input.sdr ? "sdr" : null;
    if (g) {
      const flags = { swat: g === "swat", sdr: g === "sdr" };
      // Marca o lead: SWAT → Kanban SWAT; SDR → selo 🎧 SDR.
      if (input.leadId) await this.leadsRepo.update(input.leadId, (g === "swat" ? { swat: true } : { sdr: true }) as any);
      // SDR: a IA Kayser atende primeiro (janela IA_SDR_MIN); o liberarAguardando passa pro SDR depois.
      if (g === "sdr") {
        this.logger.log(`Lead SDR ${input.conversationId} → IA Kayser atende primeiro (${IA_SDR_MIN} min).`);
        return this.assignRepo.save(
          this.assignRepo.create({
            conversationId: input.conversationId,
            leadId: input.leadId,
            assignedToId: "",
            dueAt: new Date(),
            status: "aguardando",
            attempts: 0,
            agendadoPara: new Date(Date.now() + IA_SDR_MIN * 60_000),
            ...flags,
          })
        );
      }
      const grupo = await this.grupoDoTurno(s, g);
      if (grupo.length === 0) {
        this.logger.log(`Lead ${g.toUpperCase()} ${input.conversationId} sem ${g.toUpperCase()} de plantão → aguardando.`);
        return this.assignRepo.save(
          this.assignRepo.create({ conversationId: input.conversationId, leadId: input.leadId, assignedToId: "", dueAt: new Date(), status: "aguardando", attempts: 0, ...flags })
        );
      }
      const quem = await this.proximoGrupo(s, g, grupo);
      const salvo = await this.assignRepo.save(
        this.assignRepo.create({ conversationId: input.conversationId, leadId: input.leadId, assignedToId: quem, dueAt: this.prazoSwat(), status: "pendente", attempts: 1, ...flags })
      );
      await this.atribuir(input.conversationId, input.leadId, quem);
      this.logger.log(`Lead ${g.toUpperCase()} ${input.conversationId} atribuído a ${quem}.`);
      return salvo;
    }

    const membros = await this.atendentesDoTurno();
    if (membros.length === 0) {
      this.logger.log(`Lead ${input.conversationId} sem plantão ativo → aguardando próximo turno.`);
      return this.assignRepo.save(
        this.assignRepo.create({
          conversationId: input.conversationId,
          leadId: input.leadId,
          assignedToId: "",
          dueAt: new Date(),
          status: "aguardando",
          attempts: 0,
        })
      );
    }

    const userId = this.proximo(s, membros);
    await this.salvarPonteiro(s);
    const saved = await this.assignRepo.save(
      this.assignRepo.create({
        conversationId: input.conversationId,
        leadId: input.leadId,
        assignedToId: userId,
        dueAt: this.prazo(s),
        status: "pendente",
        attempts: 1,
      })
    );
    await this.atribuir(input.conversationId, input.leadId, userId);
    this.logger.log(`Lead ${input.conversationId} atribuído a ${userId} (plantão).`);
    return saved;
  }

  /**
   * Joga um lead cadastrado MANUALMENTE no rodízio: cria/acha a conversa pelo
   * telefone e enfileira (mesma máquina do anúncio/Meta). Diretor dispara pelo
   * painel do lead. Devolve um status pra UI mostrar o que aconteceu.
   */
  async distribuirLeadManual(
    leadId: string,
    swat = false,
    sdr = false
  ): Promise<{ status: "distribuido" | "aguardando" | "ja_na_fila" | "sem_telefone" | "fila_desligada"; assignedToId?: string }> {
    const lead = await this.leadsRepo.findOne({ where: { id: leadId } });
    if (!lead) throw new NotFoundException("Lead não encontrado.");

    const s = await this.getSettings();
    if (!s.enabled) return { status: "fila_desligada" };

    const phone = (lead.phone || lead.whatsapp || "").replace(/\D/g, "");
    if (!phone) return { status: "sem_telefone" };

    const conv = await this.conversations.findOrCreateByPhone(phone);
    if (!conv.leadId) await this.conversations.setLead(conv.id, lead.id, lead.name);

    // Já tem atribuição em aberto? Não duplica (evita clique repetido / lead de anúncio).
    const aberta = await this.assignRepo.findOne({
      where: [
        { conversationId: conv.id, status: "pendente" },
        { conversationId: conv.id, status: "aguardando" },
      ],
    });
    if (aberta?.status === "pendente") return { status: "ja_na_fila", assignedToId: aberta.assignedToId || undefined };
    // "Aguardando" (ninguém no plantão quando entrou): o Diretor mandou de novo (ex.: pela SWAT,
    // que tem gente de plantão) → refaz, em vez de devolver o "aguardando" antigo (Rodrigo 28/11).
    if (aberta) await this.assignRepo.update(aberta.id, { status: "expirado" } as any);

    const a = await this.enqueueLead({ conversationId: conv.id, leadId: lead.id, swat, sdr });
    if (!a) return { status: "fila_desligada" };
    return {
      status: a.status === "aguardando" ? "aguardando" : "distribuido",
      assignedToId: a.assignedToId || undefined,
    };
  }

  /**
   * Planilha do Diretor → Fila SDR (Rodrigo 30/11): PRIMEIRO a IA Kayser chama (reengajamento,
   * 25/h 9h–22h); quem disser "sim" vai pra Fila SDR (15 min). Aqui só MARCA (viaSdr) os leads da
   * planilha que ainda estão com o Diretor (ou sem dono). `naFila` = quantos a IA ainda vai chamar.
   */
  async planilhaParaSdr(importId: string): Promise<{ naFila: number; marcados: number }> {
    const r: { id: string; chamar: boolean }[] = await this.leadsRepo.query(
      `UPDATE leads l SET "viaSdr" = true, "corujaoLiberado" = false
         FROM leads x LEFT JOIN users u ON u.id::text = x."responsavelId"::text
        WHERE l.id = x.id AND x."importLote" = $1 AND x.status::text NOT IN ('venda_ganha')
          AND (x."responsavelId" IS NULL OR u.role = 'diretor')
        RETURNING l.id, (l."reengajadoEm" IS NULL AND l."naoPerturbe" = false) AS chamar`,
      [importId]
    ).then((x: any) => (Array.isArray(x[0]) ? x[0] : x));
    this.logger.log(`Planilha ${importId} → IA Kayser → Fila SDR: ${r.length} marcado(s).`);
    return { naFila: r.filter((x) => x.chamar).length, marcados: r.length };
  }

  /**
   * Leads escolhidos pelo Diretor (planilha antiga esperando no Corujão) → IA Kayser chama → "sim" → Fila SDR (30/11).
   * Só marca (viaSdr) e tira do repique; quem já foi chamado antes não é chamado de novo.
   */
  async leadsParaSdr(ids: string[]): Promise<{ naFila: number; marcados: number }> {
    const lista = [...new Set(ids.filter(Boolean))].slice(0, 500);
    if (!lista.length) return { naFila: 0, marcados: 0 };
    const r: { id: string; chamar: boolean }[] = await this.leadsRepo.query(
      `UPDATE leads SET "viaSdr" = true, "corujaoLiberado" = false WHERE id::text = ANY($1)
        RETURNING id, ("reengajadoEm" IS NULL AND "naoPerturbe" = false) AS chamar`,
      [lista]
    ).then((x: any) => (Array.isArray(x[0]) ? x[0] : x));
    this.logger.log(`Diretor → IA Kayser → Fila SDR: ${r.length} marcado(s).`);
    return { naFila: r.filter((x) => x.chamar).length, marcados: r.length };
  }

  /**
   * Agenda um lead pra um horário FUTURO: cria/acha a conversa e deixa a atribuição
   * "aguardando" com `agendadoPara`. O cron `liberarAguardando` só a distribui a
   * partir desse horário (e havendo plantão) — cai no rodízio dos corretores da vez.
   */
  async agendarLead(
    leadId: string,
    quando: Date
  ): Promise<{ status: "agendado" | "ja_na_fila" | "sem_telefone" | "fila_desligada" | "horario_invalido"; agendadoPara?: Date }> {
    const lead = await this.leadsRepo.findOne({ where: { id: leadId } });
    if (!lead) throw new NotFoundException("Lead não encontrado.");
    if (!(quando instanceof Date) || isNaN(quando.getTime()) || quando.getTime() <= Date.now()) {
      return { status: "horario_invalido" };
    }

    const s = await this.getSettings();
    if (!s.enabled) return { status: "fila_desligada" };

    const phone = (lead.phone || lead.whatsapp || "").replace(/\D/g, "");
    if (!phone) return { status: "sem_telefone" };

    const conv = await this.conversations.findOrCreateByPhone(phone);
    if (!conv.leadId) await this.conversations.setLead(conv.id, lead.id, lead.name);

    // Já tem atribuição em aberto? Não duplica (clique repetido / lead já na fila).
    const aberta = await this.assignRepo.findOne({
      where: [
        { conversationId: conv.id, status: "pendente" },
        { conversationId: conv.id, status: "aguardando" },
      ],
    });
    if (aberta) return { status: "ja_na_fila" };

    await this.assignRepo.save(
      this.assignRepo.create({
        conversationId: conv.id,
        leadId: lead.id,
        assignedToId: "",
        dueAt: quando,
        agendadoPara: quando,
        status: "aguardando",
        attempts: 0,
      })
    );
    return { status: "agendado", agendadoPara: quando };
  }

  /**
   * Atribuição "morta": conversa marcada "não é lead" (contato pessoal) OU o lead
   * foi excluído. Não deve reatribuir nem reenviar mensagem — senão vira spam
   * (o timer de 15 min ficava reenviando pra amigo/colega). Encerra a atribuição.
   */
  private async assignmentMorto(a: LeadQueueAssignment): Promise<boolean> {
    const conv = await this.convRepo.findOne({ where: { id: a.conversationId } });
    if (!conv || conv.naoLead) return true;
    if (a.leadId) {
      const lead = await this.leadsRepo.findOne({ where: { id: a.leadId } });
      if (!lead) return true;
    }
    return false;
  }

  /** Distribui os leads `aguardando` quando um turno abre. Roda a cada minuto. */
  @Cron(CronExpression.EVERY_MINUTE)
  async liberarAguardando(): Promise<number> {
    const s = await this.getSettings();
    if (!s.enabled) return 0;
    const membros = await this.atendentesDoTurno();
    if (membros.length === 0) return 0;
    const grupos: Record<Grupo, string[]> = { swat: await this.grupoDoTurno(s, "swat"), sdr: await this.grupoDoTurno(s, "sdr") };

    const espera = await this.assignRepo.find({
      where: { status: "aguardando" },
      order: { assignedAt: "ASC" },
    });
    const agora = Date.now();
    let count = 0;
    for (const a of espera) {
      // Lead AGENDADO pra mais tarde (ou SDR ainda com a IA): segura até o horário.
      if (a.agendadoPara && new Date(a.agendadoPara).getTime() > agora) continue;
      // Lead SWAT/SDR só sai pro próprio grupo de plantão; sem nenhum, continua esperando.
      const g = grupoDe(a);
      if (g) {
        const swat = grupos[g];
        if (!swat.length) continue;
        if (await this.assignmentMorto(a)) {
          a.status = "atendido";
          await this.assignRepo.save(a);
          continue;
        }
        const quem = await this.proximoGrupo(s, g, swat);
        Object.assign(a, { status: "pendente", assignedToId: quem, attempts: 1, dueAt: this.prazoSwat() });
        await this.assignRepo.save(a);
        await this.atribuir(a.conversationId, a.leadId, quem);
        await this.avisarEspecialistaNoTurno(a.conversationId, quem);
        count++;
        continue;
      }
      // Conversa pessoal ("não é lead") ou lead excluído → encerra, não distribui.
      if (await this.assignmentMorto(a)) {
        a.status = "atendido";
        await this.assignRepo.save(a);
        continue;
      }
      const userId = this.proximo(s, membros);
      a.status = "pendente";
      a.assignedToId = userId;
      a.attempts = 1;
      a.dueAt = this.prazo(s);
      await this.assignRepo.save(a);
      await this.atribuir(a.conversationId, a.leadId, userId);
      // Turno abriu: avisa o cliente citando o nome do corretor que pegou o lead.
      await this.avisarEspecialistaNoTurno(a.conversationId, userId);
      count++;
    }
    if (count) await this.salvarPonteiro(s);
    if (count) this.logger.log(`Fila: ${count} lead(s) aguardando distribuído(s) no início do turno.`);
    return count;
  }

  /**
   * Stand de vendas da visita: imóvel vinculado ao lead (propertyId) ou pelo nome do
   * empreendimento/local. Usa o "Endereço do stand" do imóvel; vazio = endereço do imóvel.
   */
  private async standDaVisita(visita: Appointment): Promise<{ nome: string; endereco: string } | null> {
    try {
      const props = this.leadsRepo.manager.getRepository(Property);
      const lead = visita.leadId ? await this.leadsRepo.findOne({ where: { id: visita.leadId } }) : null;
      let p: Property | null = lead?.propertyId ? await props.findOne({ where: { id: lead.propertyId } }) : null;
      if (!p) {
        const alvo = (lead?.empreendimento || visita.location || "").toLowerCase().trim();
        if (alvo) {
          const todos = await props.find({ where: { active: true } });
          p = todos.find((x) => alvo.includes((x.name || "").toLowerCase()) || (x.name || "").toLowerCase().includes(alvo)) ?? null;
        }
      }
      if (!p) return visita.location ? { nome: "", endereco: visita.location } : null;
      const endereco =
        p.standAddress?.trim() || [p.address, p.bairro, p.cidade].filter(Boolean).join(", ") || visita.location || "";
      return endereco ? { nome: p.name, endereco } : null;
    } catch {
      return null;
    }
  }

  /** Esta conversa já entrou na fila alguma vez (qualquer status)? Evita reenfileirar. */
  async jaPassouNaFila(conversationId: string): Promise<boolean> {
    return (await this.assignRepo.count({ where: { conversationId } })) > 0;
  }

  /** A conversa está esperando o plantão abrir (ninguém atendendo ainda)? */
  async estaAguardando(conversationId: string): Promise<boolean> {
    return (await this.assignRepo.count({ where: { conversationId, status: "aguardando" } })) > 0;
  }

  /**
   * Cliente veio do botão de WhatsApp da campanha de e-mail (10/12): a IA atende primeiro
   * (vez "aguardando" com agendadoPara = agora + IA_SDR_MIN) e o liberarAguardando entrega
   * pra FILA NORMAL depois — mesmo que o lead já tenha corretor (pedido do Rodrigo).
   */
  async campanhaIaDepoisFila(conversationId: string, leadId: string) {
    // Lead que já tem dono (Rodrigo 13/12): volta pro DONO DE ORIGEM, não vai pra fila.
    if (await this.devolverAoDono(conversationId, leadId)) return;
    if (await this.assignRepo.count({ where: { conversationId, status: "aguardando" } })) return;
    await this.assignRepo.update({ conversationId, status: "pendente" } as any, { status: "expirado" } as any);
    await this.leadsRepo.update(leadId, { sdr: false, swat: false, remarketingEm: new Date() } as any);
    await this.assignRepo.save(
      this.assignRepo.create({
        conversationId,
        leadId,
        assignedToId: "",
        dueAt: new Date(),
        status: "aguardando",
        attempts: 0,
        agendadoPara: new Date(Date.now() + IA_SDR_MIN * 60_000),
      })
    );
    this.logger.log(`Campanha: ${conversationId} → IA atende ${IA_SDR_MIN} min, depois fila normal.`);
  }

  /**
   * Dono de origem (Rodrigo 13/12): lead que já é de um corretor/gestor ativo (não o Diretor) e
   * volta pela campanha (WhatsApp do e-mail, formulário) fica com ELE — a conversa vai pro dono,
   * ganha o selo de remarketing e não entra na fila. Devolve true se tinha dono.
   */
  async devolverAoDono(conversationId: string | null, leadId: string, selo = true): Promise<boolean> {
    const lead = await this.leadsRepo.findOne({ where: { id: leadId } });
    const dono = lead?.responsavelId ? await this.usersRepo.findOne({ where: { id: lead.responsavelId } }) : null;
    if (!lead || !dono || !dono.active || dono.role === UserRole.DIRETOR) return false;
    if (selo) await this.leadsRepo.update(leadId, { remarketingEm: lead.remarketingEm ?? new Date() } as any);
    if (conversationId) await this.convRepo.update(conversationId, { assignedToId: dono.id } as any);
    this.logger.log(`Campanha: lead ${leadId} voltou → fica com o dono de origem ${dono.id}.`);
    return true;
  }

  /**
   * SMS Ano Novo (Rodrigo 27/12), pelo formulário ou pelo WhatsApp: com dono fica com o dono (null);
   * sem dono volta pra fila de origem (SWAT, SDR ou normal). Registra pro painel da campanha.
   */
  async campanhaSms(conversationId: string, leadId: string): Promise<LeadQueueAssignment | null> {
    const comDono = await this.devolverAoDono(conversationId, leadId, false);
    await this.leadsRepo
      .query(`INSERT INTO campanha_sms (chave, tipo) VALUES ($1, $2) ON CONFLICT (chave) DO NOTHING`, [leadId, comDono ? "dono" : "fila"])
      .catch((e) => this.logger.warn(`SMS: não registrou no painel: ${e?.message}`));
    if (comDono) return null;
    const lead = await this.leadsRepo.findOne({ where: { id: leadId } });
    return this.enqueueLead({ conversationId, leadId, swat: !!lead?.swat, sdr: !lead?.swat && !!lead?.sdr });
  }

  /** Lead SDR na vez da IA (Rodrigo 01/12): a IA usa o roteiro de agendar no stand. */
  async iaAtendeSdr(conversationId: string): Promise<boolean> {
    return (await this.assignRepo.count({ where: { conversationId, status: "aguardando", sdr: true } as any })) > 0;
  }

  /**
   * Diretor tira o lead da SDR/SWAT e manda pra fila normal (02/12: leads do Ilha Stay caíram na SDR):
   * encerra a vez aberta (com a IA ou com o SDR), tira o selo e distribui no plantão normal.
   */
  async moverParaFilaNormal(leadId: string, corretorId?: string): Promise<{ status: string; assignedToId?: string }> {
    const lead = await this.leadsRepo.findOne({ where: { id: leadId } });
    if (!lead) throw new NotFoundException("Lead não encontrado.");
    await this.leadsRepo.update(leadId, { sdr: false, swat: false } as any);
    // Já está com um corretor (dono do lead que não é o Diretor, ou o informado): fica com o MESMO
    // corretor (Rodrigo 02/12) — só deixa de ser SDR/SWAT e a vez aberta na fila é encerrada.
    const donoAtual = corretorId || lead.responsavelId;
    const dono = donoAtual ? await this.usersRepo.findOne({ where: { id: donoAtual } }) : null;
    if (dono && dono.role !== UserRole.DIRETOR) {
      await this.assignRepo.update({ leadId, status: In(["pendente", "aguardando"]) } as any, { status: "atendido", sdr: false, swat: false } as any);
      if (lead.responsavelId !== dono.id) {
        await this.leadsRepo.update(leadId, { responsavelId: dono.id } as any);
        await this.convRepo.update({ leadId } as any, { assignedToId: dono.id } as any);
      }
      return { status: "mantido", assignedToId: dono.id };
    }
    // Ainda sem corretor (com a IA / esperando): entra no rodízio normal do plantão.
    await this.assignRepo.update({ leadId, status: "aguardando" } as any, { status: "expirado" } as any);
    return this.distribuirLeadManual(leadId, false, false);
  }

  /** Cliente SDR pediu corretor/simulação (gatilho, 02/12): acaba a vez da IA — o próximo minuto já passa pro SDR. */
  async liberarSdrAgora(conversationId: string): Promise<void> {
    await this.assignRepo.update({ conversationId, status: "aguardando", sdr: true } as any, { agendadoPara: new Date() } as any);
  }

  /** Visita futura marcada pela IA pra este lead (se houver). */
  async visitaIAdoLead(leadId: string): Promise<Appointment | null> {
    return this.apptRepo.findOne({
      where: { leadId, status: AppointmentStatus.AGENDADO, scheduledAt: MoreThan(new Date()), notes: Like(`%${MARCA_VISITA_IA}%`) },
      order: { scheduledAt: "ASC" },
    });
  }

  /**
   * IA atendendo fora do plantão combinou uma visita: grava na Agenda (sem dono
   * ainda — vai pro corretor quando o turno abrir, em atribuir), move o lead pra
   * "Agendamento" e registra no histórico. Não duplica: se já existe, só atualiza a data.
   */
  async agendarVisitaIA(leadId: string, quando: Date, local?: string | null): Promise<Appointment | null> {
    if (isNaN(quando.getTime()) || quando.getTime() <= Date.now()) return null;
    const lead = await this.leadsRepo.findOne({ where: { id: leadId } });
    if (!lead) return null;
    const existente = await this.visitaIAdoLead(leadId);
    if (existente) {
      if (Math.abs(new Date(existente.scheduledAt).getTime() - quando.getTime()) < 60_000) return existente;
      existente.scheduledAt = quando;
      if (local) existente.location = local;
      return this.apptRepo.save(existente);
    }
    const appt = await this.apptRepo.save(
      this.apptRepo.create({
        title: `Visita — ${lead.name}`,
        type: AppointmentType.VISITA,
        status: AppointmentStatus.AGENDADO,
        scheduledAt: quando,
        location: local || lead.empreendimento || undefined,
        notes: `${MARCA_VISITA_IA}. Cliente: ${lead.name} — ${lead.phone || lead.whatsapp || "sem telefone"}`,
        leadId,
        userId: lead.responsavelId || undefined,
      })
    );
    const novoStatus =
      lead.status === LeadStatus.NOVO_LEAD || lead.status === LeadStatus.PRIMEIRO_CONTATO
        ? LeadStatus.AGENDAMENTO
        : lead.status;
    if (novoStatus !== lead.status) await this.leadsRepo.update(leadId, { status: novoStatus });
    await this.leadsRepo.manager
      .getRepository(LeadHistory)
      .save({
        leadId,
        type: LeadHistoryType.SISTEMA,
        description: `IA agendou visita (fora do plantão) para ${formatarVisita(quando)}.`,
        fromStatus: lead.status,
        toStatus: novoStatus,
      } as any)
      .catch(() => {});
    this.logger.log(`IA agendou visita do lead ${leadId} para ${quando.toISOString()}.`);
    // SDR: visita marcada → acaba a vez da IA; o próximo minuto já passa pro corretor SDR (com a visita).
    await this.assignRepo.update({ leadId, status: "aguardando", sdr: true } as any, { agendadoPara: new Date() } as any).catch(() => null);
    // Pediu visita = lead qualificado → fila SWAT (se ainda não tem corretor atendendo).
    await this.promoverSwat(leadId).catch((err) => this.logger.warn(`Falha ao promover SWAT: ${(err as Error).message}`));
    return appt;
  }

  /** Corretor mandou mensagem pro lead: sai do "Novo Lead" pro "Primeiro Contato" e encerra os 15 min (Rodrigo 04/11). */
  async primeiroContatoDoCorretor(leadId: string): Promise<boolean> {
    const r = await this.leadsRepo.update({ id: leadId, status: LeadStatus.NOVO_LEAD }, { status: LeadStatus.PRIMEIRO_CONTATO });
    if (!r.affected) return false;
    await this.assignRepo.update({ leadId, status: "pendente" }, { status: "atendido" });
    await this.leadsRepo.manager
      .getRepository(LeadHistory)
      .save({
        leadId,
        type: LeadHistoryType.MUDANCA_STATUS,
        description: "Corretor mandou mensagem: passou pra Primeiro Contato.",
        fromStatus: LeadStatus.NOVO_LEAD,
        toStatus: LeadStatus.PRIMEIRO_CONTATO,
      } as any)
      .catch(() => {});
    return true;
  }

  /**
   * Cliente que já é de alguém (corretor ativo e já passou do "Novo Lead") e voltou pelo anúncio:
   * NÃO entra no rodízio — fica com o dono (caso Tangarà 08/12: era da Angela, foi pra Amanda).
   * Devolve o id do dono (e garante a conversa com ele) ou null se deve ir pra fila.
   */
  async donoDoCliente(leadId: string, conversationId: string): Promise<string | null> {
    const lead = await this.leadsRepo.findOne({ where: { id: leadId } });
    if (!lead?.responsavelId || lead.status === LeadStatus.NOVO_LEAD || (lead as any).bolsao) return null;
    const dono = await this.usersRepo.findOne({ where: { id: lead.responsavelId } });
    if (!dono?.active) return null;
    await this.convRepo.update(conversationId, { assignedToId: dono.id });
    return dono.id;
  }

  /** Reatribui ao próximo da fila as atribuições pendentes com prazo vencido. */
  @Cron(CronExpression.EVERY_30_SECONDS)
  async reassignExpired(): Promise<number> {
    const expired = await this.assignRepo.find({
      where: { status: "pendente", dueAt: LessThan(new Date()) },
    });
    if (expired.length === 0) return 0;

    const s = await this.getSettings();
    if (!s.enabled) return 0;
    const membrosNormais = await this.atendentesDoTurno();
    const grupos: Record<Grupo, string[]> = { swat: await this.grupoDoTurno(s, "swat"), sdr: await this.grupoDoTurno(s, "sdr") };
    let count = 0;
    for (const a of expired) {
      // SWAT/SDR gira só entre o próprio grupo de plantão (prazo de 15 min); a fila normal, entre todos.
      const g = grupoDe(a);
      const membros = g ? grupos[g] : membrosNormais;
      // Conversa pessoal ("não é lead") ou lead excluído → encerra, NÃO reenvia
      // mensagem nem reatribui (era isso que virava spam de 15 em 15 min).
      if (await this.assignmentMorto(a)) {
        a.status = "atendido";
        await this.assignRepo.save(a);
        continue;
      }
      // Se o corretor JÁ AGIU (moveu do "Novo Lead" p/ Primeiro Contato ou além),
      // o timer encerra e o lead NÃO passa pro próximo — só anda se ficou "Novo Lead".
      if (a.leadId) {
        const lead = await this.leadsRepo.findOne({ where: { id: a.leadId } });
        if (lead && lead.status !== LeadStatus.NOVO_LEAD) {
          a.status = "atendido";
          await this.assignRepo.save(a);
          continue;
        }
      }
      // Turno fechou: volta a aguardar o próximo (não se perde nem gira sozinho).
      if (membros.length === 0) {
        a.status = "aguardando";
        a.assignedToId = "";
        await this.assignRepo.save(a);
        continue;
      }
      a.status = "expirado";
      await this.assignRepo.save(a);

      const cur = membros.indexOf(a.assignedToId);
      const nextIdx = (((cur + 1) % membros.length) + membros.length) % membros.length;
      const nextUser = membros[nextIdx];
      const next = this.assignRepo.create({
        conversationId: a.conversationId,
        leadId: a.leadId,
        assignedToId: nextUser,
        dueAt: g ? this.prazoSwat() : this.prazo(s),
        status: "pendente",
        attempts: a.attempts + 1,
        swat: a.swat,
        sdr: a.sdr,
      });
      await this.assignRepo.save(next);
      await this.atribuir(a.conversationId, a.leadId, nextUser);
      // O lead repassado CONTA como a vez dele: o "Próximo" anda pro seguinte
      // (senão o mesmo corretor recebia o repassado E o próximo lead novo).
      if (g) await this.gravarPonteiroGrupo(s, g, membros, membros.indexOf(nextUser) + 1);
      else await this.avancarDepoisDe(nextUser, membros);
      // Passou pro próximo: o cliente NÃO recebe aviso de troca (Rodrigo 07/11 — via "Anita"
      // e logo depois "agora é o Diego"); o novo corretor se apresenta na conversa.
      count++;
    }
    if (count) this.logger.log(`Fila: ${count} lead(s) reatribuído(s) por SLA (plantão).`);
    return count;
  }

  /** Atribuições pendentes (leadId + prazo) — para o relógio de contagem no card. */
  /** Leads da fila esperando ESTE corretor atender (pro aviso com fogos na tela dele). */
  async getMeusPendentes(userId: string) {
    const rows = await this.assignRepo.find({ where: { status: "pendente", assignedToId: userId }, order: { assignedAt: "DESC" } });
    const ids = rows.map((r) => r.leadId).filter(Boolean) as string[];
    const leads = ids.length ? await this.leadsRepo.find({ where: { id: In(ids) } }) : [];
    const daFila = rows
      .filter((r) => !!r.leadId)
      .map((r) => {
        const l = leads.find((x) => x.id === r.leadId);
        return { id: r.id, leadId: r.leadId, nome: l?.name ?? "Lead", empreendimento: l?.empreendimento ?? null, anuncio: ANUNCIO.includes(l?.source ?? ""), dueAt: r.dueAt as Date | null, transferido: false, swat: !!r.swat, sdr: !!r.sdr };
      });
    // Transferidos pra ele nas últimas 12 h (gestor mandou o lead).
    const transf = await this.leadsRepo.find({
      where: { responsavelId: userId, transferidoEm: MoreThan(new Date(Date.now() - 12 * 3600_000)) } as any,
    });
    const deTransferencia = transf
      .filter((l) => !ids.includes(l.id))
      .map((l) => ({
        id: `t-${l.id}-${new Date((l as any).transferidoEm).getTime()}`,
        leadId: l.id,
        nome: l.name ?? "Lead",
        empreendimento: l.empreendimento ?? null,
        anuncio: ANUNCIO.includes(l.source ?? ""),
        dueAt: null as Date | null,
        transferido: true,
      }));
    return [...daFila, ...deTransferencia];
  }

  /**
   * Vigia o WhatsApp central (Rodrigo 07/11, suspensão de 7 h): caiu → anota a hora; voltou
   * depois de 10+ min fora → os leads de anúncio/formulário/WhatsApp que entraram nesse tempo
   * e continuam em "Novo Lead" voltam pra fila (corretor novo do plantão, 15 min novos).
   */
  @Cron("*/2 * * * *")
  async vigiarWhatsapp(): Promise<number> {
    const central = await this.conversations.diretorCentralId();
    if (!central) return 0;
    const s = await this.getSettings();
    if (!(await this.whatsapp.conectado(`user_${central}`))) {
      if (!s.whatsappCaiuEm) await this.settingsRepo.update(s.id, { whatsappCaiuEm: new Date() } as any);
      return 0;
    }
    if (!s.whatsappCaiuEm) return 0;
    const desde = new Date(s.whatsappCaiuEm);
    await this.settingsRepo.update(s.id, { whatsappCaiuEm: null } as any);
    if (Date.now() - desde.getTime() < 10 * 60_000) return 0; // piscada: não mexe
    const n = await this.recolocarNaFila(desde);
    this.logger.log(`WhatsApp voltou (fora desde ${desde.toISOString()}): ${n} lead(s) recolocado(s) na fila.`);
    return n;
  }

  /**
   * Leads de anúncio/formulário/WhatsApp criados desde `desde` em que o CLIENTE nunca respondeu
   * (até Em atendimento — o corretor move mesmo sem a mensagem ter saído, caso 06/11) → Novo Lead + fila.
   */
  async recolocarNaFila(desde: Date): Promise<number> {
    const leads = await this.leadsRepo.find({
      where: {
        source: In(["anuncio", "whatsapp", "formulario_meta"]),
        status: In([LeadStatus.NOVO_LEAD, LeadStatus.PRIMEIRO_CONTATO, LeadStatus.EM_ATENDIMENTO]),
        createdAt: MoreThan(desde),
      } as any,
    });
    let n = 0;
    for (const l of leads) {
      const conv = await this.convRepo.findOne({ where: { leadId: l.id } });
      if (!conv) continue;
      const respondeu = await this.convRepo
        .query(`SELECT 1 FROM messages WHERE "conversationId" = $1 AND direction = 'in' LIMIT 1`, [conv.id])
        .catch(() => [1]);
      if (respondeu?.length) continue;
      if (l.status !== LeadStatus.NOVO_LEAD) await this.leadsRepo.update(l.id, { status: LeadStatus.NOVO_LEAD });
      // Fecha a atribuição antiga (corretor que não conseguiu falar) e entra de novo no rodízio.
      await this.assignRepo.update({ conversationId: conv.id, status: In(["pendente", "aguardando"]) } as any, { status: "expirado" } as any);
      if (await this.enqueueLead({ conversationId: conv.id, leadId: l.id, swat: !!(l as any).swat, sdr: String(l.source) === "formulario_meta" })) n++;
    }
    return n;
  }

  async getPendentes(): Promise<{ leadId: string; dueAt: Date }[]> {
    const rows = await this.assignRepo.find({ where: { status: "pendente" } });
    return rows
      .filter((r) => !!r.leadId)
      .map((r) => ({ leadId: r.leadId as string, dueAt: r.dueAt }));
  }

  /** Métricas do dia (não expõe conteúdo das conversas). */
  async getBoard() {
    // "Hoje" = desde a meia-noite de Brasília (o servidor roda em UTC: setHours(0) começava às 21h da véspera).
    const since = new Date(`${hojeSP()}T00:00:00-03:00`);
    const list = await this.assignRepo
      .createQueryBuilder("a")
      .where("a.assignedAt >= :since", { since })
      .getMany();
    const metricas = (rows: typeof list) => {
      const recebidos = new Set(rows.map((a) => a.conversationId)).size;
      // Atendidos = leads DISTINTOS que foram atendidos (não conta reatribuição 2x).
      const atendidos = new Set(rows.filter((a) => a.status === "atendido").map((a) => a.conversationId)).size;
      const expirados = new Set(rows.filter((a) => a.status === "expirado").map((a) => a.conversationId)).size;
      // Por corretor: quantos leads REAIS (distintos) cada um ATENDEU.
      const atendidoSets: Record<string, Set<string>> = {};
      for (const a of rows) {
        if (a.status !== "atendido") continue;
        // Sem corretor = a IA atendeu (janela da IA na Fila SDR) → aparece como "ia".
        (atendidoSets[a.assignedToId || "ia"] ??= new Set()).add(a.conversationId);
      }
      const porCargo: Record<string, number> = {};
      for (const [id, set] of Object.entries(atendidoSets)) porCargo[id] = set.size;
      return { recebidos, atendidos, expirados, porCargo };
    };
    // Leads segurados esperando abrir o turno (não limita por dia — persistem até distribuir).
    const aguardando = await this.assignRepo.count({ where: { status: "aguardando" } });
    // Fila normal e Fila SWAT contadas separadas (Rodrigo 22/11).
    // Leads REAIS, sem passagens (Rodrigo 10/12): cada cliente conta 1x, só na fila onde TERMINOU
    // (ex.: SDR → fila normal conta só na normal). Assim a soma das filas fecha com o Painel.
    const filaDe = (a: LeadQueueAssignment) => (a.swat ? "swat" : a.sdr ? "sdr" : "normal");
    const chave = (a: LeadQueueAssignment) => a.leadId || a.conversationId;
    const ondeTerminou = new Map<string, string>();
    for (const a of [...list].sort((x, y) => +new Date(x.assignedAt) - +new Date(y.assignedAt))) ondeTerminou.set(chave(a), filaDe(a));
    const daFila = (f: string) => list.filter((a) => filaDe(a) === f && ondeTerminou.get(chave(a)) === f);
    return {
      ...metricas(daFila("normal")),
      leadsReais: ondeTerminou.size,
      aguardando,
      swat: metricas(daFila("swat")),
      sdr: metricas(daFila("sdr")),
    };
  }

  /**
   * Ordem da fila AGORA (todos os cargos veem): corretores de plantão na ordem do
   * rodízio + quem é o próximo (ponteiro). Sem dados sensíveis. Também traz quantos
   * leads estão aguardando o turno abrir.
   */
  async getOrdem(user?: User): Promise<{
    turnoAtivo: boolean;
    ordem: { userId: string; nome: string; proximo: boolean }[];
    aguardando: number;
    aguardandoLeads: { nome: string; phone: string; agendadoPara?: Date }[];
    swat: { userId: string; nome: string; proximo: boolean }[];
    swatEsperando: number;
    sdr: { userId: string; nome: string; proximo: boolean }[];
    sdrEsperando: number;
  }> {
    const membros = await this.atendentesDoTurno(); // já na ordem do rodízio (escala)
    const s = await this.getSettings();

    // Leads segurados esperando abrir o turno — com nome, pra conferência.
    const espera = await this.assignRepo.find({ where: { status: "aguardando" }, order: { assignedAt: "ASC" } });
    const leadIds = espera.map((a) => a.leadId).filter((x): x is string => !!x);
    const leads = leadIds.length ? await this.leadsRepo.find({ where: { id: In(leadIds) } }) : [];
    const leadById = new Map(leads.map((l) => [l.id, l]));
    // Fila de espera (leads aguardando o turno) é só do Diretor — os cargos não veem nada dela.
    const isDiretor = user?.role === UserRole.DIRETOR;
    const aguardandoLeads = !isDiretor
      ? []
      : espera.map((a) => {
          const l = a.leadId ? leadById.get(a.leadId) : undefined;
          return {
            nome: l?.name ?? "Contato",
            phone: (l?.phone || l?.whatsapp || "") as string,
            ...(a.agendadoPara ? { agendadoPara: a.agendadoPara } : {}),
          };
        });
    const aguardando = isDiretor ? espera.length : 0;

    const swatEsperando = isDiretor ? espera.filter((a) => a.swat).length : 0;
    const sdrEsperando = isDiretor ? espera.filter((a) => a.sdr).length : 0;
    if (membros.length === 0) return { turnoAtivo: false, ordem: [], aguardando, aguardandoLeads, swat: [], swatEsperando, sdr: [], sdrEsperando };

    const users = await this.usersRepo.find({ where: { id: In(membros) } });
    const nomePorId = new Map(users.map((u) => [u.id, u.name]));
    const nextIdx = indiceDoProximo(membros, s.proximoId, s.pointer);
    // Fixa a PESSOA que é a próxima (se ainda não estava gravada ou saiu do turno): daqui pra
    // frente quem entra ou sai da lista não muda a vez dela.
    if (!s.proximoId || !membros.includes(s.proximoId)) {
      await this.settingsRepo.update(s.id, { proximoId: membros[nextIdx], pointer: nextIdx } as any).catch(() => null);
    }
    const ordem = membros.map((id, i) => ({
      userId: id,
      nome: nomePorId.get(id) ?? "—",
      proximo: i === nextIdx,
    }));
    // SWAT de plantão agora, na ordem do rodízio SWAT.
    const swatIds = await this.swatDoTurno(s);
    const swatNext = swatIds.length ? indiceDoProximo(swatIds, s.swatProximoId, s.swatPointer) : -1;
    const swat = swatIds.map((id, i) => ({ userId: id, nome: nomePorId.get(id) ?? "—", proximo: i === swatNext }));
    // SDR de plantão agora, na ordem do rodízio SDR.
    const sdrIds = await this.grupoDoTurno(s, "sdr");
    const sdrNext = sdrIds.length ? indiceDoProximo(sdrIds, s.sdrProximoId, s.sdrPointer) : -1;
    const sdr = sdrIds.map((id, i) => ({ userId: id, nome: nomePorId.get(id) ?? "—", proximo: i === sdrNext }));
    return { turnoAtivo: true, ordem, aguardando, aguardandoLeads, swat, swatEsperando, sdr, sdrEsperando };
  }
}
