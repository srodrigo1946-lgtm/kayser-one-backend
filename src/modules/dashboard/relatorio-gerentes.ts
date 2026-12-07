import { PDFDocument, PDFFont, PDFPage, StandardFonts, rgb } from "pdf-lib";
import * as XLSX from "xlsx";
import { desenharFoto, embedFoto, limpar } from "../investimento/tathy-relatorio";

/** Excel do time (só os corretores DESTE gerente — Rodrigo 30/11: não misturar gerentes). */
export function montarPlanilhaTime(d: DadosTime): Buffer {
  const cs = [...d.corretores].sort((a, b) => pontos(b) - pontos(a) || a.nome.localeCompare(b.nome));
  const linhas = cs.map((c, i) => ({
    "Posição": i + 1,
    Corretor: c.nome.trim(),
    Pontos: pontos(c),
    "Leads da fila": c.fila,
    "Atendidos no prazo": c.atendidos,
    "Perdeu pela fila (15 min)": c.estourou,
    "Perdeu pro Bolsão (SLA)": c.bolsaoPerdeu,
    "Leads novos": c.novos,
    Agendamentos: c.agendamentos,
    "Visitas realizadas": c.visitas,
    Vendas: c.vendas,
    "Sem interesse": c.semInteresse,
    "Dias de plantão": c.plantoes,
    "Parados em Novo Lead (hoje)": c.parados,
    "Pegou do Bolsão": c.bolsao,
    ...(d.limpezaTotalEmpresa != null ? { "Removidos sem WhatsApp (29/11)": c.removidosSemZap } : {}),
  }));
  const t = totaisDoTime(cs);
  linhas.push({
    "Posição": "" as any, Corretor: "TOTAL DO TIME", Pontos: cs.reduce((a, c) => a + pontos(c), 0), "Leads da fila": t.fila, "Atendidos no prazo": t.atendidos,
    "Perdeu pela fila (15 min)": t.estourou, "Perdeu pro Bolsão (SLA)": t.bolsaoPerdeu, "Leads novos": t.novos, Agendamentos: t.agendamentos, "Visitas realizadas": t.visitas, Vendas: t.vendas,
    "Sem interesse": t.semInteresse, "Dias de plantão": t.plantoes, "Parados em Novo Lead (hoje)": t.parados, "Pegou do Bolsão": t.bolsao,
    ...(d.limpezaTotalEmpresa != null ? { "Removidos sem WhatsApp (29/11)": t.removidosSemZap } : {}),
  });
  const ws = XLSX.utils.json_to_sheet(linhas);
  ws["!cols"] = [{ wch: 8 }, { wch: 34 }, ...Object.keys(linhas[0] || {}).slice(2).map(() => ({ wch: 14 }))];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Ranking do time");
  // Só números: por motivo (por corretor já está no Ranking). Sem nome/telefone de cliente.
  const si = XLSX.utils.json_to_sheet(
    [...(d.semInteresseMotivos ?? [])].sort((a, b) => b.n - a.n).map((m) => ({ Motivo: m.motivo, Quantidade: m.n })),
    { header: ["Motivo", "Quantidade"] }
  );
  si["!cols"] = [{ wch: 60 }, { wch: 12 }];
  XLSX.utils.book_append_sheet(wb, si, "Sem interesse");
  if (d.funil) {
    const tf = d.funil.reduce((a, x) => a + x.count, 0);
    const fs = XLSX.utils.json_to_sheet(
      Object.keys(ETAPA).map((st) => {
        const q = d.funil!.find((x) => x.status === st)?.count || 0;
        return { Etapa: nomeEtapa(st), Leads: q, "%": tf ? Math.round((q / tf) * 100) : 0 };
      })
    );
    fs["!cols"] = [{ wch: 24 }, { wch: 10 }, { wch: 8 }];
    XLSX.utils.book_append_sheet(wb, fs, `Funil ${d.mesNome ?? ""}`.slice(0, 31));
    const ms = XLSX.utils.json_to_sheet((d.membros ?? []).map((m) => ({ Corretor: m.nome, Leads: m.leads, Vendas: m.vendas })));
    ms["!cols"] = [{ wch: 34 }, { wch: 10 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, ms, "Membros do time");
  }
  const info = XLSX.utils.aoa_to_sheet([
    ["Relatório semanal do time"],
    ["Equipe", d.gerente],
    ["Semana", `${d.inicio} a ${d.fim}`],
    [],
    ["Pontos", "venda 100 · visita 20 · agendamento 10 · atendimento no prazo 2 · lead novo 1"],
    ["Leads da fila", "leads de anúncio que o corretor recebeu pelo plantão na semana"],
    ["Perdeu pela fila", "não tirou de Novo Lead em 15 min e o lead foi pro próximo do plantão"],
    ["Perdeu pro Bolsão", "o relógio da etapa zerou (Novo/1º contato 48h, atendimento 72h, agendamento 7 dias...) e o lead foi pro Bolsão"],
    ["Parados em Novo Lead", "leads da carteira hoje em Novo Lead, sem contato"],
  ]);
  info["!cols"] = [{ wch: 22 }, { wch: 80 }];
  XLSX.utils.book_append_sheet(wb, info, "Como ler");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

/**
 * Relatório semanal do time (Rodrigo 30/11): um PDF por gerente, só com os corretores dele.
 * Slides 16:9 preto e dourado (mesmo visual do relatório da Tathy).
 */
export interface LinhaCorretor {
  id?: string;
  nome: string;
  novos: number; // leads novos na carteira (criados na semana)
  fila: number; // recebidos pela fila do plantão
  atendidos: number; // atendidos no prazo (15 min)
  estourou: number; // passaram pro próximo por tempo
  agendamentos: number;
  visitas: number;
  vendas: number;
  semInteresse: number;
  plantoes: number; // dias com check-in no plantão
  parados: number; // hoje em Novo Lead sem contato
  bolsao: number; // pegou do Bolsão
  bolsaoPerdeu: number; // perdeu pro Bolsão (relógio da etapa zerou — SLA)
  removidosSemZap: number; // limpeza 29/11
}

export interface DadosTime {
  gerente: string;
  inicio: string; // dd/mm/aaaa
  fim: string;
  corretores: LinhaCorretor[];
  limpezaTotalEmpresa?: number; // só na semana da limpeza
  /** "Sem interesse" da semana por motivo — SÓ números, sem nome/telefone de cliente (Rodrigo 30/11). */
  semInteresseMotivos?: { motivo: string; n: number }[];
  /** Funil do time no mês (mesma conta da tela Time: leads pagos criados no mês, por etapa). */
  mesNome?: string;
  funil?: { status: string; count: number }[];
  membros?: { nome: string; leads: number; vendas: number }[];
  /** Fotos de perfil (Rodrigo 07/12): id → avatar; "gerente" = foto do gerente na capa. */
  fotos?: Record<string, Uint8Array | null>;
}

const ETAPA: Record<string, string> = {
  novo_lead: "Novo Lead", primeiro_contato: "Primeiro Contato", em_atendimento: "Em Atendimento", agendamento: "Agendamento",
  visita_agendada: "Visita Agendada", visita_realizada: "Visita Realizada", documentacao: "Documentação", subida_pasta: "Subida de Pasta",
  aprovacao: "Aprovação", reprovacao: "Reprovação", venda_ganha: "Venda Ganha", venda_perdida: "Cliente sem interesse", arquivo_dos_times: "Arquivo dos Times",
};
export const nomeEtapa = (s: string) => ETAPA[s] || s;

const W = 960;
const H = 540;
const hex = (h: string) => rgb(parseInt(h.slice(1, 3), 16) / 255, parseInt(h.slice(3, 5), 16) / 255, parseInt(h.slice(5, 7), 16) / 255);
const C = {
  fundo: hex("#0b0a08"),
  painel: hex("#17140f"),
  linha: hex("#2e271c"),
  ouro: hex("#d9ad55"),
  ouroClaro: hex("#f1d38f"),
  texto: hex("#f4ede0"),
  cinza: hex("#cfc6b6"),
  verde: hex("#22c55e"),
  vermelho: hex("#ef4444"),
  ambar: hex("#f59e0b"),
};

/** Pontuação do ranking: venda pesa mais, depois visita, agendamento e atendimento. */
export const pontos = (c: LinhaCorretor) => c.vendas * 100 + c.visitas * 20 + c.agendamentos * 10 + c.atendidos * 2 + c.novos;

/** Totais do time. */
export function totaisDoTime(cs: LinhaCorretor[]) {
  const s = (k: keyof LinhaCorretor) => cs.reduce((a, c) => a + (Number(c[k]) || 0), 0);
  return {
    novos: s("novos"), fila: s("fila"), atendidos: s("atendidos"), estourou: s("estourou"), agendamentos: s("agendamentos"),
    visitas: s("visitas"), vendas: s("vendas"), semInteresse: s("semInteresse"), plantoes: s("plantoes"), parados: s("parados"),
    bolsao: s("bolsao"), bolsaoPerdeu: s("bolsaoPerdeu"), removidosSemZap: s("removidosSemZap"),
  };
}

/** Pontos de atenção e destaques escritos a partir dos números (sem IA — sempre igual pros mesmos números). */
export function leituraDoTime(cs: LinhaCorretor[]): { destaques: string[]; atencao: string[] } {
  const t = totaisDoTime(cs);
  const destaques: string[] = [];
  const atencao: string[] = [];
  const top = [...cs].sort((a, b) => pontos(b) - pontos(a))[0];
  if (top && pontos(top) > 0) destaques.push(`${top.nome} liderou a semana: ${top.vendas} venda(s), ${top.visitas} visita(s), ${top.agendamentos} agendamento(s).`);
  if (t.vendas) destaques.push(`O time fechou ${t.vendas} venda(s) na semana.`);
  if (t.fila) destaques.push(`${t.atendidos} de ${t.fila} leads da fila atendidos no prazo (${Math.round((t.atendidos / t.fila) * 100)}%).`);
  const estouraram = cs.filter((c) => c.estourou > 0).sort((a, b) => b.estourou - a.estourou);
  if (estouraram.length) atencao.push(`Leads que passaram pro próximo por tempo (15 min): ${estouraram.slice(0, 4).map((c) => `${c.nome} (${c.estourou})`).join(", ")}.`);
  const perdeuBolsao = cs.filter((c) => c.bolsaoPerdeu > 0).sort((a, b) => b.bolsaoPerdeu - a.bolsaoPerdeu);
  if (perdeuBolsao.length) atencao.push(`Leads que caíram no Bolsão (relógio da etapa zerou): ${perdeuBolsao.slice(0, 4).map((c) => `${c.nome} (${c.bolsaoPerdeu})`).join(", ")}.`);
  const parados = cs.filter((c) => c.parados >= 5).sort((a, b) => b.parados - a.parados);
  if (parados.length) atencao.push(`Leads parados em Novo Lead sem contato: ${parados.slice(0, 4).map((c) => `${c.nome} (${c.parados})`).join(", ")}.`);
  const semPlantao = cs.filter((c) => c.plantoes === 0);
  if (semPlantao.length) atencao.push(`${semPlantao.length} corretor(es) sem nenhum check-in no plantão na semana.`);
  const semMov = cs.filter((c) => !c.agendamentos && !c.visitas && !c.vendas && !c.atendidos);
  if (semMov.length) atencao.push(`${semMov.length} corretor(es) sem atendimento, agendamento, visita ou venda na semana.`);
  if (!destaques.length) destaques.push("Semana sem vendas, visitas ou agendamentos registrados no Kayser.");
  if (!atencao.length) atencao.push("Nenhum ponto crítico: time em dia com a fila e os contatos.");
  return { destaques, atencao };
}

class Pag {
  constructor(public p: PDFPage, private f: PDFFont, private b: PDFFont) {}
  txt(t: unknown, x: number, y: number, size = 14, cor = C.texto, bold = false) {
    this.p.drawText(limpar(t), { x, y: H - y, size, font: bold ? this.b : this.f, color: cor });
  }
  larg(t: unknown, size: number, bold = false) {
    return (bold ? this.b : this.f).widthOfTextAtSize(limpar(t), size);
  }
  dir(t: unknown, xDir: number, y: number, size = 14, cor = C.texto, bold = false) {
    this.txt(t, xDir - this.larg(t, size, bold), y, size, cor, bold);
  }
  centro(t: unknown, xc: number, y: number, size = 14, cor = C.texto, bold = false) {
    this.txt(t, xc - this.larg(t, size, bold) / 2, y, size, cor, bold);
  }
  ret(x: number, y: number, w: number, h: number, cor = C.painel) {
    this.p.drawRectangle({ x, y: H - y - h, width: w, height: h, color: cor });
  }
  /** Texto com quebra de linha; devolve o y final. */
  par(t: unknown, x: number, y: number, w: number, size = 13, cor = C.texto, max = 4): number {
    let linha = "";
    let n = 0;
    for (const p of limpar(t).split(" ")) {
      const teste = linha ? `${linha} ${p}` : p;
      if (this.larg(teste, size) > w && linha) {
        this.txt(linha, x, y, size, cor);
        y += size * 1.4;
        linha = p;
        if (++n >= max) return y;
      } else linha = teste;
    }
    if (linha) {
      this.txt(linha, x, y, size, cor);
      y += size * 1.4;
    }
    return y;
  }
  cabecalho(titulo: string, sub: string, d: DadosTime, n: number, total: number) {
    this.ret(0, 0, W, H, C.fundo);
    this.ret(0, 0, 8, H, C.ouro);
    this.txt(titulo, 48, 64, 28, C.texto, true);
    this.txt(sub, 48, 90, 13, C.cinza);
    this.dir(`Kayser One · Equipe ${d.gerente} · ${d.inicio} a ${d.fim}   ${n}/${total}`, W - 40, H - 22, 9, C.cinza);
  }
}

export async function montarRelatorioTime(d: DadosTime): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Relatório semanal — Equipe ${limpar(d.gerente)} — ${d.inicio} a ${d.fim}`);
  pdf.setAuthor("Kayser One");
  const f = await pdf.embedFont(StandardFonts.Helvetica);
  const b = await pdf.embedFont(StandardFonts.HelveticaBold);
  const nova = () => new Pag(pdf.addPage([W, H]), f, b);
  const cs = [...d.corretores].sort((a, b2) => pontos(b2) - pontos(a) || a.nome.localeCompare(b2.nome));
  const t = totaisDoTime(cs);
  const POR_PAG = 11;
  const pagsTabela = Math.max(1, Math.ceil(cs.length / POR_PAG));
  const temLimpeza = d.limpezaTotalEmpresa != null;
  const pagsSI = 1;
  const temFunil = !!d.funil;
  const TOTAL = 5 + pagsTabela + pagsSI + (temFunil ? 2 : 0) + (temLimpeza ? 1 : 0);
  let n = 1;

  // 1. Capa
  {
    const s = nova();
    s.ret(0, 0, W, H, C.fundo);
    s.ret(0, 0, W, 6, C.ouro);
    s.ret(64, 150, 64, 64, C.ouro);
    s.txt("K1", 76, 194, 34, C.fundo, true);
    s.txt("Relatório semanal do time", 64, 280, 40, C.texto, true);
    s.txt(`Equipe ${d.gerente}`, 64, 328, 34, C.ouroClaro, true);
    s.txt(`Semana de ${d.inicio} a ${d.fim} · ${cs.length} corretor(es)`, 64, 372, 16, C.cinza);
    s.txt("Fila do plantão, agendamentos, visitas, vendas e carteira de cada corretor", 64, 398, 13, C.cinza);
    s.txt("Kayser One · relatório gerado automaticamente com os dados do sistema", 64, H - 48, 12, C.ouro);
    const fg = await embedFoto(pdf, d.fotos?.gerente);
    if (fg) desenharFoto(s.p, fg, W - 170, 120, 180, C.ouro);
  }

  // 2. Resumo do time
  {
    const s = nova();
    s.cabecalho("Resumo da semana", "Números do time inteiro", d, ++n, TOTAL);
    const pct = t.fila ? `${Math.round((t.atendidos / t.fila) * 100)}% no prazo` : "sem leads da fila";
    const kpis: [string, string, string, ReturnType<typeof rgb>][] = [
      ["Leads da fila", String(t.fila), `${t.atendidos} atendidos · ${pct}`, C.ouroClaro],
      ["Leads novos na carteira", String(t.novos), "criados na semana", C.texto],
      ["Agendamentos", String(t.agendamentos), "marcados na semana", C.texto],
      ["Visitas realizadas", String(t.visitas), "na semana", C.texto],
      ["Vendas", String(t.vendas), "fechadas na semana", C.verde],
      ["Sem interesse", String(t.semInteresse), "marcados na semana", C.cinza],
      ["Passaram por tempo", String(t.estourou), "lead foi pro próximo (15 min)", t.estourou ? C.ambar : C.texto],
      ["Parados em Novo Lead", String(t.parados), "hoje, sem contato", t.parados ? C.vermelho : C.texto],
    ];
    kpis.forEach(([rot, val, sub, cor], i) => {
      const x = 48 + (i % 4) * 220;
      const y = 120 + Math.floor(i / 4) * 150;
      s.ret(x, y, 205, 130);
      s.ret(x, y, 205, 3, C.ouro);
      s.txt(rot, x + 16, y + 30, 12, C.cinza);
      s.txt(val, x + 16, y + 82, 40, cor, true);
      s.txt(sub, x + 16, y + 110, 10, C.cinza);
    });
    s.txt(`Plantão: ${t.plantoes} dia(s) de check-in somando o time · Bolsão: ${t.bolsao} lead(s) pegos`, 48, 440, 12, C.cinza);
  }

  // 3. Pódio da semana (top 3 pela pontuação)
  {
    const s = nova();
    s.cabecalho("Pódio da semana", "Pontuação: venda 100 · visita 20 · agendamento 10 · atendimento no prazo 2 · lead novo 1", d, ++n, TOTAL);
    const top = cs.filter((c) => pontos(c) > 0).slice(0, 3);
    // Ordem visual: 2º à esquerda, 1º no meio, 3º à direita.
    const lugares: [number, number, number, ReturnType<typeof rgb>][] = [
      [1, W / 2 - 300, 150, hex("#c0c0c0")],
      [0, W / 2, 210, C.ouro],
      [2, W / 2 + 300, 110, hex("#cd7f32")],
    ];
    const chao = 470;
    for (const [i, xc, alt, cor] of lugares) {
      const c = top[i];
      s.ret(xc - 110, chao - alt, 220, alt, C.painel);
      s.ret(xc - 110, chao - alt, 220, 6, cor);
      s.centro(`${i + 1}º`, xc, chao - alt + 60, 40, cor, true);
      if (c) {
        const foto = c.id ? await embedFoto(pdf, d.fotos?.[c.id]) : null;
        if (foto) desenharFoto(s.p, foto, xc, chao - alt - 138, 76, cor);
        s.centro(limpar(c.nome).split(" ").slice(0, 2).join(" "), xc, chao - alt - 42, 18, C.ouroClaro, true);
        s.centro(`${pontos(c)} pontos`, xc, chao - alt - 18, 14, cor, true);
        s.centro(`${c.vendas} venda · ${c.visitas} visita · ${c.agendamentos} agend.`, xc, chao - alt + 94, 12, C.texto);
      } else s.centro("—", xc, chao - alt - 30, 16, C.cinza);
    }
    if (!top.length) s.centro("Sem pontuação nesta semana.", W / 2, 140, 14, C.cinza);
  }

  // 4..N. Tabela por corretor (ranking)
  const cols: [string, keyof LinhaCorretor | "pos", number][] = [
    ["#", "pos", 40], ["Corretor", "nome", 200], ["Fila", "fila", 50], ["Atend.", "atendidos", 55], ["Perd. fila", "estourou", 62], ["Perd. Bolsão", "bolsaoPerdeu", 80],
    ["Novos", "novos", 52], ["Agend.", "agendamentos", 55], ["Visitas", "visitas", 55], ["Vendas", "vendas", 55],
    ["S/ int.", "semInteresse", 52], ["Plantão", "plantoes", 58], ["Parados", "parados", 62],
  ];
  for (let pg = 0; pg < pagsTabela; pg++) {
    const s = nova();
    s.cabecalho("Ranking dos corretores", "Ordem: vendas, visitas, agendamentos, atendimentos e leads novos · Plantão = dias com check-in", d, ++n, TOTAL);
    let x = 48;
    const y0 = 122;
    s.ret(40, y0 - 18, W - 80, 28, C.linha);
    for (const [rot, , w] of cols) {
      s.txt(rot, x, y0, 11, C.ouroClaro, true);
      x += w;
    }
    cs.slice(pg * POR_PAG, (pg + 1) * POR_PAG).forEach((c, i) => {
      const pos = pg * POR_PAG + i + 1;
      const y = y0 + 34 + i * 32;
      if (i % 2 === 0) s.ret(40, y - 20, W - 80, 30, C.painel);
      let xx = 48;
      for (const [, k, w] of cols) {
        const v = k === "pos" ? `${pos}º` : k === "nome" ? limpar(c.nome).slice(0, 26) : String(c[k]);
        const cor = k === "vendas" && c.vendas ? C.verde : k === "estourou" && c.estourou ? C.ambar : k === "bolsaoPerdeu" && c.bolsaoPerdeu ? C.vermelho : k === "parados" && c.parados >= 5 ? C.vermelho : pos === 1 && k === "pos" ? C.ouro : C.texto;
        s.txt(v, xx, y, 12, cor, k === "pos" || k === "nome");
        xx += w;
      }
    });
    if (!cs.length) s.txt("Nenhum corretor no time.", 48, 170, 14, C.cinza);
  }

  // Perdidos pela automação (SLA): fila 15 min + Bolsão
  {
    const s = nova();
    s.cabecalho("Leads perdidos pela automação (SLA)", "Quando o corretor não age no prazo, o Kayser tira o lead dele automaticamente", d, ++n, TOTAL);
    const caixas: [string, number, string, ReturnType<typeof rgb>][] = [
      ["Pela fila (15 min)", t.estourou, "não tirou de Novo Lead a tempo → foi pro próximo do plantão", C.ambar],
      ["Pelo Bolsão", t.bolsaoPerdeu, "relógio da etapa zerou (48h / 72h / 7 dias...) → Bolsão", C.vermelho],
      ["Total perdido", t.estourou + t.bolsaoPerdeu, "leads que saíram da mão do time na semana", C.ouroClaro],
    ];
    caixas.forEach(([rot, v, sub, cor], i) => {
      const x = 48 + i * 295;
      s.ret(x, 116, 280, 120);
      s.ret(x, 116, 280, 3, cor);
      s.txt(rot, x + 16, 144, 13, C.cinza);
      s.txt(String(v), x + 16, 196, 40, cor, true);
      s.par(sub, x + 16, 222, 250, 10, C.cinza, 2);
    });
    const perderam = cs.filter((c) => c.estourou + c.bolsaoPerdeu > 0).sort((a, b2) => b2.estourou + b2.bolsaoPerdeu - (a.estourou + a.bolsaoPerdeu));
    s.txt("Por corretor", 48, 280, 14, C.ouro, true);
    s.txt("Fila", 560, 280, 11, C.ouroClaro, true);
    s.txt("Bolsão", 650, 280, 11, C.ouroClaro, true);
    s.txt("Total", 750, 280, 11, C.ouroClaro, true);
    perderam.slice(0, 7).forEach((c, i) => {
      const y = 310 + i * 26;
      if (i % 2 === 0) s.ret(40, y - 18, W - 80, 24, C.painel);
      s.txt(limpar(c.nome).slice(0, 44), 48, y, 12, C.texto, true);
      s.txt(String(c.estourou), 560, y, 12, c.estourou ? C.ambar : C.texto);
      s.txt(String(c.bolsaoPerdeu), 650, y, 12, c.bolsaoPerdeu ? C.vermelho : C.texto);
      s.txt(String(c.estourou + c.bolsaoPerdeu), 750, y, 12, C.ouroClaro, true);
    });
    if (!perderam.length) s.txt("Ninguém do time perdeu lead pela automação nesta semana.", 48, 316, 13, C.verde);
    else if (perderam.length > 7) s.txt(`+ ${perderam.length - 7} corretor(es) — lista completa na planilha.`, 48, 500, 11, C.cinza);
  }

  // Clientes mandados pra "sem interesse" — só números (por corretor e por motivo)
  {
    const s = nova();
    s.cabecalho(`Clientes enviados para "sem interesse": ${t.semInteresse}`, "Marcados pelos corretores do time na semana · só quantidades", d, ++n, TOTAL);
    const porCorretor = cs.filter((c) => c.semInteresse > 0).sort((a, b2) => b2.semInteresse - a.semInteresse);
    const motivos = [...(d.semInteresseMotivos ?? [])].sort((a, b2) => b2.n - a.n);
    s.txt("Por corretor", 48, 130, 14, C.ouro, true);
    porCorretor.slice(0, 12).forEach((c, i) => {
      const y = 160 + i * 26;
      if (i % 2 === 0) s.ret(40, y - 18, 410, 24, C.painel);
      s.txt(limpar(c.nome).slice(0, 36), 48, y, 12, C.texto);
      s.dir(String(c.semInteresse), 440, y, 12, C.ouroClaro, true);
    });
    s.txt("Por motivo", 500, 130, 14, C.ouro, true);
    motivos.slice(0, 12).forEach((m, i) => {
      const y = 160 + i * 26;
      if (i % 2 === 0) s.ret(492, y - 18, 428, 24, C.painel);
      s.txt(limpar(m.motivo).slice(0, 52), 500, y, 12, C.texto);
      s.dir(String(m.n), 910, y, 12, C.ouroClaro, true);
    });
    if (!t.semInteresse) s.txt("Nenhum cliente marcado como sem interesse nesta semana.", 48, 160, 14, C.verde);
  }

  // Funil do time + membros (igual à tela Time)
  if (temFunil) {
    const f = d.funil!;
    const totalF = f.reduce((a, x) => a + x.count, 0);
    const s = nova();
    s.cabecalho(`Funil por etapa — ${d.mesNome}`, `Onde estão os ${totalF} leads de anúncio do time no mês · % sobre o total`, d, ++n, TOTAL);
    const ordem = Object.keys(ETAPA);
    const linhasF = ordem.map((st) => ({ st, n: f.find((x) => x.status === st)?.count || 0 }));
    const cores = [hex("#3b82f6"), hex("#8b5cf6"), hex("#3b82f6"), hex("#10b981"), hex("#14b8a6"), hex("#84cc16"), C.cinza, C.ouro, C.ouroClaro, C.ambar, C.verde, C.vermelho, C.cinza];
    linhasF.forEach(({ st, n: q }, i) => {
      const y = 128 + i * 29;
      s.txt(nomeEtapa(st), 48, y, 12, C.texto);
      s.ret(250, y - 10, 560, 10, C.painel);
      if (q && totalF) s.ret(250, y - 10, Math.max(4, (560 * q) / totalF), 10, cores[i % cores.length]);
      s.dir(`${q} · ${totalF ? Math.round((q / totalF) * 100) : 0}%`, W - 48, y, 12, q ? C.texto : C.cinza);
    });

    const m = d.membros ?? [];
    const s2 = nova();
    s2.cabecalho("Membros do time", `Leads de anúncio e vendas de ${d.mesNome}, por corretor`, d, ++n, TOTAL);
    m.slice(0, 26).forEach((x, i) => {
      const col = i < 13 ? 0 : 1;
      const y = 128 + (i % 13) * 28;
      const x0 = 48 + col * 445;
      if (i % 2 === 0) s2.ret(x0 - 8, y - 18, 430, 25, C.painel);
      s2.txt(limpar(x.nome).slice(0, 34), x0, y, 12, C.texto, true);
      s2.dir(`${x.leads} leads · ${x.vendas} vendas`, x0 + 412, y, 11, x.vendas ? C.verde : C.cinza);
    });
    if (m.length > 26) s2.txt(`+ ${m.length - 26} corretor(es) na planilha.`, 48, 500, 11, C.cinza);
  }

  // Limpeza da base (só na semana em que aconteceu)
  if (temLimpeza) {
    const s = nova();
    s.cabecalho("Limpeza da base: leads sem WhatsApp", "Feita em 29/11/2026 pelo Kayser One, a pedido da Diretoria", d, ++n, TOTAL);
    s.ret(48, 116, 260, 150);
    s.ret(48, 116, 260, 3, C.ouro);
    s.txt("Removidos do time", 64, 146, 12, C.cinza);
    s.txt(String(t.removidosSemZap), 64, 210, 52, C.ouroClaro, true);
    s.txt(`de ${d.limpezaTotalEmpresa!.toLocaleString("pt-BR")} na empresa`, 64, 244, 12, C.cinza);
    let y = 146;
    y = s.par(
      "Verificamos os 11.839 leads da base, um por um, direto no WhatsApp. Os números que não têm WhatsApp foram removidos: não recebem mensagem, não respondem e só ocupavam a carteira e a fila.",
      340, y, 570, 13
    );
    y = s.par("Ficaram de fora da verificação (nunca removidos): vendas, pastas, documentação, aprovação e qualquer cliente que já tinha conversado pelo WhatsApp.", 340, y + 8, 570, 13);
    y = s.par("Daqui pra frente: planilha importada já entra sem os números sem WhatsApp. Ao cadastrar um cliente à mão, confirme o WhatsApp com ele.", 340, y + 8, 570, 13);
    const comRemocao = cs.filter((c) => c.removidosSemZap > 0).sort((a, b2) => b2.removidosSemZap - a.removidosSemZap);
    if (comRemocao.length) {
      s.txt("Por corretor do time", 48, 310, 13, C.ouro, true);
      comRemocao.slice(0, 8).forEach((c, i) => {
        s.txt(limpar(c.nome).slice(0, 36), 48 + (i % 2) * 440, 340 + Math.floor(i / 2) * 26, 12, C.texto);
        s.dir(String(c.removidosSemZap), 400 + (i % 2) * 440, 340 + Math.floor(i / 2) * 26, 12, C.ouroClaro, true);
      });
    }
  }

  // Leitura da semana
  {
    const s = nova();
    s.cabecalho("Leitura da semana", "Destaques e pontos de atenção para a reunião com o time", d, ++n, TOTAL);
    const { destaques, atencao } = leituraDoTime(cs);
    s.txt("Destaques", 48, 130, 16, C.verde, true);
    let y = 160;
    for (const l of destaques.slice(0, 4)) y = s.par(`• ${l}`, 48, y, 400, 13) + 6;
    s.txt("Pontos de atenção", 500, 130, 16, C.ambar, true);
    y = 160;
    for (const l of atencao.slice(0, 5)) y = s.par(`• ${l}`, 500, y, 410, 13) + 6;
    s.txt("Fila: lead de anúncio vai pro corretor de plantão com check-in; sem tirar de Novo Lead em 15 min, passa pro próximo.", 48, 470, 11, C.cinza);
  }

  return pdf.save();
}
