import { Injectable, NotFoundException, ForbiddenException, BadRequestException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { Repository, Not, In } from "typeorm";
import { Lead, LeadStatus } from "../leads/lead.entity";
import { Appointment, AppointmentStatus, AppointmentType } from "../appointments/appointment.entity";

/** Marca do compromisso criado pelo Kanban (pra trocar a data sem duplicar). */
export const MARCA_AGENDAMENTO_KANBAN = "Agendado pelo Kanban";
import { User } from "../users/user.entity";
import { LeadsService } from "../leads/leads.service";
import { UsersService } from "../users/users.service";
import { KanbanColumnEntity } from "./kanban-column.entity";
import { prazoBolsao, FILA_NORMAL_DESDE, SLA_ANUNCIO_DESDE, ehLeadDeAnuncio } from "../../common/prazo-bolsao";

// Colunas padrão — usadas apenas para semear o banco na primeira vez.
export const KANBAN_COLUMNS = [
  { key: "novo_lead", title: "Novo Lead", emoji: "🆕", color: "#6366f1" },
  { key: "primeiro_contato", title: "Primeiro Contato", emoji: "💬", color: "#8b5cf6" },
  { key: "em_atendimento", title: "Em Atendimento", emoji: "📞", color: "#3b82f6" },
  { key: "documentacao", title: "Documentação", emoji: "📄", color: "#06b6d4" },
  { key: "agendamento", title: "Agendamento", emoji: "📅", color: "#10b981" },
  { key: "visita_agendada", title: "Visita Agendada", emoji: "🏢", color: "#f59e0b" },
  { key: "visita_realizada", title: "Visita Realizada", emoji: "✅", color: "#84cc16" },
  { key: "simulacao", title: "Simulação", emoji: "💰", color: "#f97316" },
  { key: "subida_pasta", title: "Subida de Pasta", emoji: "📂", color: "#ec4899" },
  { key: "aprovacao", title: "Aprovação", emoji: "👍", color: "#22c55e" },
  { key: "reprovacao", title: "Reprovação", emoji: "👎", color: "#f97316" },
  { key: "venda_ganha", title: "Venda Ganha", emoji: "🎉", color: "#16a34a" },
  { key: "venda_perdida", title: "Venda Perdida", emoji: "❌", color: "#ef4444" },
];

/** Gerente pra cima (Diretor, Superintendente, Gerente Geral, Gerente). */
export function ehGestor(user?: { role?: string } | null): boolean {
  return !!user && ["diretor", "superintendente", "gerente_geral", "gerente"].includes(String(user.role));
}

@Injectable()
export class KanbanService {
  constructor(
    @InjectRepository(Lead)
    private readonly leadsRepo: Repository<Lead>,
    @InjectRepository(KanbanColumnEntity)
    private readonly columnsRepo: Repository<KanbanColumnEntity>,
    private readonly leadsService: LeadsService,
    private readonly users: UsersService
  ) {}

  /** Semeia as colunas padrão na primeira vez que o board é acessado. */
  private async ensureSeeded() {
    const count = await this.columnsRepo.count();
    if (count === 0) {
      const cols = KANBAN_COLUMNS.map((c, i) =>
        this.columnsRepo.create({ ...c, position: i })
      );
      await this.columnsRepo.save(cols);
    }
  }

  async listColumns() {
    await this.ensureSeeded();
    return this.columnsRepo.find({ order: { position: "ASC" } });
  }

  async getBoard(user: User, fila?: "normal" | "swat" | "sdr") {
    // Corretor não vê as colunas marcadas "só gerente pra cima".
    const columns = (await this.listColumns()).filter((c) => !c.somenteGestores || ehGestor(user));
    // Escopo por equipe: Diretor (null) vê todos; demais veem só a sua equipe.
    const scopeIds = await this.users.getScopeIds(user);
    const where: any = scopeIds === null ? {} : { responsavelId: In(scopeIds) };
    // Kanban SWAT (11/11): leads SWAT num quadro separado. Sem `fila` = todos (painéis/relatórios).
    // Kanban SDR (01/12): idem, leads da fila SDR.
    if (fila) {
      where.swat = fila === "swat";
      if (fila !== "swat") where.sdr = fila === "sdr";
    }
    const leads = await this.leadsRepo.find({
      where,
      relations: ["responsavel"],
      order: { kanbanOrder: "ASC", updatedAt: "DESC" },
    });

    // Data em que cada lead ENTROU na coluna atual (última mudança para o status
    // atual, do histórico). Serve pro feedback: "há quanto tempo está nesta etapa".
    // Best-effort: em sqlite/sem histórico cai no updatedAt.
    const ids = leads.map((l) => l.id);
    const sinceMap = new Map<string, Date>();
    if (ids.length) {
      try {
        const rows: { id: string; dt: Date }[] = await this.leadsRepo.manager.query(
          `SELECT lh."leadId" AS id, MAX(lh."createdAt") AS dt
             FROM lead_history lh
             JOIN leads l ON l.id = lh."leadId" AND lh."toStatus" = l.status
            WHERE lh."leadId" = ANY($1)
            GROUP BY lh."leadId"`,
          [ids]
        );
        for (const r of rows) sinceMap.set(r.id, r.dt);
      } catch {
        /* sem histórico/sqlite — usa updatedAt no fallback abaixo */
      }
    }
    // Fila normal (23/11): quando chegou pro corretor — o relógio do Bolsão conta daí também.
    const chegouNormal = new Map<string, Date>();
    if (ids.length) {
      try {
        const rows: { id: string; dt: Date }[] = await this.leadsRepo.manager.query(
          `SELECT "leadId" AS id, MAX("assignedAt") AS dt FROM lead_queue_assignments
            WHERE swat = false AND "leadId" = ANY($1) AND "assignedAt" >= $2 GROUP BY "leadId"`,
          [ids, FILA_NORMAL_DESDE]
        );
        for (const r of rows) chegouNormal.set(r.id, new Date(r.dt));
      } catch {
        /* sqlite/testes */
      }
    }
    const relogio = (l: any) => {
      if (l.bolsao) return null;
      const base = new Date(l.etapaDesde ?? l.createdAt);
      if (l.swat) return prazoBolsao(l.status, base);
      const chegou = chegouNormal.get(l.id);
      if (!chegou && !ehLeadDeAnuncio(l)) return null; // não é anúncio nem veio da fila
      // Mesma conta do cron: maior entre etapa, chegada pela fila e início do SLA de anúncio.
      const t = Math.max(base.getTime(), chegou?.getTime() ?? 0, new Date(SLA_ANUNCIO_DESDE).getTime());
      return prazoBolsao(l.status, new Date(t));
    };

    return columns.map((col) => ({
      id: col.key, // o front usa como status (drag & drop)
      columnId: col.id, // id no banco (para editar/remover)
      title: col.title,
      emoji: col.emoji,
      color: col.color,
      somenteGestores: !!col.somenteGestores,
      leads: leads
        .filter((l) => l.status === col.key)
        .map((l) => ({
          ...l,
          stageSince: sinceMap.get(l.id) ?? l.updatedAt,
          // SWAT e fila normal: quando o relógio zera e o lead cai no Bolsão (mesma conta do cron).
          prazoBolsao: relogio(l),
        })),
    }));
  }

  /** Sino de venda: quem entrou em "Venda Ganha" nos últimos 10 minutos (cada um só vê o próprio time). */
  async vendasRecentes(user: User): Promise<{ id: string; corretor: string | null }[]> {
    const scopeIds = await this.users.getScopeIds(user);
    return this.leadsRepo.manager.query(
      `SELECT h.id, u.name AS corretor
         FROM lead_history h
         JOIN leads l ON l.id = h."leadId"
         LEFT JOIN users u ON u.id = l."responsavelId"
        WHERE h."toStatus" = 'venda_ganha' AND l.status::text = 'venda_ganha'
          AND h."createdAt" > now() - interval '10 minutes'
          ${scopeIds === null ? "" : 'AND l."responsavelId" = ANY($1)'}
        ORDER BY h."createdAt" DESC LIMIT 5`,
      scopeIds === null ? [] : [scopeIds]
    );
  }

  /** Sino do Escritório K1: vendas das últimas 24 h, só o nome do corretor e a hora (nada do cliente). */
  async vendasEscritorio(): Promise<{ id: string; quem: string | null; quando: Date }[]> {
    return this.leadsRepo.manager.query(
      `SELECT h.id, u.name AS quem, h."createdAt" AS quando
         FROM lead_history h
         JOIN leads l ON l.id = h."leadId"
         LEFT JOIN users u ON u.id = l."responsavelId"
        WHERE h."toStatus" = 'venda_ganha' AND l.status::text = 'venda_ganha'
          AND h."createdAt" > now() - interval '24 hours'
        ORDER BY h."createdAt" DESC LIMIT 20`
    );
  }

  async moveCard(leadId: string, toStatus: string, toOrder: number, user?: User, dataAgendamento?: string, motivo?: string) {
    if (user && !ehGestor(user)) {
      const destino = await this.columnsRepo.findOne({ where: { key: toStatus } });
      if (destino?.somenteGestores) throw new ForbiddenException("Essa coluna é só para gerentes.");
    }
    // Delega ao LeadsService para registrar o histórico da movimentação.
    const r = await this.leadsService.updateStatus(leadId, toStatus, toOrder, user, motivo);
    if (toStatus === LeadStatus.AGENDAMENTO && dataAgendamento) await this.gravarAgendamento(leadId, new Date(dataAgendamento));
    return r;
  }

  /**
   * Dia do agendamento (perguntado no Kanban): grava no lead e põe na Agenda do
   * responsável. Mover de novo pra Agendamento só troca a data (não duplica).
   */
  private async gravarAgendamento(leadId: string, quando: Date) {
    if (isNaN(quando.getTime())) throw new BadRequestException("Data do agendamento inválida.");
    await this.leadsRepo.update(leadId, { dataAgendamento: quando } as any);
    const lead = await this.leadsRepo.findOne({ where: { id: leadId } });
    if (!lead) return;
    const appts = this.leadsRepo.manager.getRepository(Appointment);
    const ja = await appts.findOne({ where: { leadId, notes: MARCA_AGENDAMENTO_KANBAN, status: AppointmentStatus.AGENDADO } });
    if (ja) {
      await appts.update(ja.id, { scheduledAt: quando, userId: lead.responsavelId } as any);
      return;
    }
    await appts.save(
      appts.create({
        title: `Agendamento — ${lead.name}`,
        type: AppointmentType.VISITA,
        status: AppointmentStatus.AGENDADO,
        scheduledAt: quando,
        location: lead.empreendimento || undefined,
        notes: MARCA_AGENDAMENTO_KANBAN,
        leadId,
        userId: lead.responsavelId || undefined,
      })
    );
  }

  /* ---------------- Edição de colunas (somente Diretor) ---------------- */

  private slug(text: string): string {
    return (
      text
        .toLowerCase()
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "") // remove acentos
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "") || "coluna"
    );
  }

  async createColumn(dto: { title: string; emoji?: string; color?: string }) {
    await this.ensureSeeded();
    const base = this.slug(dto.title);
    let key = base;
    let i = 1;
    while (await this.columnsRepo.findOne({ where: { key } })) {
      key = `${base}_${i++}`;
    }
    const max = await this.columnsRepo
      .createQueryBuilder("c")
      .select("MAX(c.position)", "max")
      .getRawOne<{ max: number | string | null }>();
    const col = this.columnsRepo.create({
      key,
      title: dto.title,
      emoji: dto.emoji || "📋",
      color: dto.color || "#6366f1",
      position: Number(max?.max ?? -1) + 1,
    });
    return this.columnsRepo.save(col);
  }

  async updateColumn(id: string, dto: { title?: string; emoji?: string; color?: string; somenteGestores?: boolean }) {
    const col = await this.columnsRepo.findOne({ where: { id } });
    if (!col) throw new NotFoundException("Coluna não encontrada.");
    if (dto.title !== undefined) col.title = dto.title;
    if (dto.emoji !== undefined) col.emoji = dto.emoji;
    if (dto.color !== undefined) col.color = dto.color;
    if (dto.somenteGestores !== undefined) col.somenteGestores = !!dto.somenteGestores;
    return this.columnsRepo.save(col);
  }

  async reorder(ids: string[]) {
    for (let i = 0; i < ids.length; i++) {
      await this.columnsRepo.update({ id: ids[i] }, { position: i });
    }
    return this.listColumns();
  }

  async deleteColumn(id: string) {
    const col = await this.columnsRepo.findOne({ where: { id } });
    if (!col) throw new NotFoundException("Coluna não encontrada.");
    // Move os leads dessa coluna para a primeira coluna restante (evita órfãos).
    const destino = await this.columnsRepo.findOne({
      where: { id: Not(id) },
      order: { position: "ASC" },
    });
    if (destino) {
      await this.leadsRepo.update({ status: col.key }, { status: destino.key });
    }
    await this.columnsRepo.remove(col);
    return { message: "Coluna removida." };
  }
}
