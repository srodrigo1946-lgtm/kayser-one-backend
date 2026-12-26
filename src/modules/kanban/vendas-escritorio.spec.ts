import { VendasEscritorioController } from "./vendas-escritorio.controller";

describe("Escritório K1: leitura das vendas com chave", () => {
  const antes = process.env.ESCRITORIO_KEY;
  afterEach(() => {
    if (antes === undefined) delete process.env.ESCRITORIO_KEY;
    else process.env.ESCRITORIO_KEY = antes;
  });
  const c = new VendasEscritorioController({ vendasEscritorio: () => ["ok"] } as any);

  it("sem a env configurada recusa tudo", () => {
    delete process.env.ESCRITORIO_KEY;
    expect(() => c.vendas("")).toThrow();
    expect(() => c.vendas("qualquer")).toThrow();
  });

  it("só a chave certa passa", () => {
    process.env.ESCRITORIO_KEY = "chave-de-teste";
    expect(() => c.vendas(undefined)).toThrow();
    expect(() => c.vendas("errada")).toThrow();
    expect(c.vendas("chave-de-teste")).toEqual(["ok"]);
  });
});
