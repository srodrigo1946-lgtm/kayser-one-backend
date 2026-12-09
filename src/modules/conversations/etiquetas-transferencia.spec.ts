import { ConversationsService, etiquetasDoLead } from "./conversations.service";
import { WhatsappService } from "../whatsapp/whatsapp.service";

describe("etiquetasDoLead", () => {
  it("fila + anúncio + plataforma", () => {
    expect(etiquetasDoLead({ fromAd: true, lead: { swat: true, sdr: true, origem: "instagram" } })).toEqual(["SWAT", "SDR", "Anúncio", "Instagram"]);
    expect(etiquetasDoLead({ lead: { bolsao: true, origem: "google_ads" } })).toEqual(["Bolsão", "Anúncio", "Google Ads"]);
    expect(etiquetasDoLead({ lead: { source: "formulario_meta" } })).toEqual(["Formulário Meta"]);
    expect(etiquetasDoLead({ lead: { source: "whatsapp", origem: "whatsapp" } })).toEqual([]);
  });
});

describe("ConversationsService.avisarTransferencia", () => {
  const montar = (corretor: any) => {
    const wa = { etiquetarChat: jest.fn(async () => []), sendText: jest.fn(async () => ({})) };
    const moduleRef: any = { get: (t: any) => (t === WhatsappService ? wa : null) };
    const users: any = { findOne: async () => corretor };
    const s = new ConversationsService({} as any, {} as any, {} as any, users, {} as any, {} as any, {} as any, moduleRef);
    return { s, wa };
  };
  const conv: any = { instanceOwnerId: "D", remoteJid: "5521999990000@s.whatsapp.net", fromAd: true, lead: { swat: true, sdr: true, origem: "facebook", empreendimento: "Duet Barra", name: "Cliente X", phone: "21999990000" } };

  it("etiqueta o chat no número central e avisa o corretor sem dados do cliente nem SDR", async () => {
    const { s, wa } = montar({ id: "c1", whatsapp: "21988887777" });
    await s.avisarTransferencia(conv, "c1");
    expect(wa.etiquetarChat).toHaveBeenCalledWith("user_D", conv.remoteJid, ["SWAT", "SDR", "Anúncio", "Facebook"]);
    const [inst, fone, msg] = (wa.sendText as jest.Mock).mock.calls[0];
    expect([inst, fone]).toEqual(["user_D", "21988887777"]);
    expect(msg).toContain("SWAT · Anúncio · Facebook");
    expect(msg).toContain("Duet Barra");
    expect(msg).not.toMatch(/SDR|Cliente X|99999/);
  });

  it("corretor sem WhatsApp: só etiqueta; erro da Evolution não quebra", async () => {
    const { s, wa } = montar({ id: "c1" });
    await s.avisarTransferencia(conv, "c1");
    expect(wa.sendText).not.toHaveBeenCalled();
    wa.etiquetarChat.mockRejectedValueOnce(new Error("fora"));
    await expect(s.avisarTransferencia(conv, "c1")).resolves.toBeUndefined();
  });
});
