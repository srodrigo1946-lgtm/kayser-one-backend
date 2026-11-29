import { LeadsService } from "./leads.service";

describe("Leads sem WhatsApp (29/11)", () => {
  const make = () => {
    const apagados: string[] = [];
    const repo: any = { query: async () => [], delete: async ({ id }: any) => apagados.push(id) };
    const s = new LeadsService(repo, {} as any, {} as any, {} as any, {} as any, { get: () => undefined } as any);
    return { s, apagados };
  };

  it("só apaga lead que está na prévia; id de fora é ignorado", async () => {
    const { s, apagados } = make();
    (s as any).zap = { rodando: false, verificados: 2, total: 2, lista: [{ id: "A" }, { id: "B" }] };
    const r = await s.limparSemWhatsapp(["A", "X"]);
    expect(apagados).toEqual(["A"]);
    expect(r).toEqual({ removidos: 1, restantes: 1 });
  });

  it("não limpa sem prévia ou com a verificação rodando", async () => {
    const { s } = make();
    await expect(s.limparSemWhatsapp()).rejects.toThrow("Rode a verificação");
    (s as any).zap = { rodando: true, verificados: 0, total: 9, lista: [{ id: "A" }] };
    await expect(s.limparSemWhatsapp()).rejects.toThrow("Rode a verificação");
  });
});
