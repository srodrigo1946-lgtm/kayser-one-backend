import { LeadQueueService } from "../lead-queue/lead-queue.service";
import { assunto, CampanhaService, celularValido, DESTINOS, emailValido, htmlAnoNovo, htmlBarraOlimpica } from "./campanha.service";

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

describe("e-mail de Ano Novo (28 e 29/12)", () => {
  afterEach(() => jest.useRealTimers());
  const montar = () => {
    const query = jest.fn(async (sql: string) =>
      /JOIN \(SELECT "leadId"/.test(sql)
        ? [{ id: "a", name: "Ana", email: "ana@gmail.com" }, { id: "b", name: "Ana", email: "ANA@gmail.com" }, { id: "c", name: "X", email: "semema@notificalead.com.br" }]
        : [{ id: "z", name: "Zé", email: "ze@gmail.com" }]
    );
    const s = new CampanhaService({ query } as any, { get: () => "x" } as any, {} as any, {} as any);
    const enviar = jest.spyOn(s as any, "enviar").mockResolvedValue(undefined);
    return { s, enviar };
  };
  it("dia 28: só Ano Novo, 1 por e-mail e sem e-mail falso; dia 30 volta o de dezembro", async () => {
    jest.useFakeTimers({ now: new Date("2026-12-28T13:00:00Z") });
    const m = montar();
    await m.s.retomarDiario();
    expect(m.enviar.mock.calls).toEqual([[[{ to: "ana@gmail.com", nome: "Ana", leadId: "a" }], "anoNovo"]]);
    jest.setSystemTime(new Date("2026-12-30T13:00:00Z"));
    const n = montar();
    await n.s.retomarDiario();
    expect(n.enviar.mock.calls[0]).toEqual([[{ to: "ze@gmail.com", nome: "Zé", leadId: "z" }], "dezembro"]);
  });
  it("todos os links do e-mail têm destino, com descadastro e sem Duet", () => {
    const html = htmlAnoNovo("Maria", "https://x/sair", "l1");
    const ks = [...html.matchAll(/&k=(\w+)/g)].map((x) => x[1]);
    expect(new Set(ks)).toEqual(new Set(["an_video", "an_abriu", "an_whats", "an_form", "an_vitrine"]));
    ks.forEach((k) => expect(DESTINOS[k]).toMatch(/^https:/));
    expect(ehRespostaCampanha(decodeURIComponent(DESTINOS.an_whats))).toBe(true);
    expect(html).toContain('href="https://x/sair"');
    expect(html).not.toMatch(/duet|<a style/i);
    expect(assunto("Maria", "anoNovo")).toBe("Maria, que tal começar 2027 na casa nova?");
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
    const leadQueue: any = { enqueueLead: jest.fn(), campanhaSms: jest.fn(), devolverAoDono: jest.fn().mockResolvedValue(temDono) };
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
  it("SMS de Ano Novo (27/12): usa a regra do SMS, sem selo de e-mail e sem trocar o dono", async () => {
    const m = montar({ id: "l1", whatsapp: "21999991234", responsavelId: "c1" }, true);
    await m.s.formulario({ ...dados, canal: "sms" });
    expect(m.leadQueue.campanhaSms).toHaveBeenCalledWith("cv", "l1");
    expect(m.leadQueue.enqueueLead).not.toHaveBeenCalled();
    const gravou = m.leadsRepo.update.mock.calls[0][1];
    expect(gravou).not.toHaveProperty("responsavelId");
    expect(gravou).not.toHaveProperty("remarketingEm");
    expect(gravou.observacoes).toContain("SMS Ano Novo");
  });
  it("SMS: com dono fica com o dono; sem dono volta pra fila de origem (SWAT, SDR ou normal)", async () => {
    const rodar = async (lead: any, comDono: boolean) => {
      const eu: any = { devolverAoDono: jest.fn().mockResolvedValue(comDono), enqueueLead: jest.fn(), leadsRepo: { query: jest.fn().mockResolvedValue([]), findOne: jest.fn().mockResolvedValue(lead) } };
      await LeadQueueService.prototype.campanhaSms.call(eu, "cv", "l1");
      return eu;
    };
    const dono = await rodar({ swat: true }, true);
    expect(dono.enqueueLead).not.toHaveBeenCalled();
    expect(dono.leadsRepo.query.mock.calls[0][1]).toEqual(["l1", "dono"]);
    for (const [lead, fila] of [
      [{ swat: true, sdr: false }, { swat: true, sdr: false }],
      [{ swat: false, sdr: true }, { swat: false, sdr: true }],
      [{}, { swat: false, sdr: false }],
    ]) {
      const eu = await rodar(lead, false);
      expect(eu.enqueueLead).toHaveBeenCalledWith({ conversationId: "cv", leadId: "l1", ...fila });
      expect(eu.leadsRepo.query.mock.calls[0][1]).toEqual(["l1", "fila"]);
    }
  });
  it("reconhece quem chamou pelo WhatsApp da página do SMS (e não confunde com o e-mail)", () => {
    const msg = "Olá! Ano novo, apê novo: quero ver as opções na Barra Olímpica.";
    expect(ehRespostaSms(msg)).toBe(true);
    expect(ehRespostaCampanha(msg)).toBe(false);
    expect(ehRespostaSms("feliz ano novo!")).toBe(false);
  });
  it("SMS: só celular brasileiro com DDD, 1 por número", async () => {
    expect(celularValido("(21) 99999-1234")).toBe(true);
    expect(celularValido("5521999991234")).toBe(true);
    expect(celularValido("(21) 3333-1234")).toBe(false);
    expect(celularValido(null)).toBe(false);
    const linha = (fone: string, x = {}) => ({ fone, quente: false, recente: false, abriu: false, ...x });
    const query = jest.fn().mockResolvedValue([linha("21999991234", { quente: true }), linha("5521999991234"), linha("2133331234"), linha("21988887777", { recente: true })]);
    const s = new CampanhaService({ query } as any, {} as any, {} as any, {} as any);
    expect(await s.previaSms()).toEqual({ total: 2, quentes: 1, ultimos30dias: 1, abriramEmail: 0 });
  });
  it("recusa sem telefone", async () => {
    await expect(montar(null).s.formulario({ ...dados, telefone: "123" })).rejects.toThrow();
  });
});
import { ehRespostaCampanha, ehRespostaSms } from "../whatsapp/whatsapp-flow.service";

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
