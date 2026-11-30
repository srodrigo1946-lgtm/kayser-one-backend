import * as XLSX from "xlsx";
import { writeFileSync } from "fs";
import { montarPlanilhaTime, montarRelatorioTime, leituraDoTime, pontos, LinhaCorretor } from "./relatorio-gerentes";
import { semanaAnterior } from "./relatorio-gerentes.service";

const c = (nome: string, o: Partial<LinhaCorretor> = {}): LinhaCorretor => ({
  nome, novos: 0, fila: 0, atendidos: 0, estourou: 0, agendamentos: 0, visitas: 0, vendas: 0, semInteresse: 0, plantoes: 0, parados: 0, bolsao: 0, bolsaoPerdeu: 0, removidosSemZap: 0, ...o,
});

describe("Relatório semanal dos gerentes (30/11)", () => {
  const time = [
    c("Ana Souza", { vendas: 1, visitas: 2, agendamentos: 3, fila: 5, atendidos: 4, estourou: 1, plantoes: 4, removidosSemZap: 12 }),
    c("Bruno Lima", { visitas: 3, agendamentos: 5, fila: 6, atendidos: 6, plantoes: 5, parados: 7 }),
    c("Carla Dias", { agendamentos: 1, novos: 4, plantoes: 2 }),
    c("Davi Rocha"),
  ];

  it("semana fechada anterior: segunda a domingo", () => {
    expect(semanaAnterior("2026-11-30")).toEqual({ ini: "2026-11-23", fim: "2026-11-29" });
    expect(semanaAnterior("2026-12-03")).toEqual({ ini: "2026-11-23", fim: "2026-11-29" });
  });

  it("pódio por pontos: venda pesa mais", () => {
    const ordem = [...time].sort((a, b) => pontos(b) - pontos(a)).map((x) => x.nome);
    expect(ordem.slice(0, 3)).toEqual(["Ana Souza", "Bruno Lima", "Carla Dias"]);
  });

  it("leitura aponta quem estourou o tempo, parados e sem movimento", () => {
    const { destaques, atencao } = leituraDoTime(time);
    expect(destaques[0]).toContain("Ana Souza");
    expect(atencao.join(" ")).toContain("Ana Souza (1)");
    expect(atencao.join(" ")).toContain("Bruno Lima (7)");
    expect(atencao.join(" ")).toContain("1 corretor(es) sem atendimento");
  });

  it("gera PDF e Excel só com o time (Excel tem total e a coluna da limpeza)", async () => {
    time[1].bolsaoPerdeu = 4;
    const d = {
      gerente: "Alan Silva de Lima", inicio: "23/11/2026", fim: "29/11/2026", corretores: time, limpezaTotalEmpresa: 1731,
      semInteresseMotivos: [{ motivo: "Comprou com outra construtora", n: 2 }],
      mesNome: "novembro de 2026",
      funil: [{ status: "primeiro_contato", count: 8 }, { status: "em_atendimento", count: 9 }, { status: "agendamento", count: 5 }, { status: "visita_realizada", count: 1 }],
      membros: [{ nome: "Bruno Lima", leads: 5, vendas: 0 }, { nome: "Ana Souza", leads: 3, vendas: 1 }],
    };
    const pdf = await montarRelatorioTime(d);
    expect(pdf.length).toBeGreaterThan(5000);
    if (process.env.AMOSTRA_RELATORIO) writeFileSync(process.env.AMOSTRA_RELATORIO, pdf);
    const wb = XLSX.read(montarPlanilhaTime(d), { type: "buffer" });
    const linhas: any[] = XLSX.utils.sheet_to_json(wb.Sheets["Ranking do time"]);
    expect(linhas.map((l) => l.Corretor)).toEqual(["Ana Souza", "Bruno Lima", "Carla Dias", "Davi Rocha", "TOTAL DO TIME"]);
    expect(linhas[4]["Removidos sem WhatsApp (29/11)"]).toBe(12);
    expect(linhas[4]["Perdeu pro Bolsão (SLA)"]).toBe(4);
    expect(wb.SheetNames).toEqual(["Ranking do time", "Sem interesse", "Funil novembro de 2026", "Membros do time", "Como ler"]);
    const siRows: any[] = XLSX.utils.sheet_to_json(wb.Sheets["Sem interesse"]);
    expect(siRows[0]).toEqual({ Motivo: "Comprou com outra construtora", Quantidade: 2 }); // só números, sem cliente
  });
});
