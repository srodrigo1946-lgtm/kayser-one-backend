import { classificarResposta, mensagemReengajar } from "./reengajamento.service";

describe("Reengajamento dos clientes 'sem interesse'", () => {
  it("entende NÃO (sai do Kayser)", () => {
    for (const t of ["Não", "nao obrigado", "Não tenho interesse", "já comprei", "pare", "não quero mais receber mensagem", "Quero não", "agora não!"]) {
      expect(classificarResposta(t)).toBe("nao");
    }
  });
  it("qualquer negativo também é NÃO (Rodrigo 25/11)", () => {
    for (const t of ["Não estou procurando", "já tenho apartamento", "estou sem condições", "não tenho condições agora", "número errado", "foi engano", "não me mande mais nada", "Não no momento, obrigada"]) {
      expect(classificarResposta(t)).toBe("nao");
    }
    expect(classificarResposta("já tenho o FGTS")).not.toBe("nao");
    expect(classificarResposta("Não me lembro pode me passar como funciona ?")).toBe("outro");
  });
  it("entende SIM (vai pra fila)", () => {
    for (const t of ["Sim", "tenho interesse", "quero saber", "pode mandar", "me conta", "Opa, quais as condições?", "manda mais informações", "Gostei, quero saber mais", "qual o valor?", "estou interessada", "dá pra agendar uma visita?"]) {
      expect(classificarResposta(t)).toBe("sim");
    }
  });
  it("o resto segue a conversa normal", () => {
    expect(classificarResposta("quem é?")).toBe("outro");
    expect(classificarResposta("")).toBe("outro");
  });
  it("mensagens variam, usam o primeiro nome e oferecem sair", () => {
    const a = mensagemReengajar("maria silva", "Ilhamar", 0);
    const b = mensagemReengajar("maria silva", "Ilhamar", 1);
    expect(a).not.toBe(b);
    expect(a).toContain("Maria");
    expect(a).toContain("Ilhamar");
    expect(a).toContain("responder NÃO");
  });
});

describe("Fila da Equipe (25/10)", () => {
  const { ReengajamentoService, mensagemPrimeiroContato } = require("./reengajamento.service");
  function montar(lead: any, memberIds: string[] = [], pointer = 0) {
    const updates: any[] = [], sql: string[] = [], enviados: string[] = [];
    const time = [{ id: "c1", name: "Ana Souza" }, { id: "c2", name: "Bia Lima" }, { id: "c3", name: "Caio Reis" }];
    const leads: any = {
      findOne: async () => lead,
      update: async (_id: string, d: any) => updates.push(d),
      remove: async () => null,
      delete: async (w: any) => sql.push(`DELETE ${w.id}`),
      manager: { query: async () => [] },
      query: async (q: string, p: any[]) => {
        sql.push(q);
        if (q.includes("WITH RECURSIVE")) return time;
        if (q.includes("SELECT \"memberIds\", pointer")) return [{ memberIds: JSON.stringify(memberIds), pointer }];
        return [];
      },
    };
    const whatsapp: any = { sendText: async (_i: string, _d: string, t: string) => enviados.push(t) };
    const ai: any = { classificarInteresse: async () => "outro" };
    const emails: string[] = [];
    const fila: any = { notificarLeadPorEmail: async (id: string) => emails.push(id) };
    const s = new ReengajamentoService(leads, {} as any, {} as any, whatsapp, fila, ai, {} as any);
    return { s, updates, sql, enviados, emails };
  }
  const base = { id: "L1", name: "joão", filaEquipeId: "g1", responsavelId: "g1", reengajadoEm: new Date() };

  it("SIM vai pro próximo corretor escolhido pelo gestor, com aviso e mensagem com o nome dele", async () => {
    const { s, updates, enviados } = montar({ ...base }, ["c2", "c3"], 1);
    expect(await s.tratarResposta("L1", "sim, tenho interesse", "inst", "55219")).toBe(true);
    expect(updates[0]).toEqual(expect.objectContaining({ responsavelId: "c3", transferidoPorId: "g1" }));
    expect(enviados[0]).toContain("*Caio*");
  });

  it("sem corretor no rodízio, o lead fica com o gestor (ninguém recebe)", async () => {
    const { s, updates, enviados } = montar({ ...base }, [], 0);
    expect(await s.tratarResposta("L1", "quero saber", "inst", "55219")).toBe(true);
    expect(updates).toHaveLength(0);
    expect(enviados[0]).toContain("especialista da Kayser");
  });

  it("lead de equipe nunca cai na fila central: resposta solta → a IA conversa (25/11), sem mexer no lead", async () => {
    const { s, updates } = montar({ ...base });
    expect(await s.tratarResposta("L1", "quem é?", "inst", "55219")).toBe("ia");
    expect(updates).toHaveLength(0);
    // já disse sim e foi pro corretor: também não mexe
    const j = montar({ ...base, responsavelId: "c1", transferidoPorId: "g1", transferidoEm: new Date(Date.now() + 1000) });
    expect(await j.s.tratarResposta("L1", "sim", "inst", "55219")).toBe(true);
    expect(j.updates).toHaveLength(0);
  });

  it("planilha já repartida: SIM fica com o mesmo corretor, que recebe o aviso", async () => {
    const { s, updates, enviados, emails } = montar({ ...base, responsavelId: "c1" }, ["c2", "c3"], 0);
    expect(await s.tratarResposta("L1", "quero saber", "inst", "55219")).toBe(true);
    expect(emails).toEqual(["c1"]);
    expect(updates[0]).toEqual(expect.objectContaining({ transferidoPorId: "g1" }));
    expect(updates[0].responsavelId).toBeUndefined();
    expect(enviados[0]).toContain("especialista da Kayser");
  });

  it("NÃO tira o lead do Kayser", async () => {
    const { s, enviados, sql } = montar({ ...base });
    expect(await s.tratarResposta("L1", "não tenho interesse", "inst", "55219")).toBe(true);
    expect(enviados[0]).toContain("Não vamos mais te enviar");
    // Solta a conversa ANTES de apagar (a FK travava o delete e o lead ficava no Kayser).
    const solta = sql.findIndex((q) => q.includes('SET "naoLead" = true'));
    expect(solta).toBeGreaterThanOrEqual(0);
    expect(sql.indexOf("DELETE L1")).toBeGreaterThan(solta);
  });

  it("1º contato: 4 textos alternados (o 4º é do Rodrigo), com o nome e a saída", () => {
    const textos = [0, 1, 2, 3].map((i) => mensagemPrimeiroContato("maria silva", null, i));
    expect(new Set(textos).size).toBe(4);
    for (const t of textos) {
      expect(t).toContain("Maria");
      expect(t).toContain("responder NÃO");
    }
    expect(textos[3].startsWith("Olá, Maria!")).toBe(true);
    expect(textos[3]).toContain("Digite: QUERO SABER MAIS");
    expect(textos.some((t) => t.includes("sair do aluguel"))).toBe(false);
    expect(classificarResposta("QUERO SABER MAIS")).toBe("sim");
    // Planilha sem coluna de nome: não chama o cliente de "Contato".
    expect(mensagemPrimeiroContato("Contato da planilha", null, 0).startsWith("Oi! ")).toBe(true);
    expect(mensagemPrimeiroContato("Contato da planilha", null, 3).startsWith("Olá!\n")).toBe(true);
  });
});

describe("2ª chamada (01/11)", () => {
  const { mensagemSegundaChamada, mensagemReengajar: primeira } = require("./reengajamento.service");
  it("texto diferente da 1ª, com o nome e a saída", () => {
    const a = mensagemSegundaChamada("maria silva", "Ilhamar", 0);
    expect(a).toContain("Maria");
    expect(a).toContain("Ilhamar");
    expect(a).toContain("responder NÃO");
    expect(a).not.toBe(primeira("maria silva", "Ilhamar", 0));
    expect(a).not.toBe(mensagemSegundaChamada("maria silva", "Ilhamar", 1));
  });
  it("resposta à 2ª chamada vale mesmo com a 1ª antiga (prazo conta da última)", async () => {
    const { ReengajamentoService } = require("./reengajamento.service");
    const enviados: string[] = [];
    const lead = { id: "L1", name: "ana", status: "venda_perdida", reengajadoEm: new Date(Date.now() - 40 * 86400000), reengajado2Em: new Date() };
    const leads: any = { findOne: async () => lead, update: async () => null, query: async () => [], manager: {} };
    const fila: any = { distribuirLeadManual: async () => ({ status: "ok" }) };
    const s = new ReengajamentoService(leads, {} as any, {} as any, { sendText: async (_i: string, _d: string, t: string) => enviados.push(t) } as any, fila, { classificarInteresse: async () => "outro" } as any, {} as any);
    expect(await s.tratarResposta("L1", "sim", "inst", "55")).toBe(true);
    expect(enviados[0]).toContain("especialista");
  });
  it("SIM do repique volta pro corretor e NÃO entra na fila do plantão (21/11)", async () => {
    const { ReengajamentoService } = require("./reengajamento.service");
    const lead = { id: "L1", name: "ana", status: "venda_perdida", reengajadoEm: new Date(), perdaCorretorId: "C1", responsavelId: "D" };
    const upd: any[] = [];
    const leads: any = { findOne: async () => lead, update: async (_id: string, d: any) => upd.push(d), query: async () => [], manager: { query: async () => [] } };
    const fila: any = { distribuirLeadManual: jest.fn() };
    const s = new ReengajamentoService(leads, {} as any, {} as any, { sendText: async () => null } as any, fila, { classificarInteresse: async () => "outro" } as any, {} as any);
    expect(await s.tratarResposta("L1", "quero sim", "inst", "55")).toBe(true);
    expect(fila.distribuirLeadManual).not.toHaveBeenCalled();
    expect(upd.find((d) => d.responsavelId)?.responsavelId).toBe("C1");
  });
  it("planilha → SDR (30/11): IA chamou, SIM → Novo Lead e Fila SDR; NÃO → sai; outra coisa → IA", async () => {
    const { ReengajamentoService } = require("./reengajamento.service");
    const mk = (texto: string, swat = false) => {
      const lead = { id: "L1", name: "ana", status: "novo_lead", viaSdr: !swat, viaSwat: swat, reengajadoEm: new Date(), responsavelId: "D" };
      const upd: any[] = [];
      const leads: any = { findOne: async () => lead, update: async (_id: string, d: any) => upd.push(d), delete: async () => null, query: async () => [], manager: { query: async () => [] } };
      const fila: any = { distribuirLeadManual: jest.fn(async () => ({ status: "distribuido" })) };
      const s = new ReengajamentoService(leads, {} as any, {} as any, { sendText: async () => null } as any, fila, { classificarInteresse: async () => "outro" } as any, {} as any);
      (s as any).registrar = jest.fn(async () => null);
      (s as any).removerPorNao = jest.fn(async () => true);
      return { r: s.tratarResposta("L1", texto, "inst", "55"), upd, fila, s };
    };
    // SIM (01/12): entra na Fila SDR na vez da IA e a IA já responde ("ia") tentando agendar no stand.
    const sim = mk("quero sim");
    expect(await sim.r).toBe("ia");
    expect(sim.fila.distribuirLeadManual).toHaveBeenCalledWith("L1", false, true);
    expect(sim.upd[0]).toEqual(expect.objectContaining({ status: "novo_lead", viaSdr: false }));
    const nao = mk("não");
    expect(await nao.r).toBe(true);
    expect((nao.s as any).removerPorNao).toHaveBeenCalled();
    expect(nao.fila.distribuirLeadManual).not.toHaveBeenCalled();
    expect(await mk("quem é?").r).toBe("ia");
    // Planilha → SWAT: SIM vai pra Fila SWAT.
    const swat = mk("quero sim", true);
    expect(await swat.r).toBe(true);
    expect(swat.fila.distribuirLeadManual).toHaveBeenCalledWith("L1", true, false);
    expect(swat.upd[0]).toEqual(expect.objectContaining({ viaSdr: false, viaSwat: false }));
  });
});

describe("Filas independentes na mesma hora (27/10)", () => {
  const { dividirHora } = require("./reengajamento.service");
  const lista = (p: string, n: number) => Array.from({ length: n }, (_, i) => `${p}${i}`);
  it("as duas cheias: metade pra cada", () => {
    const r = dividirHora(lista("e", 100), lista("d", 100), 25);
    expect(r).toHaveLength(25);
    expect(r.filter((x: string) => x.startsWith("e"))).toHaveLength(13);
    expect(r.filter((x: string) => x.startsWith("d"))).toHaveLength(12);
  });
  it("a sobra de uma vai pra outra", () => {
    expect(dividirHora(lista("e", 100), lista("d", 3), 25).filter((x: string) => x.startsWith("e"))).toHaveLength(22);
    expect(dividirHora([], lista("d", 100), 25)).toHaveLength(25);
    expect(dividirHora(lista("e", 5), [], 25)).toHaveLength(5);
  });
});

describe("Reengajamento — só cita empreendimento cadastrado", () => {
  const { acharPorNome } = require("./ia-one.util");
  const imoveis = ["Ilha stay home Resort", "Villa Santé", "Sky Mário Guimarães"];
  it("resposta de formulário não vira nome de empreendimento", () => {
    expect(acharPorNome(imoveis, "Agende sua visita!", (x: string) => x)).toBeUndefined();
    expect(acharPorNome(imoveis, "Ilha Stay", (x: string) => x)).toBe("Ilha stay home Resort");
  });
});
