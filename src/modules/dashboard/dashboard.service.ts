import { Injectable } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository, Between, IsNull, LessThan, In, Not, Like, MoreThan } from "typeorm";
import { Appointment, AppointmentStatus } from "../appointments/appointment.entity";
import { MARCA_VISITA_IA } from "../lead-queue/lead-queue.service";
import { Lead, LeadStatus } from "../leads/lead.entity";
import { User, UserRole } from "../users/user.entity";
import { Goal } from "../goals/goal.entity";
import { LeadHistory, LeadHistoryType } from "../lead-history/lead-history.entity";
import { UsersService } from "../users/users.service";
import { semContatoWhere } from "../leads/followup-regras";
import { subDays, startOfDay, startOfWeek, startOfMonth, endOfMonth } from "date-fns";
import { hojeSP } from "../plantao/plantao.service";
import { ehAvisoDaFila } from "../conversations/conversations.service";

// Leads que contam pra custo/funil: só os PAGOS (anúncio + formulário Meta).
// Oferta do corretor (manual) e orgânico (whatsapp) NÃO entram.
const LEADS_PAGOS = ["anuncio", "formulario_meta"];
// Lead de TIME e de PLANILHA não entram no painel (não misturam com os de anúncio).
const FORA_DO_PAINEL = ["time", "planilha"];

/** Início do dia/semana (domingo)/mês no horário de Brasília — o servidor roda em UTC. */
export function iniciosSP(agora = new Date()) {
  const hoje = hojeSP(agora);
  const dia = new Date(`${hoje}T00:00:00-03:00`);
  const semana = new Date(dia.getTime() - new Date(`${hoje}T12:00:00Z`).getUTCDay() * 86400000);
  const mes = new Date(`${hoje.slice(0, 7)}-01T00:00:00-03:00`);
  return { dia, semana, mes };
}

@Injectable()
export class DashboardService {
  constructor(
    @InjectRepository(Lead)
    private readonly leadsRepo: Repository<Lead>,
    @InjectRepository(Goal)
    private readonly goalsRepo: Repository<Goal>,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly users: UsersService
  ) {}

  /** Fragmento de filtro por escopo: {} para Diretor, responsavelId IN equipe para os demais. */
  private async scopeWhere(user: User): Promise<Record<string, any>> {
    const ids = await this.users.getScopeIds(user);
    return ids === null ? {} : { responsavelId: In(ids) };
  }

  async getMetrics(user: User) {
    // Lead cadastrado pelos TIMES (source "time") não conta no painel.
    const escopo = await this.scopeWhere(user);
    const base = { ...escopo, source: Not(In(FORA_DO_PAINEL)) };
    const now = new Date();
    const { dia, semana, mes } = iniciosSP(now);

    const [leadsHoje, leadsSemana, leadsMes, visitas, vendas, semAtendimento, semContato] =
      await Promise.all([
        this.leadsRepo.count({ where: { ...base, createdAt: Between(dia, now) } }),
        this.leadsRepo.count({ where: { ...base, createdAt: Between(semana, now) } }),
        this.leadsRepo.count({ where: { ...base, createdAt: Between(mes, now) } }),
        // Visita/venda conta de QUALQUER origem (time e planilha também) — só a contagem de leads separa.
        this.leadsRepo.count({ where: { ...escopo, status: LeadStatus.VISITA_REALIZADA } }),
        this.leadsRepo.count({ where: { ...escopo, status: LeadStatus.VENDA_GANHA } }),
        this.leadsRepo.count({ where: { ...base, status: LeadStatus.NOVO_LEAD, lastContactAt: IsNull() } }),
        // Sem contato conforme a etapa (3 / 7 agendamento / 15 depois da visita; venda não conta).
        this.leadsRepo.count({ where: semContatoWhere(base, 3, now) }),
      ]);

    const total = leadsMes || 1;
    const conversao = ((vendas / total) * 100);

    // Tendência real: hoje até agora x ontem até a mesma hora (antes era um "+12%" fixo).
    const umDia = 86_400_000;
    const leadsOntem = await this.leadsRepo.count({
      where: { ...base, createdAt: Between(new Date(dia.getTime() - umDia), new Date(now.getTime() - umDia)) },
    });
    const tendenciaHoje = leadsOntem > 0 ? Math.round(((leadsHoje - leadsOntem) / leadsOntem) * 100) : null;

    const tempoPrimeiroContato = await this.tempoPrimeiroContato(escopo, mes).catch(() => ({ minutos: null, leads: 0 }));

    return {
      leadsHoje, leadsSemana, leadsMes, visitas, vendas, conversao, semAtendimento, semContato,
      leadsOntem, tendenciaHoje,
      tempoMedioMin: tempoPrimeiroContato.minutos, tempoMedioLeads: tempoPrimeiroContato.leads,
    };
  }

  /**
   * Tempo médio (min) do lead entrar até a 1ª mensagem de alguém da EQUIPE (isAI=false)
   * — leads do mês, só os que já tiveram essa resposta. Antes o card mostrava "0h" fixo.
   */
  private async tempoPrimeiroContato(escopo: Record<string, any>, desde: Date) {
    const ids: string[] | null = escopo.responsavelId ? (escopo.responsavelId as any).value : null;
    const params: any[] = [desde, FORA_DO_PAINEL];
    if (ids) params.push(ids);
    const [row] = await this.leadsRepo.query(
      `SELECT AVG(EXTRACT(EPOCH FROM (fm.primeira - l."createdAt")) / 60) AS minutos, COUNT(*)::int AS leads
         FROM leads l
         JOIN LATERAL (
           SELECT MIN(m."createdAt") AS primeira
             FROM conversations c JOIN messages m ON m."conversationId" = c.id
            WHERE c."leadId" = l.id AND m.direction = 'out' AND m."isAI" = false AND m."createdAt" >= l."createdAt"
         ) fm ON fm.primeira IS NOT NULL
        WHERE l."createdAt" >= $1 AND l.source <> ALL($2)${ids ? ` AND l."responsavelId" = ANY($3)` : ""}`,
      params
    );
    const leads = Number(row?.leads) || 0;
    return { minutos: leads ? Math.round(Number(row.minutos)) : null, leads };
  }

  /**
   * Lista por trás de cada card do painel (mesmo filtro da contagem, pra bater o número).
   * Mês 0/ausente = ano todo. Devolve até 200 leads + o total.
   */
  async getLista(user: User, tipo: string, year?: number, month?: number) {
    const escopo = await this.scopeWhere(user);
    const base = { ...escopo, source: Not(In(FORA_DO_PAINEL)) };
    const now = new Date();
    const y = year || now.getFullYear();
    const start = month ? new Date(y, month - 1, 1) : new Date(y, 0, 1);
    const end = month ? new Date(y, month, 0, 23, 59, 59, 999) : new Date(y, 11, 31, 23, 59, 59, 999);
    const { dia } = iniciosSP(now);

    const filtros: Record<string, { where: any; order: Record<string, "ASC" | "DESC"> }> = {
      hoje: { where: { ...base, createdAt: Between(dia, now) }, order: { createdAt: "DESC" } },
      periodo: { where: { ...base, createdAt: Between(start, end) }, order: { createdAt: "DESC" } },
      visitas: { where: { ...escopo, status: LeadStatus.VISITA_REALIZADA, updatedAt: Between(start, end) }, order: { updatedAt: "DESC" } },
      vendas: { where: { ...escopo, status: LeadStatus.VENDA_GANHA, dataVenda: Between(start, end) as any }, order: { dataVenda: "DESC" } as any },
      semAtendimento: { where: { ...base, status: LeadStatus.NOVO_LEAD, lastContactAt: IsNull() }, order: { createdAt: "ASC" } },
      semContato: { where: semContatoWhere(base, 3, now), order: { lastContactAt: "ASC" } },
    };
    const f = filtros[tipo];
    if (!f) return { total: 0, items: [] };

    const [leads, total] = await this.leadsRepo.findAndCount({
      where: f.where,
      relations: ["responsavel"],
      order: f.order,
      take: 200,
    });
    return {
      total,
      items: leads.map((l) => ({
        id: l.id,
        nome: l.name,
        phone: l.phone || l.whatsapp || "",
        status: l.status,
        responsavel: l.responsavel?.name ?? null,
        createdAt: l.createdAt,
        lastContactAt: l.lastContactAt,
      })),
    };
  }

  async getRanking(user: User) {
    const scopeIds = await this.users.getScopeIds(user);
    // Papéis que competem no ranking (Diretor apenas visualiza, não entra)
    const roles = [
      UserRole.SUPERINTENDENTE,
      UserRole.GERENTE_GERAL,
      UserRole.GERENTE,
      UserRole.CORRETOR,
    ];
    const now = new Date();
    const start = startOfMonth(now);
    const end = endOfMonth(now);

    // Parte dos USUÁRIOS desses cargos (todos aparecem, mesmo sem vendas no mês)
    // e conta os leads/vendas do mês por leftJoin.
    const qb = this.userRepo
      .createQueryBuilder("user")
      .leftJoin(Lead, "lead", "lead.responsavelId = user.id")
      .select("user.id", "responsavelId")
      .addSelect("user.name", "nome")
      .addSelect("user.role", "role")
      // manda só um booleano (tem foto?) para não trafegar data URIs grandes
      .addSelect("(user.avatar IS NOT NULL)", "hasAvatar")
      // Números do MÊS VIGENTE (barra de progresso respeita o mês)
      .addSelect(
        "COUNT(lead.id) FILTER (WHERE lead.status = :venda AND lead.dataVenda BETWEEN :start AND :end)",
        "vendas"
      )
      .addSelect("COUNT(lead.id) FILTER (WHERE lead.createdAt BETWEEN :start AND :end)", "leads")
      .where("user.role IN (:...roles)", { roles })
      .andWhere("user.active = true")
      .andWhere("user.approved = true")
      // Empresa parceira (corretor + empresaId) NÃO compete no ranking.
      .andWhere("user.empresaId IS NULL")
      .setParameters({ venda: LeadStatus.VENDA_GANHA, start, end });

    if (scopeIds !== null) {
      qb.andWhere("user.id IN (:...ids)", { ids: scopeIds });
    }

    const rows = await qb
      .groupBy("user.id")
      .orderBy("vendas", "DESC")
      .addOrderBy("leads", "DESC")
      .addOrderBy("user.name", "ASC")
      .limit(50)
      .getRawMany();

    // Meta de vendas do mês vigente por usuário (para a barra de progresso).
    const metas = await this.goalsRepo.find({
      where: { month: now.getMonth() + 1, year: now.getFullYear() },
    });
    const metaByUser = new Map(metas.map((g) => [g.userId, g.targetSales]));

    return rows.map((r) => ({
      ...r,
      vendas: Number(r.vendas) || 0,
      leads: Number(r.leads) || 0,
      meta: metaByUser.get(r.responsavelId) ?? 0,
    }));
  }

  /**
   * Funil por etapa (status atual) para um alvo — pessoa(s) específicas. Conta os
   * leads criados no período agrupados por status. `ids` é intersectado com o
   * escopo do requester (evita ver time de fora). Diretor vê qualquer id.
   */
  async getFunil(user: User, year: number, month: number | undefined, ids: string[]) {
    const scope = await this.users.getScopeIds(user);
    const efetivos = scope === null ? ids : ids.filter((id) => scope.includes(id));
    if (efetivos.length === 0) return [] as { status: string; count: number }[];

    const targetYear = year || new Date().getFullYear();
    const start = month ? new Date(targetYear, month - 1, 1) : new Date(targetYear, 0, 1);
    const end = month
      ? new Date(targetYear, month, 0, 23, 59, 59, 999)
      : new Date(targetYear, 11, 31, 23, 59, 59, 999);

    const rows = await this.leadsRepo
      .createQueryBuilder("lead")
      .select("lead.status", "status")
      .addSelect("COUNT(lead.id)", "count")
      .where("lead.responsavelId IN (:...ids)", { ids: efetivos })
      .andWhere("lead.createdAt BETWEEN :start AND :end", { start, end })
      // Só leads pagos (anúncio + formulário Meta) — oferta do corretor não conta.
      .andWhere("lead.source IN (:...pagos)", { pagos: LEADS_PAGOS })
      .groupBy("lead.status")
      .getRawMany();
    return rows.map((r) => ({ status: r.status, count: Number(r.count) || 0 }));
  }

  /**
   * Clientes de pessoa(s) do time pra tela 1-on-1 (10/11), com a última mensagem da conversa.
   * - status: os leads da etapa (mesmo filtro do funil: período + leads pagos);
   * - esperando: cliente mandou mensagem há +30 min (até 7 dias) e ninguém respondeu.
   * `ids` intersectado com o escopo (igual ao funil).
   */
  async getClientesTime(user: User, ids: string[], opts: { year?: number; month?: number; status?: string; esperando?: boolean }) {
    const scope = await this.users.getScopeIds(user);
    const efetivos = scope === null ? ids : ids.filter((id) => scope.includes(id));
    if (efetivos.length === 0) return { total: 0, items: [] };

    const params: any[] = [efetivos];
    let filtro = "";
    let ordem = `l."createdAt" DESC`;
    if (opts.esperando) {
      // "Sem interesse" não é cobrança do gestor (o reengajamento cuida dele).
      filtro = `AND l.status::text <> 'venda_perdida' AND um.direction = 'in' AND um."createdAt" < NOW() - INTERVAL '30 minutes' AND um."createdAt" > NOW() - INTERVAL '7 days'`;
      ordem = `um."createdAt" ASC`;
    } else {
      const y = opts.year || new Date().getFullYear();
      const m = opts.month;
      params.push(m ? new Date(y, m - 1, 1) : new Date(y, 0, 1));
      params.push(m ? new Date(y, m, 0, 23, 59, 59, 999) : new Date(y, 11, 31, 23, 59, 59, 999));
      params.push(LEADS_PAGOS);
      filtro = `AND l."createdAt" BETWEEN $2 AND $3 AND l.source::text = ANY($4)`;
      if (opts.status) {
        params.push(opts.status);
        filtro += ` AND l.status::text = $5`;
      }
    }
    const rows: any[] = await this.leadsRepo.query(
      `SELECT l.id, l.name AS nome, COALESCE(l.phone, l.whatsapp, '') AS phone, l.status, u.name AS responsavel,
              l."createdAt", l."lastContactAt", um.content AS "ultimaMsg", um.direction AS "ultimaDirecao", um."createdAt" AS "ultimaEm",
              COUNT(*) OVER() AS total
         FROM leads l
         LEFT JOIN users u ON u.id = l."responsavelId"
         LEFT JOIN LATERAL (
           SELECT m.content, m.direction, m."createdAt" FROM conversations c
             JOIN messages m ON m."conversationId" = c.id
            WHERE c."leadId" = l.id ORDER BY m."createdAt" DESC LIMIT 1
         ) um ON true
        WHERE l."responsavelId" = ANY($1) ${filtro}
        ORDER BY ${ordem}
        LIMIT 200`,
      params,
    );
    return {
      total: Number(rows[0]?.total ?? 0),
      items: rows.map(({ total, ...r }) => ({
        ...r,
        // Aviso interno da fila não é conversa com o cliente — não mostra.
        ultimaMsg: ehAvisoDaFila(r.ultimaMsg) ? null : (r.ultimaMsg || "").slice(0, 160) || null,
      })),
    };
  }

  /**
   * Clientes que falaram por último e ninguém respondeu (cliente → 0 resposta) há mais de
   * `minMin` minutos, nos últimos 15 dias. Parte das conversas com mensagem recente (barato).
   * ids = null → todos (Diretor).
   */
  private async semResposta(ids: string[] | null, minMin: number) {
    const params: any[] = [minMin];
    if (ids) params.push(ids);
    const rows: any[] = await this.leadsRepo.query(
      `SELECT l.id, l.name AS nome, l."responsavelId"::text AS "responsavelId", u.name AS responsavel,
              um.content AS texto, um."createdAt" AS "desde"
         FROM conversations c
         JOIN leads l ON l.id = c."leadId"
         LEFT JOIN users u ON u.id::text = l."responsavelId"::text
         JOIN LATERAL (SELECT m.content, m.direction, m."createdAt" FROM messages m
                        WHERE m."conversationId" = c.id ORDER BY m."createdAt" DESC LIMIT 1) um ON true
        WHERE c."lastMessageAt" > NOW() - INTERVAL '15 days'
          AND l.status::text NOT IN ('venda_perdida', 'venda_ganha')
          AND um.direction = 'in' AND um."createdAt" < NOW() - ($1::int * INTERVAL '1 minute')
          ${ids ? `AND l."responsavelId"::text = ANY($2)` : ""}
        ORDER BY um."createdAt" ASC
        LIMIT 500`,
      params,
    );
    return rows.map((r) => ({ ...r, texto: ehAvisoDaFila(r.texto) ? "" : String(r.texto || "").slice(0, 120) }));
  }

  /**
   * "Minha equipe hoje" (08/12): por pessoa do time — check-in do plantão, clientes esperando
   * resposta, visitas do dia e última mensagem enviada à mão. + lista de esperando/esquecidos (24h+).
   */
  async equipeHoje(user: User) {
    const scope = await this.users.getScopeIds(user);
    const pessoas: any[] = await this.leadsRepo.query(
      `SELECT u.id::text AS id, u.name AS nome, u.role::text AS role, (COALESCE(u.avatar, '') <> '') AS "temFoto"
         FROM users u
        WHERE u.active = true AND u.id::text <> $1 ${scope ? `AND u.id::text = ANY($2)` : `AND u.role::text <> 'diretor'`}
        ORDER BY u.name`,
      scope ? [user.id, scope] : [user.id],
    );
    const ids = pessoas.map((p) => p.id);
    if (!ids.length) return { pessoas: [], esperando: [] };
    const { dia } = iniciosSP();
    const fim = new Date(dia.getTime() + 86_400_000);
    const [checkins, visitas, ultimas, esperando, funis, perdas] = await Promise.all([
      this.leadsRepo.query(
        `SELECT DISTINCT ON ("userId") "userId", "standNome", "saiuEm" FROM plantao_checkins
          WHERE data = $1 AND "userId" = ANY($2) ORDER BY "userId", "createdAt" DESC`,
        [hojeSP(), ids],
      ),
      this.leadsRepo.query(
        `SELECT "userId"::text AS "userId", COUNT(*)::int AS n FROM appointments
          WHERE status::text <> 'cancelado' AND "scheduledAt" >= $1 AND "scheduledAt" < $2 AND "userId"::text = ANY($3)
          GROUP BY 1`,
        [dia, fim, ids],
      ),
      this.leadsRepo.query(
        // Mensagem enviada à mão (isAI=false) em conversa atribuída a ele OU de lead dele.
        `SELECT x.uid AS "userId", MAX(x.em) AS em FROM (
           SELECT c."assignedToId"::text AS uid, m."createdAt" AS em
             FROM conversations c JOIN messages m ON m."conversationId" = c.id
            WHERE c."assignedToId"::text = ANY($1) AND m.direction = 'out' AND m."isAI" = false
              AND m."createdAt" > NOW() - INTERVAL '30 days'
           UNION ALL
           SELECT l."responsavelId"::text, m."createdAt"
             FROM leads l JOIN conversations c ON c."leadId" = l.id JOIN messages m ON m."conversationId" = c.id
            WHERE l."responsavelId"::text = ANY($1) AND m.direction = 'out' AND m."isAI" = false
              AND m."createdAt" > NOW() - INTERVAL '30 days'
         ) x GROUP BY x.uid`,
        [ids],
      ),
      this.semResposta(ids, 30),
      // Funil da pessoa (11/12): clientes dela por etapa — aparece ao clicar no cartão.
      this.leadsRepo.query(
        `SELECT "responsavelId"::text AS "userId", status::text AS etapa, COUNT(*)::int AS n
           FROM leads WHERE "responsavelId"::text = ANY($1) GROUP BY 1, 2`,
        [ids],
      ),
      // Perdas por automação nos últimos 30 dias (mesmas regras do relatório dos gerentes).
      this.leadsRepo.query(
        `SELECT u.id::text AS "userId",
           (SELECT count(DISTINCT a."leadId") FROM lead_queue_assignments a WHERE a."assignedToId" = u.id::text AND a.status = 'expirado' AND a."assignedAt" > NOW() - INTERVAL '30 days')::int AS fila,
           (SELECT count(*) FROM leads l WHERE l."bolsaoDeId" = u.id::text AND l."bolsaoEm" > NOW() - INTERVAL '30 days')::int AS bolsao,
           (SELECT count(*) FROM leads l WHERE l."perdaCorretorId"::text = u.id::text AND l."perdaEm" > NOW() - INTERVAL '30 days')::int AS "semInteresse"
         FROM users u WHERE u.id::text = ANY($1)`,
        [ids],
      ),
    ]);
    const perdeu = new Map<string, any>((perdas as any[]).map((r) => [r.userId, { fila: r.fila, bolsao: r.bolsao, semInteresse: r.semInteresse }]));
    const funil = new Map<string, Record<string, number>>();
    for (const f of funis as any[]) funil.set(f.userId, { ...(funil.get(f.userId) ?? {}), [f.etapa]: f.n });
    const ck = new Map<string, any>(checkins.map((c: any) => [String(c.userId), c]));
    const vis = new Map<string, number>(visitas.map((v: any) => [v.userId, v.n]));
    const ult = new Map<string, Date>(ultimas.map((u: any) => [u.userId, u.em]));
    return {
      pessoas: pessoas.map((p) => {
        const c = ck.get(p.id);
        return {
          ...p,
          plantao: c ? (c.saiuEm ? "saiu" : "no_stand") : null,
          stand: c?.standNome ?? null,
          esperando: esperando.filter((e) => e.responsavelId === p.id).length,
          visitasHoje: vis.get(p.id) ?? 0,
          ultimaMsgEm: ult.get(p.id) ?? null,
          funil: funil.get(p.id) ?? {},
          perdeu: perdeu.get(p.id) ?? { fila: 0, bolsao: 0, semInteresse: 0 },
        };
      }),
      esperando,
    };
  }

  /** "Seu dia" (08/12): o que a pessoa tem pra fazer hoje — responder, follow-up vencido, visitas. */
  async meuDia(user: User) {
    const { dia } = iniciosSP();
    const fim = new Date(dia.getTime() + 86_400_000);
    const base = { responsavelId: user.id };
    const [responder, [followups, followupsTotal], visitas] = await Promise.all([
      this.semResposta([user.id], 0),
      this.leadsRepo.findAndCount({ where: semContatoWhere(base, 3), order: { lastContactAt: "ASC" }, take: 10 }),
      this.leadsRepo.query(
        `SELECT a.id, a.title, a."scheduledAt", a.location, l.id AS "leadId", l.name AS lead
           FROM appointments a LEFT JOIN leads l ON l.id = a."leadId"
          WHERE a."userId"::text = $1 AND a.status::text = 'agendado' AND a."scheduledAt" >= $2 AND a."scheduledAt" < $3
          ORDER BY a."scheduledAt"`,
        [user.id, dia, fim],
      ),
    ]);
    return {
      responder,
      followups: followups.map((l) => ({ id: l.id, nome: l.name, status: l.status, lastContactAt: l.lastContactAt })),
      followupsTotal,
      visitas,
    };
  }

  /**
   * Detalhamento por responsável no período (mês específico ou ano todo):
   * leads recebidos e vendas de cada cargo. O front calcula % conversão e custo.
   * Escopado por equipe (Diretor vê todos).
   */
  async getBreakdown(user: User, year: number, month?: number) {
    const scopeIds = await this.users.getScopeIds(user);
    const targetYear = year || new Date().getFullYear();
    const start = month ? new Date(targetYear, month - 1, 1) : new Date(targetYear, 0, 1);
    const end = month
      ? new Date(targetYear, month, 0, 23, 59, 59, 999)
      : new Date(targetYear, 11, 31, 23, 59, 59, 999);
    // Diretor entra: lead de anúncio que foi pra ele (ex.: "Cliente sem interesse") continua
    // contando no Custo por Lead.
    const roles = [UserRole.DIRETOR, UserRole.SUPERINTENDENTE, UserRole.GERENTE_GERAL, UserRole.GERENTE, UserRole.CORRETOR];

    const qb = this.userRepo
      .createQueryBuilder("user")
      // O join já filtra por leads PAGOS (anúncio/formulário) — oferta do corretor não conta.
      .leftJoin(Lead, "lead", "lead.responsavelId = user.id AND lead.source IN (:...pagos)", { pagos: LEADS_PAGOS })
      .select("user.id", "responsavelId")
      .addSelect("user.name", "nome")
      .addSelect("user.role", "role")
      .addSelect(
        "COUNT(lead.id) FILTER (WHERE lead.status = :venda AND lead.dataVenda BETWEEN :start AND :end)",
        "vendas"
      )
      .addSelect("COUNT(lead.id) FILTER (WHERE lead.createdAt BETWEEN :start AND :end)", "leads")
      .addSelect(
        "COALESCE(SUM(lead.valorVenda) FILTER (WHERE lead.status = :venda AND lead.dataVenda BETWEEN :start AND :end), 0)",
        "vgv"
      )
      .where("user.role IN (:...roles)", { roles })
      .andWhere("user.active = true")
      .andWhere("user.empresaId IS NULL")
      .setParameters({ venda: LeadStatus.VENDA_GANHA, start, end });

    if (scopeIds !== null) qb.andWhere("user.id IN (:...ids)", { ids: scopeIds });

    const rows = await qb.groupBy("user.id").orderBy("leads", "DESC").getRawMany();
    // Diretor vê também os leads pagos SEM responsável (senão somem do custo).
    if (scopeIds === null) {
      const semDono = await this.leadsRepo
        .createQueryBuilder("lead")
        .select("COUNT(lead.id)", "leads")
        .where("lead.responsavelId IS NULL")
        .andWhere("lead.source IN (:...pagos)", { pagos: LEADS_PAGOS })
        .andWhere("lead.createdAt BETWEEN :start AND :end", { start, end })
        .getRawOne<{ leads: string }>();
      const n = Number(semDono?.leads) || 0;
      if (n) rows.push({ responsavelId: null, nome: "Sem responsável", role: "", leads: n, vendas: 0, vgv: 0 });
    }
    return rows.map((r) => ({
      responsavelId: r.responsavelId,
      nome: r.nome,
      role: r.role,
      leads: Number(r.leads) || 0,
      vendas: Number(r.vendas) || 0,
      vgv: Number(r.vgv) || 0,
    }));
  }

  /**
   * Leads pagos por DIA do mês (01..fim). Para o gráfico diário de gasto × custo
   * por lead na aba Custo por Lead — ver dias fracos e ajustar/cancelar o anúncio.
   * Escopado por equipe. Só leads pagos (anúncio/formulário).
   * ponytail: agrupa pelo dia bruto (mesmo fuso das faixas usadas no resto do app);
   * se leads na virada da meia-noite caírem no dia errado, aplicar AT TIME ZONE.
   */
  async getDaily(user: User, year: number, month: number) {
    const scopeIds = await this.users.getScopeIds(user);
    const targetYear = year || new Date().getFullYear();
    const start = new Date(targetYear, month - 1, 1);
    const end = new Date(targetYear, month, 0, 23, 59, 59, 999);

    const qb = this.leadsRepo
      .createQueryBuilder("lead")
      .select("EXTRACT(DAY FROM lead.createdAt)", "dia")
      .addSelect("COUNT(lead.id)", "leads")
      .where("lead.createdAt BETWEEN :start AND :end", { start, end })
      .andWhere("lead.source IN (:...pagos)", { pagos: LEADS_PAGOS })
      .groupBy("dia");

    if (scopeIds !== null) qb.andWhere("lead.responsavelId IN (:...ids)", { ids: scopeIds });

    const rows = await qb.getRawMany();
    return rows.map((r) => ({ dia: Number(r.dia), leads: Number(r.leads) || 0 }));
  }

  async getMonthlyData(user: User, year?: number) {
    const escopo = await this.scopeWhere(user);
    const base = { ...escopo, source: Not(In(FORA_DO_PAINEL)) };
    const targetYear = year || new Date().getFullYear();
    const months = [];
    // Jan–Dez do ano escolhido (12 meses).
    for (let m = 0; m < 12; m++) {
      const start = new Date(targetYear, m, 1);
      const end = new Date(targetYear, m + 1, 0, 23, 59, 59, 999);

      const [leads, vendas, visitas] = await Promise.all([
        this.leadsRepo.count({ where: { ...base, createdAt: Between(start, end) } }),
        // Venda/visita de qualquer origem (lead de time que vendeu é venda — 03/10/2026).
        this.leadsRepo.count({ where: { ...escopo, status: LeadStatus.VENDA_GANHA, dataVenda: Between(start, end) as any } }),
        this.leadsRepo.count({ where: { ...escopo, status: LeadStatus.VISITA_REALIZADA, updatedAt: Between(start, end) } }),
      ]);

      months.push({
        month: start.toLocaleDateString("pt-BR", { month: "short" }),
        leads,
        vendas,
        visitas,
      });
    }
    return months;
  }

  /**
   * VGV do período (mês específico ou ano todo): soma de valorVenda das vendas
   * ganhas, e a contagem de vendas. Escopado por equipe.
   */
  async getPeriodVgv(user: User, year: number, month?: number) {
    const scopeIds = await this.users.getScopeIds(user);
    const targetYear = year || new Date().getFullYear();
    const start = month ? new Date(targetYear, month - 1, 1) : new Date(targetYear, 0, 1);
    const end = month
      ? new Date(targetYear, month, 0, 23, 59, 59, 999)
      : new Date(targetYear, 11, 31, 23, 59, 59, 999);

    const qb = this.leadsRepo
      .createQueryBuilder("lead")
      .select("COALESCE(SUM(lead.valorVenda), 0)", "total")
      .addSelect("COUNT(lead.id)", "vendas")
      .where("lead.status = :venda", { venda: LeadStatus.VENDA_GANHA })
      .andWhere("lead.dataVenda BETWEEN :start AND :end", { start, end });

    if (scopeIds !== null) {
      qb.andWhere("lead.responsavelId IN (:...ids)", { ids: scopeIds });
    }

    const row = await qb.getRawOne();
    return { total: Number(row?.total) || 0, vendas: Number(row?.vendas) || 0 };
  }

  /**
   * Campeão do período (mês específico ou o ano todo): corretor com maior VGV
   * (soma de valorVenda das vendas ganhas). Empate desempata por nº de vendas.
   * Escopado por equipe. Retorna null se ninguém tiver venda no período.
   */
  async getChampion(user: User, year: number, month?: number) {
    const scopeIds = await this.users.getScopeIds(user);
    const targetYear = year || new Date().getFullYear();
    const start = month ? new Date(targetYear, month - 1, 1) : new Date(targetYear, 0, 1);
    const end = month
      ? new Date(targetYear, month, 0, 23, 59, 59, 999)
      : new Date(targetYear, 11, 31, 23, 59, 59, 999);

    const qb = this.userRepo
      .createQueryBuilder("user")
      .innerJoin(Lead, "lead", "lead.responsavelId = user.id")
      .select("user.id", "responsavelId")
      .addSelect("user.name", "nome")
      .addSelect("(user.avatar IS NOT NULL)", "hasAvatar")
      .addSelect("COALESCE(SUM(lead.valorVenda), 0)", "vgv")
      .addSelect("COUNT(lead.id)", "vendas")
      .where("lead.status = :venda", { venda: LeadStatus.VENDA_GANHA })
      .andWhere("lead.dataVenda BETWEEN :start AND :end", { start, end })
      // Empresa parceira (corretor + empresaId) não entra como campeão.
      .andWhere("user.empresaId IS NULL")
      .groupBy("user.id")
      .orderBy("vgv", "DESC")
      .addOrderBy("vendas", "DESC")
      .limit(1);

    if (scopeIds !== null) {
      qb.andWhere("user.id IN (:...ids)", { ids: scopeIds });
    }

    const row = await qb.getRawOne();
    if (!row) return null;
    return {
      responsavelId: row.responsavelId,
      nome: row.nome,
      hasAvatar: row.hasAvatar === true || row.hasAvatar === "t" || row.hasAvatar === "true",
      vgv: Number(row.vgv) || 0,
      vendas: Number(row.vendas) || 0,
    };
  }

  /**
   * Follow-ups automáticos que a IA disparou (registrados no histórico do lead).
   * Traz nome + telefone + quando, para o Diretor/gestor ver e clicar direto na
   * conversa. Escopado por equipe. Segue a mesma regra do VGV: mês específico ou,
   * sem mês, o ANO todo consolidado. `total` = quantidade no período (para o card).
   */
  async getFollowups(user: User, year: number, month?: number) {
    const scopeIds = await this.users.getScopeIds(user);
    const targetYear = year || new Date().getFullYear();
    const start = month ? new Date(targetYear, month - 1, 1) : new Date(targetYear, 0, 1);
    const end = month
      ? new Date(targetYear, month, 0, 23, 59, 59, 999)
      : new Date(targetYear, 11, 31, 23, 59, 59, 999);
    const LIKE = "Follow-up automático%";

    const listQb = this.leadsRepo.manager
      .createQueryBuilder(LeadHistory, "h")
      .innerJoin(Lead, "lead", "lead.id = h.leadId")
      .select("h.id", "id")
      .addSelect("h.createdAt", "at")
      .addSelect("h.leadId", "leadId")
      .addSelect("lead.name", "nome")
      .addSelect("lead.phone", "phone")
      .addSelect("lead.whatsapp", "whatsapp")
      .where("h.type = :t", { t: LeadHistoryType.CONTATO })
      .andWhere("h.description LIKE :d", { d: LIKE })
      .andWhere("h.createdAt BETWEEN :start AND :end", { start, end })
      .orderBy("h.createdAt", "DESC")
      .limit(30);

    const countQb = this.leadsRepo.manager
      .createQueryBuilder(LeadHistory, "h")
      .innerJoin(Lead, "lead", "lead.id = h.leadId")
      .where("h.type = :t", { t: LeadHistoryType.CONTATO })
      .andWhere("h.description LIKE :d", { d: LIKE })
      .andWhere("h.createdAt BETWEEN :start AND :end", { start, end });

    if (scopeIds !== null) {
      listQb.andWhere("lead.responsavelId IN (:...ids)", { ids: scopeIds });
      countQb.andWhere("lead.responsavelId IN (:...ids)", { ids: scopeIds });
    }

    const [rows, total] = await Promise.all([listQb.getRawMany(), countQb.getCount()]);
    const items = rows.map((r) => ({
      id: r.id,
      leadId: r.leadId,
      nome: r.nome as string,
      phone: (r.phone || r.whatsapp || "") as string,
      at: r.at as Date,
    }));
    return { items, total };
  }

  async getAlerts(user: User) {
    const base = await this.scopeWhere(user);

    const [semAtendimento, [semContato, semContatoTotal]] = await Promise.all([
      this.leadsRepo.find({
        where: { ...base, status: LeadStatus.NOVO_LEAD, lastContactAt: IsNull() },
        relations: ["responsavel"],
        order: { createdAt: "ASC" },
        take: 20,
      }),
      // findAndCount: lista os 20 mais antigos + o TOTAL verdadeiro.
      this.leadsRepo.findAndCount({
        // Sem contato conforme a etapa (3 / 7 agendamento / 15 depois da visita; venda não conta).
        where: semContatoWhere(base, 3),
        relations: ["responsavel"],
        order: { lastContactAt: "ASC" },
        take: 20,
      }),
    ]);

    // Best-effort: se a consulta falhar, o sino segue com os outros avisos.
    const { itens: responderam, total: responderamTotal } = await this.getClientesResponderam(user).catch((err) => {
      console.warn(`Alertas (responderam) falhou: ${(err as Error).message}`);
      return { itens: [], total: 0 } as Awaited<ReturnType<DashboardService["getClientesResponderam"]>>;
    });
    const visitasIA = await this.getVisitasIA(user).catch((err) => {
      console.warn(`Alertas (visitas IA) falhou: ${(err as Error).message}`);
      return [] as Awaited<ReturnType<DashboardService["getVisitasIA"]>>;
    });
    return { semAtendimento, semContato, semContatoTotal, responderam, responderamTotal, visitasIA };
  }

  /**
   * "Cartão" das visitas que a IA agendou FORA do plantão (ainda por acontecer):
   * nome, telefone e data. Corretor vê as dele; gestor, as da equipe; Diretor, todas
   * (inclusive as que ainda não têm corretor — esperando o plantão abrir).
   */
  private async getVisitasIA(user: User) {
    const ids = await this.users.getScopeIds(user);
    if (ids !== null && ids.length === 0) return [];
    const where: any = {
      status: AppointmentStatus.AGENDADO,
      scheduledAt: MoreThan(new Date()),
      notes: Like(`%${MARCA_VISITA_IA}%`),
      // Lead excluído (leadId vira null): a visita não tem mais cliente — não avisa.
      leadId: Not(IsNull()),
    };
    if (ids !== null) where.userId = In(ids);
    const appts = await this.leadsRepo.manager.getRepository(Appointment).find({
      where,
      relations: ["lead", "user"],
      order: { scheduledAt: "ASC" },
      take: 50,
    });
    return appts.map((a) => ({
      id: a.id,
      leadId: a.leadId,
      nome: a.lead?.name ?? a.title.replace(/^Visita — /, ""),
      phone: a.lead?.phone || a.lead?.whatsapp || "",
      scheduledAt: a.scheduledAt,
      local: a.location || "",
      corretor: a.user?.name ?? null,
    }));
  }

  /**
   * Clientes que RESPONDERAM e ainda estão sem resposta de gente (ex.: responderam
   * o follow-up automático). A última mensagem "humana" da conversa (ignora a IA)
   * é do cliente, nos últimos 7 dias. Traz o texto que o cliente mandou. Escopo por equipe.
   */
  private async getClientesResponderam(user: User) {
    const ids = await this.users.getScopeIds(user);
    const params: any[] = [subDays(new Date(), 7)];
    let escopo = "";
    if (ids !== null) {
      if (ids.length === 0) return { itens: [], total: 0 };
      params.push(ids);
      escopo = `AND l."responsavelId" = ANY($2)`;
    }
    const rows: any[] = await this.leadsRepo.manager.query(
      `SELECT l.id AS "leadId", l.name AS nome, m.content AS mensagem, m."mediaType" AS "mediaType", m."createdAt" AS at,
              COUNT(*) OVER() AS total
         FROM conversations c
         JOIN leads l ON l.id = c."leadId"
         JOIN LATERAL (
           SELECT mm.content, mm.direction, mm."mediaType", mm."createdAt"
             FROM messages mm
            WHERE mm."conversationId" = c.id AND NOT (mm.direction = 'out' AND mm."isAI" = true)
            ORDER BY mm."createdAt" DESC
            LIMIT 1
         ) m ON true
        WHERE c."naoLead" = false AND c."isGroup" = false
          AND m.direction = 'in' AND m."createdAt" > $1
          AND l.status NOT IN ('venda_ganha', 'venda_perdida')
          ${escopo}
        ORDER BY m."createdAt" DESC
        LIMIT 200`,
      params
    );
    // Lista até 200 (o selo verde do card do Kanban usa essa lista) + total verdadeiro.
    const total = rows.length ? Number(rows[0].total) : 0;
    const itens = rows.map((r) => ({
      leadId: r.leadId as string,
      nome: r.nome as string,
      mensagem: ((r.mensagem as string) || (r.mediaType ? `[${r.mediaType}]` : "")).slice(0, 120),
      at: r.at as Date,
    }));
    return { itens, total };
  }
}
