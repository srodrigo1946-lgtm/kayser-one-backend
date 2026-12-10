import { htmlBarraOlimpica } from "./campanha.service";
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
  it("escapa o nome", () => {
    expect(htmlBarraOlimpica("<b>", "u")).toContain("Olá, &lt;b&gt;!");
  });
});
