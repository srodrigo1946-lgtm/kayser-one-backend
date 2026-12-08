import { WhatsappFlowService } from "./whatsapp-flow.service";

describe("WhatsappFlowService.parseEvolutionMessage", () => {
  let service: WhatsappFlowService;

  beforeEach(() => {
    // Dependências não são usadas no parsing — mocks vazios bastam.
    service = new WhatsappFlowService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  });

  const parse = (payload: any) => (service as any).parseEvolutionMessage(payload);

  it("extrai texto e número de uma mensagem recebida (conversation)", () => {
    const r = parse({
      instance: "user_1",
      data: { key: { remoteJid: "5511999998888@s.whatsapp.net", fromMe: false }, message: { conversation: "Olá!" } },
    });
    expect(r).toEqual({
      remoteJid: "5511999998888",
      remoteJidFull: "5511999998888@s.whatsapp.net",
      isGroup: false,
      text: "Olá!",
      mediaType: null,
      fromMe: false,
      pushName: "",
      instanceName: "user_1",
    });
  });

  it("suporta extendedTextMessage", () => {
    const r = parse({
      data: { key: { remoteJid: "5511@s.whatsapp.net", fromMe: false }, message: { extendedTextMessage: { text: "oi" } } },
    });
    expect(r.text).toBe("oi");
  });

  it("marca fromMe corretamente (mensagem enviada por nós)", () => {
    const r = parse({
      data: { key: { remoteJid: "5511@s.whatsapp.net", fromMe: true }, message: { conversation: "resposta" } },
    });
    expect(r.fromMe).toBe(true);
  });

  it("retorna null quando não há remoteJid", () => {
    expect(parse({ data: { key: {}, message: { conversation: "x" } } })).toBeNull();
  });

  it("aceita payload com data em array", () => {
    const r = parse({
      data: [{ key: { remoteJid: "5511@s.whatsapp.net", fromMe: false }, message: { conversation: "array" } }],
    });
    expect(r.text).toBe("array");
  });

  it("extrai origem/campanha do anúncio (referral do Meta)", () => {
    const r = parse({
      instance: "user_diretor",
      data: {
        key: { remoteJid: "5521999999999@s.whatsapp.net", fromMe: false },
        pushName: "Cliente",
        message: {
          conversation: "Oi, vim do anúncio",
          contextInfo: { externalAdReply: { sourceType: "ad", sourceApp: "instagram", title: "Campanha Verão" } },
        },
      },
    });
    expect(r.ad?.platform).toBe("instagram");
    expect(r.ad?.campaign).toBe("Campanha Verão");
  });

  // Formato REAL do click-to-WhatsApp: o externalAdReply vem VAZIO e quem
  // identifica o anúncio é o entryPointConversionSource. Olhar só o
  // externalAdReply preenchido fazia a fila nunca disparar em anúncio de verdade.
  it("detecta anúncio quando externalAdReply vem vazio (entryPointConversionSource=ctwa_ad)", () => {
    const r = parse({
      instance: "user_diretor",
      data: {
        key: { remoteJid: "5521999999999@s.whatsapp.net", fromMe: false },
        pushName: "Cliente",
        message: {
          conversation: "Oi, vi o anúncio",
          contextInfo: {
            externalAdReply: {},
            entryPointConversionSource: "ctwa_ad",
            entryPointConversionApp: "facebook",
            ctwaPayload: "campanha-lancamento",
          },
        },
      },
    });
    expect(r.ad?.platform).toBe("facebook");
    expect(r.ad?.campaign).toBe("campanha-lancamento");
  });

  it("ctwaPayload em bytes NÃO vira campanha (cartão mostrava {\"0\":65,...})", () => {
    const { textoCurto } = require("./whatsapp-flow.service");
    expect(textoCurto({ 0: 65, 1: 102 })).toBeUndefined();
    expect(textoCurto('{"0":65,"1":102}')).toBeUndefined();
    expect(textoCurto("x".repeat(200))).toBeUndefined();
    expect(textoCurto("  Agende sua visita! DUET ")).toBe("Agende sua visita! DUET");
  });

  it("detecta anúncio mesmo SEM externalAdReply nenhum", () => {
    const r = parse({
      instance: "user_diretor",
      data: {
        key: { remoteJid: "5521999999999@s.whatsapp.net", fromMe: false },
        message: {
          conversation: "Oi",
          contextInfo: { entryPointConversionSource: "ctwa_ad", entryPointConversionApp: "instagram" },
        },
      },
    });
    expect(r.ad?.platform).toBe("instagram");
  });

  // Caso real (Lorena Altino): o referral do anúncio veio ANINHADO numa
  // imageMessage — os caminhos fixos antigos não pegavam, a busca em
  // profundidade pega. Era um anúncio do Instagram ("Pontal!") que não virava lead.
  it("detecta anúncio com referral aninhado em imageMessage (busca profunda)", () => {
    const r = parse({
      instance: "user_diretor",
      data: {
        key: { remoteJid: "5521969509865@s.whatsapp.net", fromMe: false },
        pushName: "Lorena Altino",
        message: {
          imageMessage: {
            caption: "Olá! Posso ter mais informações sobre isso?",
            contextInfo: {
              externalAdReply: { title: "Pontal !", sourceUrl: "https://instagram.com/..." },
            },
          },
          extendedTextMessage: { text: "Olá! Posso ter mais informações sobre isso?" },
        },
      },
    });
    expect(r.ad?.platform).toBe("instagram");
    expect(r.ad?.campaign).toBe("Pontal !");
  });

  it("guarda o cartão do anúncio (título, texto, imagem, link) pra mostrar na conversa", () => {
    const r = parse({
      instance: "user_diretor",
      data: {
        key: { remoteJid: "5521993924807@s.whatsapp.net", fromMe: false },
        message: {
          extendedTextMessage: {
            text: "Quais são as condições de pagamento?",
            contextInfo: {
              externalAdReply: {
                title: "Agende sua visita! DUET",
                body: "EMPREENDIMENTO PRONTO NA BARRA",
                thumbnailUrl: "https://scontent.fb/x.jpg",
                sourceUrl: "https://fb.me/abc",
                mediaType: 2,
                sourceApp: "facebook",
              },
            },
          },
        },
      },
    });
    const c = JSON.parse(r.ad!.preview!);
    expect(c).toEqual(expect.objectContaining({ titulo: "Agende sua visita! DUET", texto: "EMPREENDIMENTO PRONTO NA BARRA", imagem: "https://scontent.fb/x.jpg", link: "https://fb.me/abc", video: true }));
    // anúncio sem título nem imagem (formato vazio): sem cartão
    const vazio = parse({
      instance: "user_diretor",
      data: { key: { remoteJid: "5521999@s.whatsapp.net" }, message: { extendedTextMessage: { text: "oi", contextInfo: { externalAdReply: {}, entryPointConversionSource: "ctwa_ad" } } } },
    });
    expect(vazio.ad?.preview).toBeUndefined();
  });

  it("NÃO marca como anúncio uma mensagem comum com contextInfo (resposta citada)", () => {
    const r = parse({
      instance: "user_diretor",
      data: {
        key: { remoteJid: "5521999999999@s.whatsapp.net", fromMe: false },
        message: {
          extendedTextMessage: {
            text: "respondendo",
            contextInfo: { stanzaId: "ABC", participant: "5521988887777@s.whatsapp.net" },
          },
        },
      },
    });
    expect(r.ad).toBeUndefined();
  });
});

describe("IA fora do plantão — marca própria", () => {
  const { promptForaDoPlantao } = require("./whatsapp-flow.service");
  it("com marca, a IA se apresenta como One da imobiliária (sem Kayser); sem marca, continua Kayser", () => {
    const comMarca = promptForaDoPlantao("Casa Nova Imóveis");
    expect(comMarca).toContain("Eu sou a *One*, assistente de inteligência artificial da *Casa Nova Imóveis*");
    expect(comMarca).not.toMatch(/Eu sou o \*Kayser\*/);
    expect(promptForaDoPlantao(null)).toContain("Eu sou o *Kayser*");
  });
});

describe("Gatilhos da SDR (02/12)", () => {
  const { pedeEspecialista } = require("./whatsapp-flow.service");
  it("pediu corretor/pessoa/simulação/como funciona → transfere", () => {
    for (const t of ["quero falar com um corretor", "Quero falar com uma pessoa", "posso falar com especialista?", "quero uma simulação", "quero saber como funciona"]) {
      expect(pedeEspecialista(t)).toBe(true);
    }
  });
  it("conversa normal não transfere", () => {
    for (const t of ["é pra morar", "minha renda é 8 mil", "quero agendar sábado", "tenho 30 mil de entrada"]) {
      expect(pedeEspecialista(t)).toBe(false);
    }
  });
});

describe("Mensagens do mesmo cliente uma de cada vez (08/12 — 2 leads 'Branco')", () => {
  it("duas mensagens juntas do mesmo número não rodam ao mesmo tempo; números diferentes rodam em paralelo", async () => {
    const s: any = new WhatsappFlowService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const log: string[] = [];
    s.processarInbound = async (p: any) => {
      const id = `${p.data.key.remoteJid.split("@")[0]}#${p.data.message.conversation}`;
      log.push(`ini ${id}`);
      await new Promise((r) => setTimeout(r, 20));
      log.push(`fim ${id}`);
      return id;
    };
    const msg = (jid: string, txt: string) => ({ instance: "user_d", data: { key: { remoteJid: `${jid}@s.whatsapp.net`, fromMe: false }, message: { conversation: txt } } });
    await Promise.all([s.handleInbound(msg("5521984013545", "a")), s.handleInbound(msg("5521984013545", "b")), s.handleInbound(msg("5521999990000", "c"))]);
    const iA = log.indexOf("fim 5521984013545#a");
    expect(iA).toBeGreaterThan(-1);
    expect(iA).toBeLessThan(log.indexOf("ini 5521984013545#b")); // b só começa depois de a terminar
    expect(log.indexOf("ini 5521999990000#c")).toBeLessThan(iA); // outro cliente não espera
    expect(s.filaPorContato.size).toBe(0);
  });
});
