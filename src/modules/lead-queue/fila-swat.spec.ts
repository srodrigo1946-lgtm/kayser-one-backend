import { IA_SDR_MIN, LeadQueueService, SWAT_SLA_MIN } from "./lead-queue.service";

// Fila SWAT (Rodrigo 11/11): só os SWAT de plantão recebem; prazo 15 min; lead SWAT só fica na SWAT.
function make(settings: any, assignments: any[], turno: string[] | null, lead: any = { id: "L1", status: "novo_lead" }) {
  const settingsRepo: any = {
    findOne: jest.fn(async () => settings),
    save: jest.fn(async (v: any) => Object.assign(settings, v)),
    update: jest.fn(async (_id: any, v: any) => Object.assign(settings, v)),
  };
  const bate = (a: any, w: any) => Object.entries(w).every(([k, v]) => a[k] === v);
  const assignRepo: any = {
    findOne: jest.fn(async ({ where }: any) => assignments.find((a) => (Array.isArray(where) ? where : [where]).some((w: any) => bate(a, w))) || null),
    find: jest.fn(async ({ where }: any = {}) => assignments.filter((a) => !where || a.status === where.status)),
    count: jest.fn(async ({ where }: any) => assignments.filter((a) => bate(a, where)).length),
    create: jest.fn((v: any) => v),
    save: jest.fn(async (v: any) => {
      if (!assignments.includes(v)) assignments.push(v);
      return v;
    }),
  };
  const ids = turno ?? [];
  const usersRepo: any = {
    find: jest.fn(async () => ["A", "B", "S1", "S2", "S3"].map((id) => ({ id, active: true, approved: true, role: "corretor" }))),
    findOne: jest.fn(async () => null),
  };
  const svc = new LeadQueueService(
    settingsRepo,
    assignRepo,
    { update: jest.fn(async () => ({})), findOne: jest.fn(async () => ({ id: "c1", naoLead: false })) } as any,
    usersRepo,
    { update: jest.fn(async () => ({})), findOne: jest.fn(async () => lead) } as any,
    { update: jest.fn(async () => ({})), findOne: jest.fn(async () => null) } as any,
    { turnoAtivo: jest.fn(async () => (turno ? { atendenteIds: ids } : null)) } as any,
    { addMessage: jest.fn(async () => ({})) } as any,
    { sendText: jest.fn(async () => ({})) } as any,
    { get: jest.fn(() => undefined) } as any
  );
  return { svc, assignments, settings };
}

const base = () => ({ id: "s", enabled: true, slaMinutes: 5, pointer: 0, swatMemberIds: ["S1", "S2"], swatPointer: 0 });

describe("Fila SWAT (11/11)", () => {
  it("lead SWAT vai só pros SWAT de plantão, com 15 min", async () => {
    const m = make(base(), [], ["A", "S2", "B"]);
    const a = await m.svc.enqueueLead({ conversationId: "c1", leadId: "L1", swat: true });
    expect(a).toMatchObject({ assignedToId: "S2", status: "pendente", swat: true });
    const min = (new Date(a!.dueAt).getTime() - Date.now()) / 60_000;
    expect(Math.round(min)).toBe(SWAT_SLA_MIN);
  });

  it("nenhum SWAT de plantão: lead SWAT espera (não vai pra fila normal)", async () => {
    const m = make(base(), [], ["A", "B"]);
    const a = await m.svc.enqueueLead({ conversationId: "c1", leadId: "L1", swat: true });
    expect(a).toMatchObject({ status: "aguardando", assignedToId: "", swat: true });
    // Turno abre só com corretores normais: continua esperando.
    expect(await m.svc.liberarAguardando()).toBe(0);
  });

  it("SWAT entrou no plantão: o lead que esperava vai pra ele", async () => {
    const m = make(base(), [{ conversationId: "c1", leadId: "L1", status: "aguardando", assignedToId: "", attempts: 0, swat: true }], ["A", "S1"]);
    expect(await m.svc.liberarAguardando()).toBe(1);
    expect(m.assignments[0]).toMatchObject({ status: "pendente", assignedToId: "S1" });
  });

  it("prazo venceu: passa pro próximo SWAT, nunca pra corretor normal", async () => {
    const m = make(base(), [{ conversationId: "c1", leadId: "L1", status: "pendente", assignedToId: "S1", dueAt: new Date(0), attempts: 1, swat: true }], ["A", "S1", "S2", "B"]);
    await m.svc.reassignExpired();
    expect(m.assignments[1]).toMatchObject({ assignedToId: "S2", status: "pendente", swat: true });
  });

  it("IA qualificou: lead esperando corretor da fila normal passa pra SWAT", async () => {
    const m = make(base(), [{ conversationId: "c1", leadId: "L1", status: "pendente", assignedToId: "A", dueAt: new Date(Date.now() + 60_000), attempts: 1, swat: false }], ["A", "S1"]);
    expect(await m.svc.promoverSwat("L1")).toBe(true);
    expect(m.assignments[0].status).toBe("expirado");
    expect(m.assignments[1]).toMatchObject({ assignedToId: "S1", swat: true });
  });

  it("IA qualificou mas o corretor já atendeu: não mexe", async () => {
    const m = make(base(), [{ conversationId: "c1", leadId: "L1", status: "atendido", assignedToId: "A", attempts: 1, swat: false }], ["A", "S1"]);
    expect(await m.svc.promoverSwat("L1")).toBe(false);
  });

  it("SDR (01/12): IA Kayser atende primeiro; depois vai só pros SDR de plantão, 15 min", async () => {
    const m = make({ ...base(), sdrMemberIds: ["S3"], sdrPointer: 0 }, [], ["A", "S1", "S3"]);
    const a = await m.svc.enqueueLead({ conversationId: "c1", leadId: "L1", sdr: true });
    expect(a).toMatchObject({ assignedToId: "", status: "aguardando", sdr: true, swat: false });
    expect(Math.round((new Date(a!.agendadoPara!).getTime() - Date.now()) / 60_000)).toBe(IA_SDR_MIN);
    expect(await m.svc.iaAtendeSdr("c1")).toBe(true);
    expect(await m.svc.liberarAguardando()).toBe(0); // ainda na vez da IA
    a!.agendadoPara = new Date(Date.now() - 1000); // acabou a vez da IA (ou visita marcada)
    expect(await m.svc.liberarAguardando()).toBe(1);
    expect(a).toMatchObject({ assignedToId: "S3", status: "pendente", sdr: true });
    expect(Math.round((new Date(a!.dueAt).getTime() - Date.now()) / 60_000)).toBe(SWAT_SLA_MIN);
  });

  it("Diretor passa lead da SDR pra fila normal: com corretor → fica com o MESMO; sem → rodízio normal (02/12)", async () => {
    // Lead já "em atendimento" com o corretor S3 (sem vez aberta na fila): continua com o S3.
    const m = make({ ...base(), sdrMemberIds: ["S3"] }, [], ["A"], { id: "L1", status: "em_atendimento", responsavelId: "S3" });
    (m.svc as any).usersRepo.findOne = jest.fn(async () => ({ id: "S3", role: "corretor" }));
    const assignUpd = jest.fn(async () => ({}));
    (m.svc as any).assignRepo.update = assignUpd;
    const leadUpd = jest.fn(async () => ({}));
    (m.svc as any).leadsRepo.update = leadUpd;
    const dist = jest.fn(async () => ({ status: "distribuido" }));
    (m.svc as any).distribuirLeadManual = dist;
    expect(await m.svc.moverParaFilaNormal("L1")).toEqual({ status: "mantido", assignedToId: "S3" });
    expect((assignUpd.mock.calls[0] as any)[1]).toMatchObject({ status: "atendido", sdr: false });
    expect(leadUpd).toHaveBeenCalledWith("L1", { sdr: false, swat: false });
    expect(dist).not.toHaveBeenCalled();
    // Informando o corretor: devolve pra ele (lead e conversa).
    const convUpd = jest.fn(async () => ({}));
    (m.svc as any).convRepo.update = convUpd;
    (m.svc as any).usersRepo.findOne = jest.fn(async () => ({ id: "M1", role: "corretor" }));
    expect(await m.svc.moverParaFilaNormal("L1", "M1")).toEqual({ status: "mantido", assignedToId: "M1" });
    expect(leadUpd).toHaveBeenCalledWith("L1", { responsavelId: "M1" });
    expect(convUpd).toHaveBeenCalled();
    // Sem corretor ainda (com a IA): vai pro rodízio normal.
    const v = make(base(), [{ leadId: "L2", status: "aguardando", assignedToId: "", sdr: true }], ["A"], { id: "L2", status: "novo_lead" });
    (v.svc as any).assignRepo.update = jest.fn(async () => ({}));
    (v.svc as any).leadsRepo.update = jest.fn(async () => ({}));
    (v.svc as any).distribuirLeadManual = dist;
    expect(await v.svc.moverParaFilaNormal("L2")).toEqual({ status: "distribuido" });
    expect(dist).toHaveBeenCalledWith("L2", false, false);
  });

  it("SDR: lead SDR com visita marcada pela IA NÃO vira SWAT", async () => {
    const m = make({ ...base(), sdrMemberIds: ["S3"] }, [{ conversationId: "c1", leadId: "L1", status: "aguardando", assignedToId: "", sdr: true }], ["S1"]);
    expect(await m.svc.promoverSwat("L1")).toBe(false);
  });

  it("SDR: prazo venceu gira só entre SDR; sem SDR de plantão espera", async () => {
    const m = make({ ...base(), sdrMemberIds: ["S3", "B"], sdrPointer: 0 }, [{ conversationId: "c1", leadId: "L1", status: "pendente", assignedToId: "S3", dueAt: new Date(0), attempts: 1, sdr: true }], ["A", "S1", "S3", "B"]);
    await m.svc.reassignExpired();
    expect(m.assignments[1]).toMatchObject({ assignedToId: "B", status: "pendente", sdr: true });
    const v = make({ ...base(), sdrMemberIds: ["S3"] }, [], ["A", "S1"]);
    expect(await v.svc.enqueueLead({ conversationId: "c2", leadId: "L1", sdr: true })).toMatchObject({ status: "aguardando", sdr: true });
  });

  it("SDR sem ninguém cadastrado: NÃO cai na fila normal, espera um SDR", async () => {
    const m = make({ ...base(), sdrMemberIds: [] }, [], ["A", "B"]);
    const a = await m.svc.enqueueLead({ conversationId: "c1", leadId: "L1", sdr: true });
    expect(a).toMatchObject({ status: "aguardando", assignedToId: "", sdr: true });
    expect(await m.svc.liberarAguardando()).toBe(0); // turno com corretores normais: continua esperando
  });

  it("planilha antiga → SDR: só MARCA pra IA chamar primeiro (não distribui direto)", async () => {
    const m = make({ ...base(), sdrMemberIds: ["S3"] }, [], ["S3"]);
    const dist = jest.fn();
    (m.svc as any).distribuirLeadManual = dist;
    const q = jest.fn(async () => [[{ id: "L1", chamar: true }, { id: "L2", chamar: false }], 2]);
    (m.svc as any).leadsRepo.query = q;
    expect(await m.svc.leadsParaSdr(["L1", "L1", "L2"])).toEqual({ naFila: 1, marcados: 2 });
    expect((q.mock.calls[0] as any)[0]).toContain(`"viaSdr" = true`);
    expect((q.mock.calls[0] as any)[1]).toEqual([["L1", "L2"]]);
    expect(dist).not.toHaveBeenCalled();
  });

  it("lista SWAT: só corretor ativo, sem repetir, máximo 16", async () => {
    const m = make(base(), [], ["A"]);
    const muitos = Array.from({ length: 20 }, (_, i) => `X${i}`);
    (m.svc as any).usersRepo.find = jest.fn(async () => muitos.map((id) => ({ id, active: true, approved: true, role: "corretor" })));
    const s = await m.svc.updateSettings({ swatMemberIds: [...muitos, "X1"] });
    expect(s.swatMemberIds).toHaveLength(16);
  });
});
