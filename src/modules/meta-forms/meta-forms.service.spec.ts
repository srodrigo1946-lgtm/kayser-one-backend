import { MetaFormsService, mensagemFormulario, telefoneWhatsapp, tokenConfere } from "./meta-forms.service";

function svc() {
  const conversations: any = {};
  const leadQueue: any = {};
  const leadsRepo: any = {};
  const config: any = { get: () => "" };
  // Token vem das Configurações (banco), como em produção.
  const settings: any = { get: async () => ({ metaVerifyToken: "segredo", metaPageToken: "" }) };
  return new MetaFormsService(conversations, leadQueue, leadsRepo, config, settings, {} as any);
}

describe("1ª mensagem do formulário (02/11)", () => {
  function montar(lead: any, atrib: any) {
    const enviados: string[] = [];
    const repos: Record<string, any> = {
      User: { findOne: async () => ({ id: "dir", role: "diretor" }) },
      Conversation: { findOne: async () => ({ id: "cv1", instanceOwnerId: "dir" }) },
      Message: { count: async () => 0 },
      LeadQueueAssignment: { findOne: async () => atrib },
    };
    const leadsRepo: any = {
      find: async () => [lead],
      manager: { getRepository: (e: any) => repos[e.name] },
    };
    const whatsapp: any = { pausado: async () => false, conectado: async () => true, sendText: async (_i: string, _p: string, t: string) => enviados.push(t), pausaEntreDisparos: async () => null };
    const settings: any = { get: async () => ({ aiAutoReply: true }) };
    const conversations: any = { addMessage: async () => null };
    const s = new MetaFormsService(conversations, {} as any, leadsRepo, { get: () => "" } as any, settings, whatsapp);
    return { s, enviados };
  }
  const base = { id: "L1", name: "pedro toledo", phone: "5521976020000", empreendimento: "Ilha stay home Resort" };
  it("lead colocado na mão com corretor: o Kayser NÃO manda a 1ª mensagem", async () => {
    const { s, enviados } = montar({ ...base, responsavelId: "sandra" }, null);
    await s.contatarPendentes();
    expect(enviados).toHaveLength(0);
  });
  it("lead do formulário que passou pela fila (ou sem dono) continua recebendo", async () => {
    const a = montar({ ...base, responsavelId: "sandra" }, { status: "pendente", assignedToId: "sandra" });
    await a.s.contatarPendentes();
    expect(a.enviados).toHaveLength(1);
    const b = montar({ ...base, responsavelId: null }, null);
    await b.s.contatarPendentes();
    expect(b.enviados).toHaveLength(1);
  });
});

describe("MetaFormsService", () => {
  it("verify devolve o challenge só com o token certo", async () => {
    expect(await svc().verify("subscribe", "segredo", "123")).toBe("123");
    expect(await svc().verify("subscribe", "errado", "123")).toBeNull();
    expect(await svc().verify("outro", "segredo", "123")).toBeNull();
  });

  it("mapFieldData extrai nome, telefone (só dígitos) e email", () => {
    const fd = [
      { name: "full_name", values: ["Lorena Altino"] },
      { name: "phone_number", values: ["+55 21 96950-9865"] },
      { name: "email", values: ["a@b.com"] },
    ];
    const r = (svc() as any).mapFieldData(fd);
    expect(r).toEqual({ name: "Lorena Altino", phone: "5521969509865", email: "a@b.com", respostas: [] });
  });

  it("mapFieldData usa fallback quando falta nome", () => {
    const r = (svc() as any).mapFieldData([{ name: "phone_number", values: ["21999"] }]);
    expect(r.name).toBe("Contato do formulário");
    expect(r.phone).toBe("21999");
  });

  it("só aceita lead dos formulários marcados (ex.: só o 'Ilha stay lead')", async () => {
    const settings: any = { get: async () => ({ metaFormIds: "960631980396672" }) };
    const s: any = new MetaFormsService({} as any, {} as any, {} as any, { get: () => "" } as any, settings, {} as any);
    const forms: Record<string, [string, string]> = {
      L1: ["960631980396672", "Ilha stay lead"],
      L2: ["26634231496201321", "Barra Olimpica"],
      L3: ["999", "SWAT 10 Stillo"],
      L4: ["888", "Campanha SDR Dezembro"],
    };
    s.fetchLead = async (id: string) => ({ name: "X", phone: "21999998888", formId: forms[id][0], formulario: forms[id][1] });
    const criados: string[] = [];
    s.criarLead = async (d: any) => (criados.push(d.formulario), true);
    const evento = (leadgen_id: string) => ({ field: "leadgen", value: { leadgen_id, form_id: forms[leadgen_id][0] } });
    await s.handleLeadgen({ entry: [{ changes: [evento("L1"), evento("L2"), evento("L3"), evento("L4")] }] });
    // Barra Olímpica (não marcado) fica fora; formulário com SWAT ou SDR no nome entra sozinho (02/12).
    expect(criados).toEqual(["Ilha stay lead", "SWAT 10 Stillo", "Campanha SDR Dezembro"]);
  });

  it("1ª mensagem do formulário: Kayser fora do plantão, corretor no plantão", () => {
    const k = mensagemFormulario({ nome: "Zilda", empreendimento: "Ilha stay home Resort", kayser: true });
    expect(k).toContain("Olá, Zilda!");
    expect(k).toContain("Eu sou o *Kayser*");
    expect(k).toContain("*Ilha stay home Resort*");
    const c = mensagemFormulario({ nome: "Zilda", empreendimento: "Ilha stay home Resort", corretor: "Marcelo Dias", kayser: false });
    expect(c).toContain("especialista *Marcelo Dias*");
    expect(c).not.toContain("Kayser");
    expect(mensagemFormulario({ nome: "", kayser: false })).toContain("Olá! 👋 Recebemos seu cadastro sobre o imóvel");
    // Campanha SDR (02/12): não cita empreendimento — Recreio e Barra Olímpica.
    const sdr = mensagemFormulario({ nome: "Agnaldo", empreendimento: "Ilha stay home Resort", kayser: true, sdr: true });
    expect(sdr).toContain("comprar seu apartamento no *Recreio* e na *Barra Olímpica*");
    expect(sdr).not.toContain("Ilha");
    expect(sdr).toContain("*morar* ou pra *investir*?");
    // 07/12 "se preencheu o formulário, não pergunta novamente" (caso Rosana: morar/investir e renda no form).
    const { respostasDasObservacoes } = require("../conversations/conversations.service");
    const obs = "📋 Respostas do formulário:\nInteresse: comprar apartamento no Recreio e na Barra Olímpica\nRenda bruta: Até R$ 3.000\nMora ou investir: Ambos\nAnúncio: SDR | SDR03 | SDR 05";
    const resp = respostasDasObservacoes(obs);
    expect(resp).toEqual(["Interesse: comprar apartamento no Recreio e na Barra Olímpica", "Renda bruta: Até R$ 3.000", "Mora ou investir: Ambos"]);
    const rosana = mensagemFormulario({ nome: "Rosana", kayser: true, sdr: true, respostas: resp });
    expect(rosana).not.toContain("*morar* ou pra *investir*");
    expect(rosana).not.toContain("renda");
    expect(rosana).toContain("*entrada*");
    expect(mensagemFormulario({ nome: "R", kayser: true, sdr: true, respostas: ["Mora ou investir: Morar"] })).toContain("*renda bruta*");
    expect(mensagemFormulario({ nome: "R", kayser: true, sdr: true, respostas: [...resp, "Valor de entrada: 20 mil"] })).toContain("*stand de vendas*");
    expect(respostasDasObservacoes("anotação do corretor")).toEqual([]);
    // Só form com "SDR" no nome vai pra Fila SDR; Ilha Stay é fila normal (02/12).
    const { ehFormSdr } = require("./meta-forms.service");
    expect(ehFormSdr("SDR 4")).toBe(true);
    expect(ehFormSdr("SDR4")).toBe(true);
    expect(ehFormSdr("Recreio_SDR_dez")).toBe(true);
    expect(ehFormSdr("leadsdr")).toBe(true);
    expect(ehFormSdr("Ilha stay lead")).toBe(false);
    expect(ehFormSdr("Vitrine - Geral")).toBe(false);
  });

  it("token vazio configurado NUNCA libera (lead-direct / webhook)", async () => {
    expect(tokenConfere("", "")).toBe(false);
    expect(tokenConfere(undefined, "")).toBe(false);
    expect(tokenConfere("x", "")).toBe(false);
    expect(tokenConfere("segredo", "segredo")).toBe(true);
    expect(tokenConfere("segred0", "segredo")).toBe(false);
    const semToken: any = new MetaFormsService({} as any, {} as any, {} as any, { get: () => "" } as any, { get: async () => ({}) } as any, {} as any);
    semToken.criarLead = async () => { throw new Error("não devia criar"); };
    expect(await semToken.recebeDireto("", { nome: "X", telefone: "21988887777" })).toEqual({ ok: false });
  });

  it("evento SEM form_id não fura o filtro (confere o form real da Graph)", async () => {
    const settings: any = { get: async () => ({ metaFormIds: "960631980396672" }) };
    const s: any = new MetaFormsService({} as any, {} as any, {} as any, { get: () => "" } as any, settings, {} as any);
    const criados: string[] = [];
    s.fetchLead = async () => ({ name: "X", phone: "5521988887777", formId: "26634231496201321" });
    s.criarLead = async (d: any) => criados.push(d.phone);
    await s.handleLeadgen({ entry: [{ changes: [{ field: "leadgen", value: { leadgen_id: "L9" } }] }] });
    expect(criados).toEqual([]);
  });

  it("telefone do formulário ganha o 55 do Brasil", () => {
    expect(telefoneWhatsapp("(21) 99999-1234")).toBe("5521999991234");
    expect(telefoneWhatsapp("+55 22 99931-9467")).toBe("5522999319467");
  });

  it("recebeDireto rejeita token errado e aceita o certo", async () => {
    const s: any = svc();
    const criados: any[] = [];
    s.criarLead = async (d: any) => criados.push(d); // não toca no banco no teste

    expect(await s.recebeDireto("errado", { nome: "X", telefone: "21988887777" })).toEqual({ ok: false });
    expect(criados).toHaveLength(0);

    const r = await s.recebeDireto("segredo", { nome: "Lorena", telefone: "+55 21 96950-9865", email: "a@b.com" });
    expect(r).toEqual({ ok: true });
    expect(criados[0]).toMatchObject({ name: "Lorena", phone: "5521969509865", email: "a@b.com", respostas: [] });
  });
});
