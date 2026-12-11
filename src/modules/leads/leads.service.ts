import { Injectable, Logger, NotFoundException, ForbiddenException, ConflictException, BadRequestException } from "@nestjs/common";
import { randomUUID } from "crypto";
import { detectarEmpreendimento } from "../knowledge/knowledge.service";
import { bloquearTelefones, desbloquearTelefones } from "./bloqueio";
import { InjectRepository } from "@nestjs/typeorm";
import { ConfigService } from "@nestjs/config";
import { Repository, Like, In, FindOptionsWhere, MoreThan, IsNull } from "typeorm";
import { Appointment, AppointmentStatus } from "../appointments/appointment.entity";
import * as XLSX from "xlsx";
import { Lead, LeadStatus, LeadSource } from "./lead.entity";
import { Conversation } from "../conversations/conversation.entity";
import { LeadQueueAssignment } from "../lead-queue/lead-queue-assignment.entity";
import { CreateLeadDto } from "./dto/create-lead.dto";
import { UpdateLeadDto } from "./dto/update-lead.dto";
import { User, UserRole } from "../users/user.entity";

// Mesmo critério do ehGestor do Kanban (não importa de lá: kanban.service já importa este arquivo).
const ehGestor = (u?: User | null) =>
  !!u && [UserRole.DIRETOR, UserRole.SUPERINTENDENTE, UserRole.GERENTE_GERAL, UserRole.GERENTE].includes(u.role);
import { UsersService } from "../users/users.service";
import { LeadHistoryService } from "../lead-history/lead-history.service";
import { LeadHistoryType } from "../lead-history/lead-history.entity";
import { exigirMotivoPerda, zeraContagemNaEtapa } from "./followup-regras";
import { checarZipBomba } from "../../common/zip-guard";
import { numerosSemWhatsapp } from "../../common/whatsapp-numeros";
import { comCodigoBrasil } from "../../common/telefone";
import { consertaAcento } from "../../common/acento";

/** Cabeçalho normalizado: minúsculo, sem acento, só letras/números ("Nome Completo" → "nomecompleto"). */
function normCab(h: any): string {
  return String(h ?? "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]/g, "");
}

/** Qual campo do lead cada cabeçalho representa (aceita os nomes mais comuns de planilha). */
export function campoDoCabecalho(h: any): keyof CreateLeadDto | null {
  const c = normCab(h);
  if (!c) return null;
  // Ranking do cliente (Diamante/Ouro/Prata/Bronze/Aço…) e CPF (pra consulta de crédito).
  if (/^(ranking|classificacao)/.test(c)) return "ranking";
  if (/^cpf/.test(c)) return "cpf";
  if (/^(whatsapp|whats|zap|wpp)/.test(c)) return "whatsapp";
  if (/(telefone|celular|fone|^tel|phone|contato|numero|^cel)/.test(c)) return "phone";
  if (/(email|mail)/.test(c)) return "email";
  if (/^(nome|cliente|name|fullname|lead|nomedo|nomecliente)/.test(c)) return "name";
  if (/(empreendimento|imovel|produto)/.test(c)) return "empreendimento";
  if (/^origem/.test(c)) return "origem";
  if (/^campanha/.test(c)) return "campanha";
  // Cidade NÃO entra: nas planilhas do Rodrigo essa coluna vem com lixo ("Força de vendas", "Automação").
  if (/^renda/.test(c)) return "renda";
  if (/^fgts/.test(c)) return "fgts";
  if (/^entrada/.test(c)) return "entrada";
  if (/^(obs|observa)/.test(c)) return "observacoes";
  return null;
}

/** "isaac" / "time isaac" / "TIME  Isaac" → "Time Isaac". Vazio → "". */
export function nomeDoTime(t?: string | null): string {
  const limpo = String(t ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (!limpo) return "";
  const semPrefixo = limpo.replace(/^time(\s+|$)/i, "").trim();
  if (!semPrefixo) return "";
  // Origem que não é time: Corujão (repique) fica com o nome próprio.
  if (/^coruj[aã]o$/i.test(semPrefixo)) return "Corujão";
  const cap = semPrefixo.replace(/(^|\s)(\p{L})/gu, (_m, esp: string, l: string) => esp + l.toUpperCase());
  return `Time ${cap}`;
}

@Injectable()
export class LeadsService {
  private readonly logger = new Logger(LeadsService.name);

  constructor(
    @InjectRepository(Lead)
    private readonly leadsRepo: Repository<Lead>,
    @InjectRepository(Conversation)
    private readonly convRepo: Repository<Conversation>,
    @InjectRepository(LeadQueueAssignment)
    private readonly assignRepo: Repository<LeadQueueAssignment>,
    private readonly history: LeadHistoryService,
    private readonly users: UsersService,
    private readonly config: ConfigService
  ) {}

  async findHistory(leadId: string, user?: User) {
    // Valida o escopo do lead antes de devolver a timeline (evita IDOR por id).
    await this.findOne(leadId, user);
    return this.history.findByLead(leadId);
  }

  /** Apaga item do histórico (ou tudo, sem historyId). Só Diretor — guard no controller. */
  async removeHistory(leadId: string, user: User, historyId?: string) {
    await this.findOne(leadId, user);
    const r = await this.history.remove(leadId, historyId);
    if (historyId && r.removidos === 0) throw new NotFoundException("Item do histórico não encontrado.");
    return r;
  }

  async findAll(params: {
    status?: string;
    responsavelId?: string;
    equipeDe?: string;
    search?: string;
    page?: number;
    limit?: number;
    user: User;
  }) {
    const { status, responsavelId, equipeDe, search, user } = params;
    // Query sem page/limit chega como NaN (transform do ValidationPipe) → dava 500.
    const page = Math.max(1, Math.floor(Number(params.page)) || 1);
    const limit = Math.max(1, Math.floor(Number(params.limit)) || 50);

    const where: FindOptionsWhere<Lead> = {};

    // Escopo por hierarquia: cada gestor vê apenas a sua equipe (descendentes);
    // Diretor (scope null) vê tudo; Corretor vê apenas os próprios leads.
    const scopeIds = await this.users.getScopeIds(user);
    if (scopeIds !== null) {
      // Se um responsável específico foi pedido e está dentro do escopo, filtra por ele;
      // senão, restringe a toda a equipe do usuário.
      if (responsavelId && scopeIds.includes(responsavelId)) {
        where.responsavelId = responsavelId;
      } else {
        where.responsavelId = In(scopeIds);
      }
    } else if (responsavelId) {
      where.responsavelId = responsavelId;
    }
    // "Equipe de X" (transferência em massa): o gestor + todos abaixo dele, sempre dentro do escopo.
    if (equipeDe) {
      const time = await this.users.getDescendantIds(equipeDe);
      where.responsavelId = In(scopeIds === null ? time : time.filter((id) => scopeIds.includes(id)));
    }

    if (status) where.status = status as LeadStatus;

    const [leads, total] = await this.leadsRepo.findAndCount({
      where: search
        ? [
            { ...where, name: Like(`%${search}%`) },
            { ...where, phone: Like(`%${search}%`) },
            { ...where, email: Like(`%${search}%`) },
          ]
        : where,
      // `responsavel.manager` = gestor do responsável (para mostrar a equipe ao lado).
      relations: ["responsavel", "responsavel.manager"],
      order: { createdAt: "DESC" },
      skip: (page - 1) * limit,
      take: limit,
    });

    // Nunca vazar o hash de senha do responsável nem do gestor.
    for (const l of leads) {
      if (l.responsavel) {
        delete (l.responsavel as any).passwordHash;
        if ((l.responsavel as any).manager) delete (l.responsavel as any).manager.passwordHash;
      }
    }

    return {
      data: leads,
      total,
      page,
      pages: Math.ceil(total / limit),
    };
  }

  async findOne(id: string, user?: User) {
    const lead = await this.leadsRepo.findOne({ where: { id }, relations: ["responsavel"] });
    if (!lead) throw new NotFoundException("Lead não encontrado.");
    await this.assertScope(lead, user);
    return lead;
  }

  /** Garante que o usuário só acessa leads da sua equipe (Diretor acessa tudo). */
  private async assertScope(lead: Lead, user?: User) {
    if (!user) return; // chamada interna sem contexto de usuário
    const scopeIds = await this.users.getScopeIds(user);
    if (scopeIds === null) return; // Diretor vê tudo
    if (!lead.responsavelId || !scopeIds.includes(lead.responsavelId)) {
      throw new ForbiddenException("Você não tem acesso a este lead.");
    }
  }

  /** Só dígitos, pra comparar telefone independente de formatação/máscara. */
  private soDigitos(v?: string | null): string {
    return (v || "").replace(/\D/g, "");
  }

  /**
   * Barra cadastro de lead DUPLICADO (mesmo telefone). Se já existe, avisa quem
   * tentou (mensagem), registra no histórico do lead existente e avisa o corretor
   * responsável + o gerente dele por e-mail (best-effort). Só vale no cadastro
   * MANUAL — os fluxos automáticos (anúncio/WhatsApp) passam source próprio.
   */
  private async assertNaoDuplicado(dto: CreateLeadDto) {
    const digits = this.soDigitos(dto.phone) || this.soDigitos(dto.whatsapp);
    if (!digits) return;
    // Casa pelos últimos 8 dígitos (portável Postgres/sqlite) e confirma no JS.
    const tail = digits.slice(-8);
    const candidatos = await this.leadsRepo.find({
      where: [{ phone: Like(`%${tail}`) }, { whatsapp: Like(`%${tail}`) }],
      relations: ["responsavel", "responsavel.manager"],
    });
    const dup = candidatos.find(
      (c) => this.soDigitos(c.phone) === digits || this.soDigitos(c.whatsapp) === digits
    );
    if (!dup) return;

    const dono = dup.responsavel?.name || "sem responsável";
    await this.avisarDuplicidade(dup).catch(() => {});
    throw new ConflictException(
      `Já existe um lead com esse telefone: "${dup.name}" — responsável: ${dono}. Não foi cadastrado de novo.`
    );
  }

  /** Registra no histórico do lead existente e avisa corretor + gerente por e-mail. */
  private async avisarDuplicidade(dup: Lead) {
    await this.history
      .log({
        leadId: dup.id,
        type: LeadHistoryType.SISTEMA,
        description: "Tentativa de cadastrar este cliente de novo (telefone já existe). Cadastro bloqueado.",
      })
      .catch(() => {});

    const destinos = [dup.responsavel?.email, dup.responsavel?.manager?.email].filter(
      (e): e is string => !!e
    );
    const apiKey = this.config.get<string>("RESEND_API_KEY");
    if (!apiKey || destinos.length === 0) return;
    const from = this.config.get<string>("SUPPORT_FROM", "K1 <onboarding@resend.dev>");
    const html = `
      <div style="font-family:Arial,sans-serif">
        <h2>⚠️ Cliente já cadastrado</h2>
        <p>Alguém tentou cadastrar de novo um cliente que já está no K1:</p>
        <p><b>${dup.name}</b>${dup.phone ? ` — ${dup.phone}` : ""}</p>
        <p>Responsável atual: <b>${dup.responsavel?.name || "—"}</b>. O cadastro duplicado foi bloqueado.</p>
        <p><a href="https://www.kayserone.com.br/leads">Abrir no K1</a></p>
      </div>`;
    await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: destinos,
        subject: "⚠️ Cliente já cadastrado — K1",
        html,
      }),
    }).then((r) => {
      if (!r.ok) this.logger.warn(`Resend (duplicidade) falhou (${r.status})`);
    });
  }

  async create(dto: CreateLeadDto, user: User, source: LeadSource = LeadSource.MANUAL) {
    // Diretor pode marcar a origem paga no cadastro (Formulário Meta / anúncio) — conta no tráfego.
    const sourcePedido = dto.source;
    delete (dto as any).source;
    // Só o cadastro manual barra duplicado — anúncio/WhatsApp entram por source próprio.
    if (source === LeadSource.MANUAL) await this.assertNaoDuplicado(dto);
    // Só entra no K1 lead que tem WhatsApp (regra do Rodrigo; Evolution fora = deixa entrar).
    if (source === LeadSource.MANUAL) {
      const tel = String(dto.whatsapp || dto.phone || "").replace(/\D/g, "");
      if ((await this.numerosSemWhatsapp([tel])).has(comCodigoBrasil(tel))) {
        throw new BadRequestException("Esse número não tem WhatsApp — o lead não entra no K1. Confira o telefone com DDD.");
      }
    }
    // Cargo abaixo do Diretor cadastra COM o time de origem (ex.: "Time Isaac"):
    // não mistura com lead de anúncio nem com os do Diretor, e não conta no painel.
    if (source === LeadSource.MANUAL && user.role !== UserRole.DIRETOR) {
      const time = nomeDoTime(dto.origem);
      if (!time) throw new BadRequestException("Informe o time de origem do lead (ex.: Time Isaac).");
      dto = { ...dto, origem: time };
      source = LeadSource.TIME;
    }
    // Responsável escolhido tem que ser da equipe de quem cadastra (Diretor = qualquer um).
    if (dto.responsavelId) {
      const scopeIds = await this.users.getScopeIds(user);
      if (scopeIds !== null && !scopeIds.includes(dto.responsavelId)) {
        throw new ForbiddenException("Você só pode atribuir o lead a alguém da sua equipe.");
      }
    }
    if (source === LeadSource.MANUAL && user.role === UserRole.DIRETOR && (sourcePedido === "formulario_meta" || sourcePedido === "anuncio")) {
      source = sourcePedido as LeadSource;
    }
    const lead = this.leadsRepo.create({
      ...dto,
      source,
      // Cargo que cadastra fica responsável (antes só o Corretor: lead de gerente
      // ficava sem dono e sumia da tela dele). Diretor deixa livre pra distribuir.
      responsavelId: dto.responsavelId || (user.role === UserRole.DIRETOR ? undefined : user.id),
    });
    const saved = await this.leadsRepo.save(lead);
    await this.history.log({
      leadId: saved.id,
      type: LeadHistoryType.CRIACAO,
      description: `Lead criado por ${user.name}.`,
      userId: user.id,
    });
    return saved;
  }

  async update(id: string, dto: UpdateLeadDto, user?: User) {
    const lead = await this.findOne(id, user);
    // Origem PAGA (anúncio/formulário Meta) mexe no Custo por Lead — só o Diretor
    // marca. Corretor/gerente pode marcar origem NÃO-paga (ex.: "Time X" = manual)
    // pra identificar o time, MAS não pode criar nem TIRAR uma origem paga (não
    // rebaixa um lead de anúncio pra manual e some do custo).
    const SOURCE_PAGO = ["anuncio", "formulario_meta"];
    if (dto.source !== undefined && user && user.role !== UserRole.DIRETOR) {
      if (SOURCE_PAGO.includes(dto.source) || SOURCE_PAGO.includes(lead.source)) {
        delete (dto as any).source;
      }
    }
    // Reatribuição só dentro da equipe do usuário.
    if (dto.responsavelId && user) {
      const scopeIds = await this.users.getScopeIds(user);
      if (scopeIds !== null && !scopeIds.includes(dto.responsavelId)) {
        throw new ForbiddenException("Você só pode atribuir o lead a alguém da sua equipe.");
      }
    }
    if (dto.status !== undefined && dto.status !== lead.status) await this.checarColunaGestores(dto.status, user);
    const motivoPerda = exigirMotivoPerda(lead.status, dto.status, dto.perdaMotivo, user);
    delete (dto as any).perdaMotivo;
    const prevResponsavelId = lead.responsavelId ?? null;
    const prevStatus = lead.status;
    Object.assign(lead, dto);
    // Entrou em agendamento / visita realizada / venda ganha: zera os dias sem contato.
    if (lead.status !== prevStatus && zeraContagemNaEtapa(lead.status)) lead.lastContactAt = new Date();
    // GOTCHA TypeORM: o lead vem de findOne com a relação `responsavel` carregada
    // (o usuário ANTIGO). No save(), a relação vence o FK e regravaria o antigo —
    // a transferência "funcionava" na resposta mas não persistia. Soltar a relação
    // faz valer o responsavelId novo.
    if (dto.responsavelId !== undefined) {
      (lead as any).responsavel = undefined;
    }
    const saved = await this.leadsRepo.save(lead);

    // Sincroniza o atendente da conversa vinculada quando o responsável do lead
    // muda (transferir o lead move a conversa junto). Escreve direto no repo da
    // conversa — não chama ConversationsService, então não há loop.
    if (dto.responsavelId !== undefined) {
      const newResponsavelId = saved.responsavelId ?? null;
      if (newResponsavelId !== prevResponsavelId) {
        await this.convRepo.update({ leadId: saved.id }, { assignedToId: newResponsavelId });
        // Mandado por outra pessoa → aviso "chegou lead" na tela de quem recebeu.
        if (newResponsavelId && user && newResponsavelId !== user.id) {
          await this.leadsRepo
            .update(saved.id, { transferidoEm: new Date(), transferidoPorId: user.id } as any)
            .catch(() => {});
        }
      }
    }
    if (saved.status === LeadStatus.VENDA_PERDIDA && prevStatus !== LeadStatus.VENDA_PERDIDA) {
      await this.arquivarSemInteresse(saved, user, motivoPerda, prevResponsavelId);
    }
    return saved;
  }

  /**
   * Transferência em massa (Rodrigo 23/10): Diretor manda qualquer lead pra qualquer um;
   * gestor só leads do time e só pra alguém do time; corretor não transfere.
   */
  async transferirEmMassa(leadIds: string[], responsavelId: string, user: User) {
    if (user.role === UserRole.CORRETOR) throw new ForbiddenException("Corretor não transfere leads.");
    const ids = [...new Set(leadIds)].slice(0, 500);
    if (!ids.length) throw new BadRequestException("Selecione pelo menos um lead.");
    const scopeIds = await this.users.getScopeIds(user);
    if (scopeIds !== null && !scopeIds.includes(responsavelId)) {
      throw new ForbiddenException("Você só pode transferir para alguém da sua equipe.");
    }
    const destino = await this.leadsRepo.manager.getRepository(User).findOne({ where: { id: responsavelId } });
    if (!destino || destino.active === false) throw new BadRequestException("Escolha alguém ativo para receber os leads.");

    const leads = await this.leadsRepo.find({ where: { id: In(ids) } });
    if (scopeIds !== null && leads.some((l) => !l.responsavelId || !scopeIds.includes(l.responsavelId))) {
      throw new ForbiddenException("Tem lead fora da sua equipe na seleção.");
    }
    const mover = leads.filter((l) => l.responsavelId !== responsavelId);
    if (!mover.length) return { transferidos: 0 };
    const moverIds = mover.map((l) => l.id);
    // Update direto (sem save de entidade com relação carregada — ver GOTCHA do update()).
    await this.leadsRepo.update({ id: In(moverIds) }, {
      responsavelId,
      ...(responsavelId !== user.id ? { transferidoEm: new Date(), transferidoPorId: user.id } : {}),
    } as any);
    await this.convRepo.update({ leadId: In(moverIds) }, { assignedToId: responsavelId });
    const nomes = new Map(
      (await this.leadsRepo.manager.getRepository(User).find({ where: { id: In(mover.map((l) => l.responsavelId).filter(Boolean)) } }))
        .map((u) => [u.id, u.name])
    );
    for (const l of mover) {
      await this.history.log({
        leadId: l.id,
        type: LeadHistoryType.SISTEMA,
        description: `Transferido de ${nomes.get(l.responsavelId) ?? "sem responsável"} para ${destino.name} por ${user.name} (em massa).`,
        userId: user.id,
      });
    }
    return { transferidos: mover.length };
  }

  async updateStatus(id: string, status: string, order?: number, user?: User, motivo?: string) {
    const lead = await this.findOne(id, user);
    const fromStatus = lead.status;
    if (status !== fromStatus) await this.checarColunaGestores(status, user);
    const motivoPerda = exigirMotivoPerda(fromStatus, status, motivo, user);
    const corretorAntes = lead.responsavelId ?? null;
    lead.status = status as LeadStatus;
    if (order !== undefined) lead.kanbanOrder = order;
    // Entrou em agendamento / visita realizada / venda ganha: zera os dias sem contato.
    if (status !== fromStatus && zeraContagemNaEtapa(status)) lead.lastContactAt = new Date();
    // Ao fechar a venda, grava a DATA (só se ainda não tiver — não sobrescreve edição).
    if (lead.status === LeadStatus.VENDA_GANHA && !lead.dataVenda) {
      lead.dataVenda = new Date().toISOString().slice(0, 10);
    }
    const saved = await this.leadsRepo.save(lead);
    if (fromStatus !== saved.status) {
      await this.history.log({
        leadId: saved.id,
        type: LeadHistoryType.MUDANCA_STATUS,
        description: `Status alterado de "${fromStatus}" para "${saved.status}".`,
        fromStatus,
        toStatus: saved.status,
        userId: user?.id,
      });
      // Saiu de "Novo Lead" (ex.: foi pra Primeiro Contato) = corretor atendeu:
      // encerra a atribuição pendente NA HORA (para o relógio do card e não repassa).
      if (saved.status !== LeadStatus.NOVO_LEAD) {
        await this.assignRepo
          .update({ leadId: saved.id, status: "pendente" }, { status: "atendido" })
          .catch(() => {});
      }
      if (saved.status === LeadStatus.VENDA_PERDIDA) await this.arquivarSemInteresse(saved, user, motivoPerda, corretorAntes);
    }
    return saved;
  }

  /**
   * "Cliente sem interesse" (venda_perdida): o lead volta pro Diretor como
   * responsável (sai da carteira do corretor) e o histórico é apagado.
   */
  async arquivarSemInteresse(lead: Lead, user?: User, motivo?: string | null, corretorId?: string | null) {
    // O histórico some (regra do Rodrigo) — quem marcou, de quem era e o motivo ficam no lead (só o Diretor vê).
    this.logger.log(`Sem interesse: lead ${lead.id} (${lead.name}) movido por ${user?.name ?? "sistema"} — histórico apagado.`);
    await this.leadsRepo
      .update(lead.id, {
        perdaMotivo: motivo || (user ? null : "Marcado automaticamente pelo sistema"),
        perdaPorId: user?.id ?? null,
        perdaCorretorId: corretorId ?? lead.responsavelId ?? null,
        perdaEm: new Date(),
      } as any)
      .catch((err) => this.logger.warn(`Falha ao gravar motivo de sem interesse: ${(err as Error).message}`));
    try {
      const diretor = await this.leadsRepo.manager.getRepository(User).findOne({
        where: { role: UserRole.DIRETOR, empresaId: IsNull() },
        order: { createdAt: "ASC" },
      });
      if (diretor) {
        await this.leadsRepo.update(lead.id, { responsavelId: diretor.id });
        await this.convRepo.update({ leadId: lead.id }, { assignedToId: diretor.id }).catch(() => {});
        lead.responsavelId = diretor.id;
        (lead as any).responsavel = undefined;
      }
      await this.assignRepo
        .update({ leadId: lead.id, status: In(["pendente", "aguardando"]) }, { status: "atendido" })
        .catch(() => {});
      await this.history.remove(lead.id);
    } catch (err) {
      this.logger.warn(`Falha ao arquivar lead sem interesse ${lead.id}: ${(err as Error).message}`);
    }
  }

  async remove(id: string, user?: User) {
    const lead = await this.findOne(id, user);
    // Visitas FUTURAS desse lead não fazem mais sentido: cancela (some da Agenda e dos
    // avisos do Kanban/sino). As passadas ficam como histórico.
    await this.leadsRepo.manager
      .getRepository(Appointment)
      .update(
        { leadId: lead.id, status: AppointmentStatus.AGENDADO, scheduledAt: MoreThan(new Date()) },
        { status: AppointmentStatus.CANCELADO }
      )
      .catch((err) => this.logger.warn(`Falha ao cancelar visitas do lead excluído: ${(err as Error).message}`));
    // Excluído = não volta (o formulário do Meta e o WhatsApp não recriam esse telefone).
    await bloquearTelefones(this.leadsRepo.manager, lead.phone, lead.whatsapp).catch((err) =>
      this.logger.warn(`Falha ao bloquear telefone do lead excluído: ${(err as Error).message}`)
    );
    await this.leadsRepo.remove(lead);
    return { message: "Lead removido." };
  }

  /**
   * Recupera lead EXCLUÍDO por engano (Rodrigo 02/12): a conversa ficou (sem lead). Tira o bloqueio
   * do telefone, recria o lead pelo nome/telefone da conversa e devolve ao MESMO corretor que estava
   * com ele (última atribuição da fila), como lead normal (sem SDR). Só o Diretor.
   */
  async recuperarExcluido(busca: string, user: User) {
    const termo = (busca || "").trim();
    if (termo.length < 3) throw new BadRequestException("Digite pelo menos 3 letras do nome ou o telefone.");
    const m = this.leadsRepo.manager;
    const digitos = termo.replace(/\D/g, "");
    const convs: any[] = await m.query(
      `SELECT id, "contactName", "remoteJid", "assignedToId" FROM conversations
        WHERE "leadId" IS NULL AND ("contactName" ILIKE $1 OR ($2 <> '' AND "remoteJid" LIKE $3))
        ORDER BY "updatedAt" DESC LIMIT 3`,
      [`%${termo}%`, digitos.length >= 8 ? digitos : "", `%${digitos}%`]
    );
    if (!convs.length) throw new NotFoundException(`Não achei conversa sem lead com "${termo}".`);
    if (convs.length > 1) throw new BadRequestException(`Achei ${convs.length} conversas com "${termo}" — mande o telefone.`);
    const c = convs[0];
    const phone = String(c.remoteJid || "").split("@")[0].replace(/\D/g, "");
    await desbloquearTelefones(m, phone);
    const ult: any[] = await m.query(
      `SELECT a."assignedToId" FROM lead_queue_assignments a JOIN users u ON u.id::text = a."assignedToId"
        WHERE a."conversationId" = $1 AND a."assignedToId" <> '' ORDER BY a."assignedAt" DESC LIMIT 1`,
      [c.id]
    );
    const corretor: string = ult[0]?.assignedToId || c.assignedToId || user.id;
    const lead = await this.leadsRepo.save(
      this.leadsRepo.create({
        name: c.contactName || phone,
        phone,
        whatsapp: phone,
        origem: "formulario_meta",
        source: "formulario_meta",
        responsavelId: corretor,
        transferidoEm: new Date(),
        observacoes: `Lead recuperado em ${new Date().toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" })} (foi excluído por engano).`,
      } as Partial<Lead>) as Lead
    );
    await m.query(`UPDATE conversations SET "leadId" = $1, "assignedToId" = $2 WHERE id = $3`, [lead.id, corretor, c.id]);
    // Vez antiga (SDR/IA) da conversa fica encerrada: o lead já tem dono.
    await m.query(`UPDATE lead_queue_assignments SET status = 'expirado' WHERE "conversationId" = $1 AND status IN ('pendente', 'aguardando')`, [c.id]);
    this.logger.log(`Lead recuperado por ${user.name}: ${lead.id} (${lead.name}) → ${corretor}.`);
    return { id: lead.id, nome: lead.name, phone, responsavelId: corretor };
  }

  /** Coluna "só gerentes": vale em qualquer rota (Kanban, PUT /leads/:id e /status), não só no Kanban. */
  private async checarColunaGestores(status: string, user?: User) {
    if (!user || ehGestor(user)) return;
    const col: any[] = await this.leadsRepo.manager
      .query(`SELECT "somenteGestores" FROM kanban_columns WHERE key = $1`, [status])
      .catch(() => []);
    if (col[0]?.somenteGestores) throw new ForbiddenException("Essa coluna é só para gerentes.");
  }

  /** Coluna do Kanban válida pra quem importa (+ dono forçado: "sem interesse" = Diretor). */
  private async resolverColuna(status: string | undefined, user: User): Promise<{ key?: string; dono?: string }> {
    if (!status || !status.trim()) return {};
    const col: any[] = await this.leadsRepo.manager
      .query(`SELECT key, "somenteGestores" FROM kanban_columns WHERE key = $1`, [status.trim()])
      .catch(() => []);
    if (!col.length) throw new BadRequestException("Coluna do Kanban não encontrada.");
    if (col[0].somenteGestores && !ehGestor(user)) {
      throw new BadRequestException("Essa coluna é só para gerentes.");
    }
    if (col[0].key === LeadStatus.VENDA_PERDIDA) {
      const d: any[] = await this.leadsRepo.manager
        .query(`SELECT id FROM users WHERE role = 'diretor' AND "empresaId" IS NULL ORDER BY "createdAt" ASC LIMIT 1`)
        .catch(() => []);
      return { key: col[0].key, dono: d[0]?.id };
    }
    return { key: col[0].key };
  }

  /** Números da planilha sem WhatsApp (pelo número central da Evolution). */
  /** Verificação "leads sem WhatsApp" (Rodrigo 29/11): roda em 2º plano; a prévia fica aqui até limpar. */
  private zap: { rodando: boolean; verificados: number; total: number; lista: { id: string; nome: string; telefone: string; etapa: string; corretor: string; criado: string }[]; erro?: string; fim?: Date } | null = null;

  /** Começa a verificar todos os leads (não mexe em nada — só monta a prévia). */
  async verificarSemWhatsapp() {
    if (this.zap?.rodando) return this.zap;
    // Fora: venda, pasta/documentação/aprovação e quem já mandou mensagem pelo WhatsApp (tem WhatsApp com certeza).
    const leads: { id: string; name: string; phone: string; whatsapp: string; status: string; createdAt: Date; corretor: string }[] =
      await this.leadsRepo.query(
        `SELECT l.id, l.name, l.phone, l.whatsapp, l.status::text AS status, l."createdAt", COALESCE(u.name, '—') AS corretor
           FROM leads l LEFT JOIN users u ON u.id = l."responsavelId"
          WHERE l.status::text NOT IN ('venda_ganha','subida_pasta','documentacao','aprovacao')
            AND NOT EXISTS (SELECT 1 FROM conversations c JOIN messages m ON m."conversationId" = c.id
                             WHERE c."leadId"::text = l.id::text AND m.direction = 'in')`
      );
    const tel = (l: { phone: string; whatsapp: string }) => [l.whatsapp, l.phone].map((t) => String(t || "").replace(/\D/g, "")).filter((t) => t.length >= 10);
    const comTel = leads.filter((l) => tel(l).length);
    this.zap = { rodando: true, verificados: 0, total: comTel.length, lista: [] };
    const estado = this.zap;
    (async () => {
      try {
        // ponytail: 50 por consulta + pausa de 3 s (proteção do número central), roda em memória — reinício do servidor perde a prévia.
        for (let i = 0; i < comTel.length; i += 50) {
          const lote = comTel.slice(i, i + 50);
          const sem = await this.numerosSemWhatsapp(lote.flatMap(tel));
          for (const l of lote) {
            // Sem WhatsApp = TODOS os números do lead voltaram "não existe".
            if (tel(l).every((t) => sem.has(comCodigoBrasil(t)))) {
              estado.lista.push({ id: l.id, nome: l.name, telefone: tel(l)[0], etapa: l.status, corretor: l.corretor, criado: new Date(l.createdAt).toISOString() });
            }
          }
          estado.verificados = Math.min(comTel.length, i + 50);
          await new Promise((r) => setTimeout(r, 3000));
        }
      } catch (e: any) {
        estado.erro = e?.message || "falhou";
      } finally {
        estado.rodando = false;
        estado.fim = new Date();
      }
    })();
    return { rodando: true, verificados: 0, total: comTel.length };
  }

  /**
   * Nomes com acento quebrado (11/12): UTF-8 que foi lido como Latin-1 ("HÃ©lia" → "Hélia").
   * Sem `aplicar` só mostra a prévia; com `aplicar` regrava o nome certo.
   */
  async acentosQuebrados(aplicar = false) {
    const rows: { id: string; name: string }[] = await this.leadsRepo.query(
      `SELECT id, name FROM leads WHERE name ~ '[ÃÂ][©ª§¡£¢¤¥¦¨«¬®¯°±²³´µ¶·¸¹º»¼½¾¿€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]'`,
    );
    const lista = rows
      .map((r) => ({ id: r.id, de: r.name, para: consertaAcento(r.name) }))
      .filter((x) => x.para !== x.de);
    if (aplicar) for (const x of lista) await this.leadsRepo.update(x.id, { name: x.para });
    return { encontrados: rows.length, corrigiveis: lista.length, aplicado: aplicar, exemplos: lista.slice(0, 30) };
  }

  /** Andamento + prévia da verificação. */
  statusSemWhatsapp() {
    return this.zap ?? { rodando: false, verificados: 0, total: 0, lista: [] };
  }

  /** Remove do Kayser os leads da prévia (só os ids aprovados que estão na prévia). Conversas ficam soltas, não apagadas. */
  async limparSemWhatsapp(ids?: string[]) {
    if (!this.zap || this.zap.rodando) throw new BadRequestException("Rode a verificação e espere terminar antes de limpar.");
    const naPrevia = new Set(this.zap.lista.map((l) => l.id));
    const alvo = (ids?.length ? ids : [...naPrevia]).filter((id) => naPrevia.has(id));
    let removidos = 0;
    for (const id of alvo) {
      await this.leadsRepo.query(`UPDATE conversations SET "naoLead" = true, "leadId" = NULL, "assignedToId" = NULL WHERE "leadId"::text = $1`, [id]).catch(() => null);
      if (await this.leadsRepo.delete({ id }).then(() => true).catch(() => false)) removidos++;
    }
    this.zap.lista = this.zap.lista.filter((l) => !alvo.includes(l.id));
    this.logger.log(`Sem WhatsApp: ${removidos} lead(s) removidos.`);
    return { removidos, restantes: this.zap.lista.length };
  }

  private async numerosSemWhatsapp(telefones: string[]): Promise<Set<string>> {
    if (!telefones.length) return new Set();
    const d = await Promise.resolve()
      .then(() =>
        this.leadsRepo.manager.getRepository(User).findOne({ where: { role: UserRole.DIRETOR, empresaId: IsNull() }, order: { createdAt: "ASC" } })
      )
      .catch(() => null);
    if (!d) return new Set();
    return numerosSemWhatsapp(
      this.config.get("EVOLUTION_API_URL", "http://localhost:8080"),
      this.config.get("EVOLUTION_API_KEY", ""),
      `user_${d.id}`,
      telefones
    );
  }

  async importFromExcel(file: Express.Multer.File, user: User, time?: string, status?: string, lotesJson?: string, filaEquipe = false) {
    if (!file?.buffer) throw new BadRequestException("Envie a planilha.");
    // Fila da Equipe: só gestor abaixo do Diretor (a fila do Diretor é a central, com check-in).
    const paraFilaEquipe = filaEquipe && ehGestor(user) && user.role !== UserRole.DIRETOR;
    // Coluna do Kanban onde os leads entram (vazio = Novo Lead).
    const padrao = await this.resolverColuna(status, user);
    const colunaStatus = padrao.key;
    const donoColuna = padrao.dono;

    // LOTES: a mesma planilha repartida — ex.: 10 pro Isaac, 50 pra coluna X, o resto padrão.
    // Na ordem da planilha; só conta lead que ENTROU (duplicado não gasta a cota).
    type Lote = { quantidade: number; responsavelId?: string; status?: string; dono?: string; origem?: string };
    const lotes: Lote[] = [];
    if (lotesJson && lotesJson.trim()) {
      let brutos: any[] = [];
      try {
        brutos = JSON.parse(lotesJson);
      } catch {
        throw new BadRequestException("Lotes inválidos.");
      }
      const scopeIds = await this.users.getScopeIds(user);
      for (const b of Array.isArray(brutos) ? brutos : []) {
        const quantidade = Math.floor(Number(b?.quantidade));
        if (!quantidade || quantidade < 1) continue;
        const responsavelId = b?.responsavelId ? String(b.responsavelId) : undefined;
        if (responsavelId && scopeIds !== null && !scopeIds.includes(responsavelId)) {
          throw new BadRequestException("Você só pode mandar lote pra alguém da sua equipe.");
        }
        const c = await this.resolverColuna(b?.status, user);
        const origem = b?.origem ? nomeDoTime(String(b.origem)) || undefined : undefined;
        lotes.push({ quantidade, responsavelId, status: c.key, dono: c.dono, origem });
      }
    }
    // Cargos abaixo do Diretor: a planilha tem que dizer de qual TIME é
    // (ex.: "Time Isaac"), pra não misturar com os leads que já existem.
    const nomeTime = nomeDoTime(time);
    if (user.role !== UserRole.DIRETOR && !nomeTime) {
      throw new BadRequestException("Informe o nome do time da planilha (ex.: Time Isaac).");
    }
    checarZipBomba(file.buffer);
    // .xlsx é zip ("PK"); CSV é texto → ler como UTF-8 (senão acento/emoji vira "ð¥").
    const ehZip = file.buffer[0] === 0x50 && file.buffer[1] === 0x4b;
    const ehXlsAntigo = file.buffer[0] === 0xd0 && file.buffer[1] === 0xcf;
    const wb = ehZip || ehXlsAntigo
      ? XLSX.read(file.buffer, { type: "buffer" })
      : XLSX.read(file.buffer.toString("utf8").replace(/^﻿/, ""), { type: "string" });
    // Acha a aba e a LINHA de cabeçalho (pode não ser a 1ª) que tenha telefone/celular.
    let linhas: any[][] = [];
    let cab = -1;
    let mapa: (keyof CreateLeadDto | null)[] = [];
    const cabecalhosVistos: string[] = [];
    for (const nome of wb.SheetNames) {
      const arr: any[][] = XLSX.utils.sheet_to_json(wb.Sheets[nome], { header: 1, defval: "" });
      for (let i = 0; i < Math.min(arr.length, 15); i++) {
        const m = (arr[i] || []).map(campoDoCabecalho);
        if (i === 0) cabecalhosVistos.push(...(arr[i] || []).map(String).filter(Boolean));
        if (m.includes("phone") || m.includes("whatsapp")) {
          linhas = arr; cab = i; mapa = m;
          break;
        }
      }
      if (cab >= 0) break;
    }
    if (cab < 0) {
      throw new BadRequestException(
        `Não achei a coluna de TELEFONE na planilha. Use um cabeçalho como "Nome" e "Telefone" (ou Celular/WhatsApp).` +
          (cabecalhosVistos.length ? ` Colunas encontradas: ${cabecalhosVistos.slice(0, 12).join(", ")}.` : "")
      );
    }
    const rows = linhas.slice(cab + 1).filter((r) => (r || []).some((v) => String(v ?? "").trim() !== ""));

    // Empreendimento só entra se bater com um imóvel cadastrado (texto solto tipo
    // "Força de vendas"/"Automação" é ignorado).
    let imoveis: { id: string; name: string }[] = [];
    try {
      imoveis = await this.leadsRepo.manager.query(`SELECT id, name FROM properties WHERE active = true`);
    } catch {
      imoveis = [];
    }
    const importId = randomUUID();
    const agora = new Date();

    const leads: Lead[] = [];
    let duplicates = 0;
    let semTelefone = 0;
    let semWhatsapp = 0;
    let rankingAtualizado = 0;
    const vistos = new Set<string>();

    // Número sem WhatsApp não entra (checa todos antes, pelo número central).
    const iTel = mapa.indexOf("phone");
    const iZap = mapa.indexOf("whatsapp");
    const telDaLinha = (r: any[]) => String((iTel >= 0 && String(r[iTel] ?? "").trim()) || (iZap >= 0 ? r[iZap] : "") || "").replace(/\D/g, "");
    const semZap = await this.numerosSemWhatsapp(rows.map(telDaLinha).filter((t) => t.length >= 10));

    for (const row of rows) {
      const dto: Partial<CreateLeadDto> = {};
      mapa.forEach((field, i) => {
        if (!field) return;
        const val = row[i];
        if (val === undefined || String(val).trim() === "") return;
        if ((dto as any)[field] === undefined) (dto as any)[field] = String(val).trim();
      });
      // Telefone: só dígitos (Excel às vezes guarda como número). Sem telefone, usa o WhatsApp.
      const tel = String(dto.phone || dto.whatsapp || "").replace(/\D/g, "");
      if (tel.length < 8) { semTelefone++; continue; }
      if (semZap.has(comCodigoBrasil(tel))) { semWhatsapp++; continue; }
      dto.phone = tel;
      if (dto.whatsapp) dto.whatsapp = String(dto.whatsapp).replace(/\D/g, "") || undefined;
      if (!dto.name) dto.name = "Contato da planilha";
      if (dto.empreendimento) {
        const imovel = detectarEmpreendimento(String(dto.empreendimento), imoveis);
        if (imovel) {
          dto.empreendimento = imovel.name;
          (dto as any).propertyId = imovel.id;
        } else {
          delete dto.empreendimento;
        }
      }

      // Duplicado: com/sem 55, no cadastro ou repetido dentro da própria planilha.
      const sem55 = tel.startsWith("55") && tel.length >= 12 ? tel.slice(2) : tel;
      const tels = [sem55, `55${sem55}`];
      if (tels.some((t) => vistos.has(t))) { duplicates++; continue; }
      tels.forEach((t) => vistos.add(t));
      const exists = await this.leadsRepo.findOne({ where: [{ phone: In(tels) }, { whatsapp: In(tels) }] });
      if (exists) {
        duplicates++;
        // Já está no K1: a planilha atualiza só o ranking (e o CPF se faltava) — não duplica o lead.
        const extra: Partial<Lead> = {};
        if (dto.ranking && dto.ranking !== exists.ranking) extra.ranking = dto.ranking;
        if (dto.cpf && !exists.cpf) extra.cpf = dto.cpf;
        if (Object.keys(extra).length) {
          await this.leadsRepo.update(exists.id, extra as any).catch(() => null);
          rankingAtualizado++;
        }
        continue;
      }

      // Qual lote esta linha pega (pela quantidade já importada).
      let acum = 0;
      const lote = lotes.find((l) => {
        acum += l.quantidade;
        return leads.length < acum;
      });
      if (nomeTime) dto.campanha = dto.campanha ? `${nomeTime} — ${dto.campanha}` : nomeTime;
      const entity = this.leadsRepo.create({
        ...dto,
        // Toda planilha fica FORA do painel (não mistura com anúncio). Com time = lead do TIME.
        source: nomeTime ? LeadSource.TIME : LeadSource.PLANILHA,
        ...(nomeTime ? { origem: nomeTime } : {}),
        importLote: importId,
        // Quem subiu fica responsável (senão o lead some da visão do gerente e
        // cai no bolo geral do Diretor). Diretor distribui depois.
        responsavelId: donoColuna ?? (user.role === UserRole.DIRETOR ? undefined : user.id),
        ...(colunaStatus ? { status: colunaStatus } : {}),
        // Lote manda: responsável, coluna e time de origem próprios.
        ...(lote?.responsavelId ? { responsavelId: lote.responsavelId } : {}),
        ...(lote?.status ? { status: lote.status } : {}),
        ...(lote?.dono ? { responsavelId: lote.dono } : {}),
        ...(lote?.origem ? { origem: lote.origem, source: LeadSource.TIME } : {}),
        // Fila da Equipe: o que fica com o gestor (não mandado em lote pra outra pessoa) entra na fila dele.
        ...(paraFilaEquipe && !lote?.responsavelId && !lote?.dono && !donoColuna ? { filaEquipeId: user.id } : {}),
      } as Partial<Lead>);
      // Lote mandado pra outra pessoa: aviso de fogos na tela dela (mesma hora pra todos = 1 aviso só).
      if (entity.responsavelId && entity.responsavelId !== user.id) Object.assign(entity, { transferidoEm: agora, transferidoPorId: user.id });
      leads.push(entity);
    }

    if (leads.length) await this.leadsRepo.save(leads);
    if (leads.length && this.leadsRepo.manager) {
      await this.leadsRepo.manager
        .query(
          `INSERT INTO lead_imports (id, nome, "userId", "userName", total) VALUES ($1, $2, $3, $4, $5)`,
          [importId, (file as any).originalname || "planilha", user.id, user.name ?? "", leads.length]
        )
        .catch((err: any) => this.logger.warn(`Falha ao registrar importação: ${err?.message}`));
    }

    // Quantos entraram em cada lote (pra mostrar no fim).
    let ini = 0;
    const porLote = lotes.map((l) => {
      const n = Math.max(0, Math.min(l.quantidade, leads.length - ini));
      ini += l.quantidade;
      return n;
    });
    return {
      importId: leads.length ? importId : undefined,
      imported: leads.length,
      duplicates,
      semTelefone,
      semWhatsapp,
      rankingAtualizado,
      total: rows.length,
      porLote,
      restante: Math.max(0, leads.length - lotes.reduce((a, l) => a + l.quantidade, 0)),
    };
  }

  /** Planilhas importadas (Diretor vê todas; os cargos, as que eles subiram). */
  async listarImportacoes(user: User) {
    const soMinhas = user.role !== UserRole.DIRETOR;
    const rows: any[] = await this.leadsRepo.manager.query(
      `SELECT i.id, i.nome, i."userName", i.total, i."createdAt",
              (SELECT COUNT(*)::int FROM leads l WHERE l."importLote" = i.id) AS restantes,
              (SELECT COUNT(*)::int FROM leads l WHERE l."importLote" = i.id AND l."reengajadoEm" IS NULL AND l."filaEquipeId" IS NOT NULL) AS "naEquipe",
              (SELECT COUNT(*)::int FROM leads l WHERE l."importLote" = i.id AND l."reengajadoEm" IS NULL AND l."viaSdr" = true) AS "naSdr",
              (SELECT COUNT(*)::int FROM leads l WHERE l."importLote" = i.id AND l."reengajadoEm" IS NULL AND l."viaSwat" = true) AS "naSwat",
              (u.role IN ('superintendente', 'gerente_geral', 'gerente') AND u."empresaId" IS NULL) AS "podeEquipe",
              (u.role = 'diretor') AS "doDiretor"
         FROM lead_imports i LEFT JOIN users u ON u.id::text = i."userId"::text
        WHERE i.apagado = false ${soMinhas ? `AND i."userId" = $1` : ""}
        ORDER BY i."createdAt" DESC
        LIMIT 30`,
      soMinhas ? [user.id] : []
    );
    return rows;
  }

  /**
   * Manda uma planilha JÁ subida pra Fila da Equipe de quem subiu (esqueceu de marcar
   * "Mandar para a fila da minha equipe"). Só os leads que ainda estão com o gestor e
   * nunca foram chamados. Diretor ou o próprio gestor que subiu.
   */
  async mandarImportacaoParaFila(importId: string, user: User) {
    const imp: any[] = await this.leadsRepo.manager.query(
      `SELECT i."userId", u.role, u."empresaId" FROM lead_imports i JOIN users u ON u.id::text = i."userId"::text WHERE i.id = $1`,
      [importId]
    );
    if (!imp.length) throw new NotFoundException("Importação não encontrada.");
    const dono = String(imp[0].userId);
    if (user.role !== UserRole.DIRETOR && dono !== user.id) throw new ForbiddenException("Só o Diretor ou quem subiu a planilha.");
    if (imp[0].role === UserRole.DIRETOR || imp[0].role === UserRole.CORRETOR || imp[0].empresaId) {
      throw new BadRequestException("Fila da Equipe é só para planilha subida por gestor.");
    }
    // Com o gestor ou já repartidos pros corretores dele (a IA chama; "sim" fica com o corretor).
    const r: any[] = await this.leadsRepo.manager.query(
      `WITH RECURSIVE t AS (
         SELECT id::text AS id FROM users WHERE id::text = $2
         UNION SELECT u.id::text FROM users u JOIN t ON u."managerId"::text = t.id
       )
       UPDATE leads SET "filaEquipeId" = $2
        WHERE "importLote" = $1 AND "responsavelId"::text IN (SELECT id FROM t) AND "reengajadoEm" IS NULL AND "filaEquipeId" IS NULL
        RETURNING id`,
      [importId, dono]
    );
    this.logger.log(`Planilha ${importId} mandada pra Fila da Equipe de ${dono} por ${user.name}: ${r.length} lead(s).`);
    return { naFila: r.length };
  }

  /**
   * Chave da planilha (Rodrigo 30/11): troca o destino dos leads que a IA AINDA NÃO chamou —
   * planilha de gestor: nenhuma ou Fila da Equipe; planilha do Diretor (só ele): fila normal (Corujão),
   * Fila SDR ou Fila SWAT — a IA chama e o "sim" vai pra fila escolhida.
   * Quem já foi chamado segue o caminho em que estava.
   */
  async destinoImportacao(importId: string, destino: "nenhuma" | "equipe" | "sdr" | "swat", user: User) {
    const imp: any[] = await this.leadsRepo.manager.query(
      `SELECT i."userId"::text AS "userId", u.role FROM lead_imports i LEFT JOIN users u ON u.id::text = i."userId"::text WHERE i.id = $1`,
      [importId]
    );
    if (!imp.length) throw new NotFoundException("Importação não encontrada.");
    const diretor = user.role === UserRole.DIRETOR;
    if (!diretor && imp[0].userId !== user.id) throw new ForbiddenException("Só o Diretor ou quem subiu a planilha.");
    const grupo = destino === "sdr" || destino === "swat";
    if (grupo && !diretor) throw new ForbiddenException("Só o Diretor manda para a Fila SDR/SWAT.");
    // Planilha dos gerentes não vai pra SDR/SWAT (Rodrigo 30/11) — só a do Diretor.
    if (grupo && imp[0].role !== UserRole.DIRETOR) throw new BadRequestException("Fila SDR/SWAT é só para planilha do Diretor.");
    const m = this.leadsRepo.manager;
    // Tira de todos os caminhos (só quem ainda não foi chamado) e põe no escolhido.
    await m.query(
      `UPDATE leads SET "filaEquipeId" = NULL, "viaSdr" = false, "viaSwat" = false WHERE "importLote" = $1 AND "reengajadoEm" IS NULL`,
      [importId]
    );
    if (destino === "equipe") return this.mandarImportacaoParaFila(importId, user);
    if (grupo) {
      const col = destino === "swat" ? `"viaSwat"` : `"viaSdr"`;
      // Leads da planilha do Diretor que ainda estão com ele ou sem dono.
      const r: any[] = await m.query(
        `UPDATE leads l SET ${col} = true, "corujaoLiberado" = false
           FROM leads x LEFT JOIN users u ON u.id::text = x."responsavelId"::text
          WHERE l.id = x.id AND x."importLote" = $1 AND x."reengajadoEm" IS NULL AND x.status::text <> 'venda_ganha'
            AND (x."responsavelId" IS NULL OR u.role = 'diretor')
          RETURNING l.id`,
        [importId]
      );
      const lista = Array.isArray(r[0]) ? r[0] : r;
      this.logger.log(`Planilha ${importId} → Fila ${destino.toUpperCase()} por ${user.name}: ${lista.length} lead(s).`);
      return { naFila: lista.length };
    }
    this.logger.log(`Planilha ${importId} tirada das filas por ${user.name}.`);
    return { naFila: 0 };
  }

  /**
   * Apaga TODOS os leads de uma planilha (subiu errado). Não bloqueia os telefones
   * (dá pra subir de novo). Conversas ficam, só desvinculadas do lead.
   */
  async apagarImportacao(importId: string, user: User) {
    const imp: any[] = await this.leadsRepo.manager.query(`SELECT id, "userId" FROM lead_imports WHERE id = $1`, [importId]);
    if (!imp.length) throw new NotFoundException("Importação não encontrada.");
    if (user.role !== UserRole.DIRETOR && imp[0].userId !== user.id) {
      throw new ForbiddenException("Você só pode apagar as planilhas que você subiu.");
    }
    // Diretor apaga a planilha toda; gerentes (30/11) os leads com eles ou com o time deles;
    // corretor só os que ainda estão com ele. Os que foram pra fora do time ficam.
    const escopo = await this.users.getScopeIds(user);
    const ids: string[] = (
      await this.leadsRepo.manager.query(
        `SELECT id FROM leads WHERE "importLote" = $1${escopo ? ` AND "responsavelId"::text = ANY($2)` : ""}`,
        escopo ? [importId, escopo] : [importId]
      )
    ).map((r: any) => r.id);
    if (ids.length) {
      const m = this.leadsRepo.manager;
      await m.query(`UPDATE conversations SET "leadId" = NULL WHERE "leadId" = ANY($1)`, [ids]);
      await m.query(`DELETE FROM lead_history WHERE "leadId" = ANY($1)`, [ids]);
      await m.query(`DELETE FROM lead_queue_assignments WHERE "leadId" = ANY($1)`, [ids]);
      await m.query(`DELETE FROM appointments WHERE "leadId" = ANY($1)`, [ids]);
      await m.query(`DELETE FROM leads WHERE id = ANY($1)`, [ids]);
    }
    const resto: any[] = await this.leadsRepo.manager.query(`SELECT COUNT(*)::int AS n FROM leads WHERE "importLote" = $1`, [importId]);
    const mantidos = Number(resto[0]?.n) || 0;
    if (!mantidos) await this.leadsRepo.manager.query(`UPDATE lead_imports SET apagado = true WHERE id = $1`, [importId]);
    this.logger.log(`Planilha ${importId} apagada por ${user.name}: ${ids.length} lead(s); ${mantidos} mantido(s).`);
    return { removidos: ids.length, mantidos };
  }

  async exportToExcel(user: User) {
    const { data } = await this.findAll({ user, limit: 10000 });
    const rows = data.map((l) => ({
      Nome: l.name,
      Telefone: l.phone,
      WhatsApp: l.whatsapp || "",
      Email: l.email || "",
      Empreendimento: l.empreendimento || "",
      Origem: l.origem || "",
      Cidade: l.cidade || "",
      Renda: l.renda || "",
      FGTS: l.fgts || "",
      Status: l.status,
      Responsavel: l.responsavel?.name || "",
      Cadastro: l.createdAt,
    }));

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.json_to_sheet(rows);
    XLSX.utils.book_append_sheet(wb, ws, "Leads");
    return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  }
}
