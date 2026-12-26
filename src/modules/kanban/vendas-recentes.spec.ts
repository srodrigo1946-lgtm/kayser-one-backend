import { KanbanService } from "./kanban.service";

describe("Sino de venda: escopo", () => {
  const monta = (escopo: string[] | null) => {
    const query = jest.fn().mockResolvedValue([]);
    const s = new KanbanService({ manager: { query } } as any, {} as any, {} as any, { getScopeIds: async () => escopo } as any);
    return { s, query };
  };

  it("corretor/gestor só recebe venda do próprio time", async () => {
    const { s, query } = monta(["u1", "u2"]);
    await s.vendasRecentes({ id: "u1" } as any);
    expect(query.mock.calls[0][0]).toContain('l."responsavelId" = ANY($1)');
    expect(query.mock.calls[0][1]).toEqual([["u1", "u2"]]);
  });

  it("Diretor recebe todas", async () => {
    const { s, query } = monta(null);
    await s.vendasRecentes({ id: "d" } as any);
    expect(query.mock.calls[0][0]).not.toContain("ANY($1)");
    expect(query.mock.calls[0][1]).toEqual([]);
  });
});
