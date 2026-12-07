import { Injectable, Logger } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { IsNull, Repository } from "typeorm";
import { Cron } from "@nestjs/schedule";
import { User, UserRole } from "../users/user.entity";
import { descendantIds } from "../../common/hierarchy";
import { hojeSP } from "../plantao/plantao.service";
import { StorageService } from "../storage/storage.service";
import { lerFoto } from "../investimento/tathy-relatorio";
import { DadosTime, LinhaCorretor, leituraDoTime, montarPlanilhaTime, montarRelatorioTime, pontos, totaisDoTime } from "./relatorio-gerentes";

/**
 * Limpeza de 29/11 (leads sem WhatsApp): a lista saiu da memória depois de apagar — ficou só por
 * corretor (os 8 com mais remoções; o resto somou 290). Só aparece no relatório da semana de 23–29/11.
 */
const LIMPEZA_2911 = { total: 1731, inicioSemana: "2026-11-23", porCorretor: {
  "rafael dos santos martins": 948, "yoichi takeuchi": 126, "isaac mesquita": 109, "priscila de pinho lourenço": 77,
  "angela da silva faria de carvalho": 60, "jorge henrique lima corrêa": 54, "mariana oliveira pereira": 42, "cleofas junior guimarães leite": 25,
} as Record<string, number> };

const ROLES_GERENTE = [UserRole.GERENTE, UserRole.GERENTE_GERAL, UserRole.SUPERINTENDENTE];
const br = (iso: string) => iso.split("-").reverse().join("/");

/** Semana fechada anterior (segunda a domingo, Brasília). */
export function semanaAnterior(hoje = hojeSP()): { ini: string; fim: string } {
  const d = new Date(`${hoje}T12:00:00Z`);
  const dow = (d.getUTCDay() + 6) % 7; // segunda = 0
  const seg = new Date(d.getTime() - (dow + 7) * 86400000);
  const dom = new Date(seg.getTime() + 6 * 86400000);
  return { ini: seg.toISOString().slice(0, 10), fim: dom.toISOString().slice(0, 10) };
}

@Injectable()
export class RelatorioGerentesService {
  private readonly logger = new Logger(RelatorioGerentesService.name);

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly storage: StorageService
  ) {}

  /** Gerentes com time de corretores + o time de cada um (só os descendentes dele). */
  async gerentes() {
    const todos = await this.users.find();
    // Usuário de teste ("Teste ger vendas", "teste corretor"...) não entra (Rodrigo 30/11).
    const ativos = todos.filter((u) => u.active !== false && !u.empresaId && !/teste/i.test(`${u.name} ${u.email}`));
    return ativos
      .filter((u) => ROLES_GERENTE.includes(u.role))
      .map((g) => {
        const ids = new Set(descendantIds(todos as any, g.id));
        const corretores = ativos.filter((u) => u.role === UserRole.CORRETOR && ids.has(u.id));
        return { id: g.id, nome: g.name.trim(), email: g.email, avatar: g.avatar, corretores };
      })
      .filter((g) => g.corretores.length > 0)
      .sort((a, b) => a.nome.localeCompare(b.nome));
  }

  /** Números da semana de cada corretor. */
  private async linhas(corretores: User[], ini: string, fim: string, comLimpeza: boolean): Promise<LinhaCorretor[]> {
    if (!corretores.length) return [];
    const de = new Date(`${ini}T00:00:00-03:00`);
    const ate = new Date(new Date(`${fim}T00:00:00-03:00`).getTime() + 86400000);
    const q = (sql: string) => `(${sql})::int`;
    const hist = (status: string) => q(`SELECT count(DISTINCT h."leadId") FROM lead_history h WHERE h."userId"::text = u.id::text AND h."toStatus" IN (${status}) AND h."createdAt" >= $1 AND h."createdAt" < $2`);
    const fila = (extra: string) => q(`SELECT count(DISTINCT a."leadId") FROM lead_queue_assignments a WHERE a."assignedToId" = u.id::text AND a."assignedAt" >= $1 AND a."assignedAt" < $2 ${extra}`);
    const rows: any[] = await this.users.query(
      `SELECT u.id, u.name,
         ${q(`SELECT count(*) FROM leads l WHERE l."responsavelId"::text = u.id::text AND l."createdAt" >= $1 AND l."createdAt" < $2`)} AS novos,
         ${fila("")} AS fila,
         ${fila(`AND a.status = 'atendido'`)} AS atendidos,
         ${fila(`AND a.status = 'expirado'`)} AS estourou,
         ${hist(`'agendamento','visita_agendada'`)} AS agendamentos,
         ${hist(`'visita_realizada'`)} AS visitas,
         ${hist(`'venda_ganha'`)} AS vendas,
         ${q(`SELECT count(*) FROM leads l WHERE l."perdaCorretorId"::text = u.id::text AND l."perdaEm" >= $1 AND l."perdaEm" < $2`)} AS "semInteresse",
         ${q(`SELECT count(DISTINCT c.data) FROM plantao_checkins c WHERE c."userId"::text = u.id::text AND c.data >= $3 AND c.data <= $4`)} AS plantoes,
         ${q(`SELECT count(*) FROM leads l WHERE l."responsavelId"::text = u.id::text AND l.status::text = 'novo_lead' AND l."lastContactAt" IS NULL`)} AS parados,
         ${q(`SELECT count(*) FROM lead_history h WHERE h."userId"::text = u.id::text AND h.description LIKE 'Bolsão: pego por%' AND h."createdAt" >= $1 AND h."createdAt" < $2`)} AS bolsao,
         ${q(`SELECT count(*) FROM leads l WHERE l."bolsaoDeId" = u.id::text AND l."bolsaoEm" >= $1 AND l."bolsaoEm" < $2`)} AS "bolsaoPerdeu"
       FROM users u WHERE u.id::text = ANY($5)`,
      [de, ate, ini, fim, corretores.map((c) => c.id)]
    );
    return rows.map((r) => ({
      id: String(r.id),
      nome: String(r.name || "").trim(),
      novos: r.novos, fila: r.fila, atendidos: r.atendidos, estourou: r.estourou, agendamentos: r.agendamentos, visitas: r.visitas,
      vendas: r.vendas, semInteresse: r.semInteresse, plantoes: r.plantoes, parados: r.parados, bolsao: r.bolsao, bolsaoPerdeu: r.bolsaoPerdeu,
      removidosSemZap: comLimpeza ? LIMPEZA_2911.porCorretor[String(r.name || "").trim().toLowerCase()] || 0 : 0,
    }));
  }

  async dadosDoGerente(gerenteId: string, semana = semanaAnterior()): Promise<{ gerente: { id: string; nome: string; email: string }; dados: DadosTime } | null> {
    const g = (await this.gerentes()).find((x) => x.id === gerenteId);
    if (!g) return null;
    const comLimpeza = semana.ini === LIMPEZA_2911.inicioSemana;
    const ids = g.corretores.map((c) => c.id);
    const de = new Date(`${semana.ini}T00:00:00-03:00`);
    const ate = new Date(new Date(`${semana.fim}T00:00:00-03:00`).getTime() + 86400000);
    // Só números (Rodrigo 30/11): nenhum nome/telefone de cliente sai no relatório.
    const semInteresse: { motivo: string; n: number }[] = await this.users.query(
      `SELECT COALESCE(NULLIF(trim(l."perdaMotivo"), ''), 'Sem motivo informado') AS motivo, count(*)::int AS n
         FROM leads l
        WHERE l."perdaCorretorId"::text = ANY($1) AND l."perdaEm" >= $2 AND l."perdaEm" < $3
        GROUP BY 1`,
      [ids, de, ate]
    );
    // Funil e membros do MÊS da semana (mesma conta da tela Time: leads pagos criados no mês).
    const mesIni = new Date(`${semana.fim.slice(0, 7)}-01T00:00:00-03:00`);
    const [a, m] = semana.fim.split("-").map(Number);
    const mesFim = new Date(`${m === 12 ? a + 1 : a}-${String(m === 12 ? 1 : m + 1).padStart(2, "0")}-01T00:00:00-03:00`);
    const doMes: any[] = await this.users.query(
      `SELECT l."responsavelId"::text AS uid, l.status::text AS status, count(*)::int AS n FROM leads l
        WHERE l."responsavelId"::text = ANY($1) AND l."createdAt" >= $2 AND l."createdAt" < $3 AND l.source::text IN ('anuncio','formulario_meta')
        GROUP BY 1, 2`,
      [ids, mesIni, mesFim]
    );
    const funil = new Map<string, number>();
    for (const r of doMes) funil.set(r.status, (funil.get(r.status) || 0) + r.n);
    const dados: DadosTime = {
      gerente: g.nome,
      inicio: br(semana.ini),
      fim: br(semana.fim),
      corretores: await this.linhas(g.corretores, semana.ini, semana.fim, comLimpeza),
      ...(comLimpeza ? { limpezaTotalEmpresa: LIMPEZA_2911.total } : {}),
      semInteresseMotivos: semInteresse.map((r) => ({ motivo: String(r.motivo).trim(), n: Number(r.n) || 0 })),
      mesNome: new Date(`${semana.fim}T12:00:00Z`).toLocaleDateString("pt-BR", { month: "long", year: "numeric", timeZone: "UTC" }),
      funil: [...funil.entries()].map(([status, count]) => ({ status, count })),
      membros: g.corretores
        .map((c) => {
          const rs = doMes.filter((r) => r.uid === c.id);
          return { nome: c.name.trim(), leads: rs.reduce((s, r) => s + r.n, 0), vendas: rs.filter((r) => r.status === "venda_ganha").reduce((s, r) => s + r.n, 0) };
        })
        .sort((x, y) => y.leads - x.leads || x.nome.localeCompare(y.nome)),
    };
    // Fotos (Rodrigo 07/12): só quem tem foto vai ao armazenamento (R2).
    dados.fotos = { gerente: await lerFoto(this.storage, g.avatar) };
    for (const c of g.corretores) if (c.avatar) dados.fotos[c.id] = await lerFoto(this.storage, c.avatar);
    return { gerente: { id: g.id, nome: g.nome, email: g.email }, dados };
  }

  async arquivos(gerenteId: string) {
    const r = await this.dadosDoGerente(gerenteId);
    if (!r) return null;
    return { ...r, pdf: await montarRelatorioTime(r.dados), xlsx: montarPlanilhaTime(r.dados) };
  }

  /** Toda segunda 9h30 (Rodrigo 30/11; o relatório dele, da Tathy, é às 9h). Diretor em cópia. */
  @Cron("30 9 * * 1", { timeZone: "America/Sao_Paulo" })
  async segunda() {
    const dir = await this.users.findOne({ where: { role: UserRole.DIRETOR, empresaId: IsNull() }, order: { createdAt: "ASC" } });
    const r = await this.enviar(dir?.email || "").catch((e) => [{ ok: false, erro: e.message }]);
    const falhas = r.filter((x: any) => !x.ok);
    if (falhas.length) this.logger.warn(`Relatório dos gerentes: ${falhas.length} falha(s): ${falhas.map((x: any) => x.erro).join(" | ").slice(0, 300)}`);
  }

  /** Envio único pedido pelo Rodrigo: hoje, 30/11/2026 às 13h (depois, só as segundas 9h30). */
  @Cron("0 13 * * *", { timeZone: "America/Sao_Paulo" })
  async envioUnico3011() {
    // ponytail: data fixa; apagar este método depois de 30/11/2026.
    if (hojeSP() === "2026-11-30") await this.segunda();
  }

  /**
   * Manda por e-mail (Resend) o relatório de cada gerente — só o time dele — com o Diretor em cópia.
   * `ids` limita os gerentes; `para` troca o destinatário (teste: vai só pra esse e-mail, sem cópia).
   */
  async enviar(copia: string, ids?: string[], para?: string) {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) return [{ ok: false, erro: "RESEND_API_KEY não configurado no servidor." }];
    const lista = (await this.gerentes()).filter((g) => !ids?.length || ids.includes(g.id));
    const res: { gerente: string; para: string; ok: boolean; erro?: string }[] = [];
    for (const g of lista) {
      const a = await this.arquivos(g.id);
      if (!a) continue;
      const d = a.dados;
      const t = totaisDoTime(d.corretores);
      const top = [...d.corretores].sort((x, y) => pontos(y) - pontos(x)).filter((c) => pontos(c) > 0).slice(0, 3);
      const { atencao } = leituraDoTime(d.corretores);
      const destino = para || g.email;
      const arq = `${d.inicio.slice(0, 5).replace("/", "-")}-a-${d.fim.slice(0, 5).replace("/", "-")}`;
      const linha = (rot: string, v: string | number) => `<tr><td style="padding:5px 14px 5px 0;color:#a59b8a">${rot}</td><td style="padding:5px 0;text-align:right"><b>${v}</b></td></tr>`;
      const html = `<div style="font-family:Arial,sans-serif;background:#0b0a08;color:#f4ede0;padding:24px;border-radius:12px;max-width:620px">
        <div style="color:#d9ad55;font-weight:bold">Kayser One · Relatório semanal do time</div>
        <h2 style="margin:6px 0 4px">Equipe ${g.nome}</h2>
        <div style="color:#a59b8a">Semana de ${d.inicio} a ${d.fim} · ${d.corretores.length} corretor(es) · apresentação em PDF e planilha em anexo</div>
        <table style="margin-top:16px;border-collapse:collapse;color:#f4ede0;font-size:14px">
          ${linha("Leads da fila", `${t.fila} (${t.atendidos} atendidos no prazo)`)}
          ${linha("Agendamentos", t.agendamentos)}
          ${linha("Visitas realizadas", t.visitas)}
          ${linha("Vendas", t.vendas)}
          ${linha("Passaram por tempo (15 min)", t.estourou)}
          ${linha("Parados em Novo Lead hoje", t.parados)}
          ${d.limpezaTotalEmpresa != null ? linha("Removidos sem WhatsApp (29/11)", t.removidosSemZap) : ""}
        </table>
        ${top.length ? `<p style="margin-top:16px"><b style="color:#d9ad55">Pódio:</b> ${top.map((c, i) => `${i + 1}º ${c.nome} (${pontos(c)} pts)`).join(" · ")}</p>` : ""}
        <ul style="color:#f4ede0">${atencao.slice(0, 3).map((l) => `<li>${l}</li>`).join("")}</ul>
        <div style="color:#a59b8a;font-size:12px;margin-top:16px">Gerado pelo Kayser One com os dados do sistema. Dúvidas: fale com a Diretoria.</div>
      </div>`;
      try {
        const r = await fetch("https://api.resend.com/emails", {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            from: process.env.SUPPORT_FROM || "K1 <onboarding@resend.dev>",
            to: destino,
            ...(para || !copia ? {} : { cc: copia }),
            subject: `Relatório semanal — Equipe ${g.nome} — ${d.inicio} a ${d.fim}`,
            html,
            attachments: [
              { filename: `Relatorio-equipe-${arq}.pdf`, content: Buffer.from(a.pdf).toString("base64") },
              { filename: `Ranking-equipe-${arq}.xlsx`, content: Buffer.from(a.xlsx).toString("base64") },
            ],
          }),
        });
        res.push({ gerente: g.nome, para: destino, ok: r.ok, ...(r.ok ? {} : { erro: `Resend ${r.status}: ${(await r.text()).slice(0, 160)}` }) });
      } catch (e: any) {
        res.push({ gerente: g.nome, para: destino, ok: false, erro: e.message });
      }
      await new Promise((ok) => setTimeout(ok, 600)); // Resend: até 2 e-mails/s
    }
    this.logger.log(`Relatório dos gerentes: ${res.filter((r) => r.ok).length}/${res.length} enviados.`);
    return res;
  }
}
