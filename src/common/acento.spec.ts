import { consertaAcento } from "./acento";

describe("consertaAcento", () => {
  it("conserta UTF-8 lido como Latin-1", () => {
    expect(consertaAcento("HÃ©lia Sousa")).toBe("Hélia Sousa");
    expect(consertaAcento("JoÃ£o ConceiÃ§Ã£o")).toBe("João Conceição");
  });
  it("não mexe em nome certo nem em lixo", () => {
    expect(consertaAcento("Hélia Sousa")).toBe("Hélia Sousa");
    expect(consertaAcento("Ãgua")).toBe("Ãgua");
    expect(consertaAcento("")).toBe("");
  });
});
