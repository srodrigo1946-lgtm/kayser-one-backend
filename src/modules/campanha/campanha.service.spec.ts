import { htmlBarraOlimpica } from "./campanha.service";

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
  it("escapa o nome", () => {
    expect(htmlBarraOlimpica("<b>", "u")).toContain("Olá, &lt;b&gt;!");
  });
});
