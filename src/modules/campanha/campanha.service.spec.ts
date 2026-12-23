import { CampanhaService, emailValido, htmlBarraOlimpica } from "./campanha.service";

describe("emailValido (23/12: 47% devolvidos por e-mail falso no cadastro)", () => {
  it("recusa o preenchimento falso e aceita cliente de verdade", () => {
    expect(emailValido("sememailc824af4ed9bd@notificalead.com.br")).toBe(false);
    expect(emailValido(" SemEmail@gmail.com ")).toBe(false);
    expect(emailValido("sem-email@x.com")).toBe(false);
    expect(emailValido("maria@naotememail.com")).toBe(false);
    expect(emailValido("abc@ffid.tech")).toBe(false);
    expect(emailValido("semiramis@gmail.com")).toBe(true);
    expect(emailValido("maria@hotmail.com")).toBe(true);
  });
});

describe("formulário do e-mail → fila normal", () => {
  const montar = (existente: any, temDono = false) => {
    const leadsRepo: any = {
      manager: { query: jest.fn().mockResolvedValue([]) },
      findOne: jest.fn().mockResolvedValue(existente),
      update: jest.fn(),
      create: jest.fn((x) => x),
      save: jest.fn(async (x) => ({ id: "novo", ...x })),
    };
    const conversations: any = { findOrCreateByPhone: jest.fn().mockResolvedValue({ id: "cv", leadId: null }), setLead: jest.fn() };
    const leadQueue: any = { enqueueLead: jest.fn(), devolverAoDono: jest.fn().mockResolvedValue(temDono) };
    const s = new CampanhaService(leadsRepo, { get: () => "" } as any, conversations, leadQueue);
    return { s, leadsRepo, conversations, leadQueue };
  };
  const dados = { nome: "Maria", telefone: "(21) 99999-1234", bairro: "Barra Olímpica", renda: "R$ 8.000" };

  it("lead novo: cria com bairro/renda e entra na fila normal", async () => {
    const m = montar(null);
    await m.s.formulario(dados);
    expect(m.leadsRepo.save.mock.calls[0][0]).toMatchObject({ name: "Maria", bairro: "Barra Olímpica", renda: 8000 });
    expect(m.leadQueue.enqueueLead).toHaveBeenCalledWith({ conversationId: "cv", leadId: "novo" });
  });
  it("lead do e-mail já existe: atualiza e enfileira", async () => {
    const m = montar({ id: "l1", whatsapp: "21999991234", observacoes: "antiga" });
    await m.s.formulario({ ...dados, leadId: "11111111-1111-1111-1111-111111111111" });
    expect(m.leadsRepo.save).not.toHaveBeenCalled();
    expect(m.leadsRepo.update.mock.calls[0][1].observacoes).toContain("Renda bruta: R$ 8.000");
    expect(m.leadQueue.enqueueLead).toHaveBeenCalledWith({ conversationId: "cv", leadId: "l1" });
  });
  it("lead que já tem dono (corretor ou gerente): volta pro dono, não entra na fila", async () => {
    const m = montar({ id: "l1", whatsapp: "21999991234", responsavelId: "c1" }, true);
    await m.s.formulario({ ...dados, leadId: "11111111-1111-1111-1111-111111111111" });
    expect(m.leadQueue.devolverAoDono).toHaveBeenCalledWith("cv", "l1");
    expect(m.leadQueue.enqueueLead).not.toHaveBeenCalled();
  });
  it("recusa sem telefone", async () => {
    await expect(montar(null).s.formulario({ ...dados, telefone: "123" })).rejects.toThrow();
  });
});
import { ehRespostaCampanha } from "../whatsapp/whatsapp-flow.service";

describe("ehRespostaCampanha (botão WhatsApp do e-mail → IA e depois fila normal)", () => {
  it("reconhece a mensagem pronta do botão", () => {
    expect(ehRespostaCampanha("Olá! Vi o vídeo do apartamento na Barra Olímpica e quero saber mais.")).toBe(true);
  });
  it("não pega conversa comum", () => {
    expect(ehRespostaCampanha("Moro na Barra Olímpica")).toBe(false);
    expect(ehRespostaCampanha("vi o vídeo")).toBe(false);
  });
});

describe("htmlBarraOlimpica (e-mail remarketing 10/12)", () => {
  const html = htmlBarraOlimpica("Maria", "https://x/sair?l=1&t=2");
  it("tem vídeo, vitrine, WhatsApp, pronto/lançamento e descadastro", () => {
    expect(html).toContain("barra-olimpica.mp4");
    expect(html).toContain("https://imoveis.kayserone.com.br/");
    expect(html).toContain("wa.me/5521997693841");
    expect(html).toContain("prontos para morar");
    expect(html).toContain("lançamentos");
    expect(html).toContain("https://x/sair?l=1&t=2");
    expect(html).toContain("Olá, Maria!");
  });
  it("não fala Duet (Rodrigo: só Barra Olímpica)", () => {
    expect(html.toLowerCase()).not.toContain("duet");
  });
  it("com leadId, links e capa passam pelo contador do K1", () => {
    const h = htmlBarraOlimpica("Ana", "u", "abc");
    for (const k of ["video", "vitrine", "whats", "abriu"]) expect(h).toContain(`/campanha/ev?l=abc&k=${k}`);
    expect(h).not.toContain("wa.me");
  });
  it("tem o botão do formulário", () => {
    expect(html).toContain("https://www.kayserone.com.br/barra-olimpica");
    expect(htmlBarraOlimpica("Ana", "u", "abc")).toContain("/campanha/ev?l=abc&k=form");
  });
  it("escapa o nome", () => {
    expect(htmlBarraOlimpica("<b>", "u")).toContain("Olá, &lt;b&gt;!");
  });
});
