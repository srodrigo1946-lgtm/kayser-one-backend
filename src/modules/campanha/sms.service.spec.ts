import { createHmac } from "crypto";
import { motivoFalha, SmsService, TEXTO_SMS } from "./sms.service";

const TOKEN = createHmac("sha256", "u:p").update("sms-recebido").digest("hex");

/** Banco de mentira: responde pelas frases do SQL e guarda o que foi gravado. */
function montar(o: { ligado?: boolean; hoje?: number; envios?: any[]; leads?: string[]; bloqueados?: string[]; semChave?: boolean } = {}) {
  let ligado = o.ligado ?? true;
  const envios: any[] = o.envios ?? [];
  const query = jest.fn(async (sql: string, p: any[] = []) => {
    if (/SELECT 1 FROM campanha_sms /.test(sql)) return ligado ? [{}] : [];
    if (/DELETE FROM campanha_sms /.test(sql)) return void (ligado = false);
    if (/INSERT INTO campanha_sms /.test(sql)) return void (ligado = true);
    if (/count\(\*\)::int AS n/.test(sql)) return [{ n: o.hoje ?? 0 }];
    if (/SELECT fone FROM/.test(sql)) return (o.leads ?? []).map((fone) => ({ fone }));
    if (/^SELECT phone FROM/.test(sql)) return envios;
    if (/SELECT phone, "msgId"/.test(sql)) return envios.filter((e) => ["Pending", "Processed", "Sent"].includes(e.estado));
    if (/SELECT estado FROM/.test(sql)) return envios.slice(-3);
    if (/INSERT INTO campanha_sms_envios/.test(sql)) return envios.push({ phone: p[0], msgId: p[1], estado: "Pending" }), [{ phone: p[0] }];
    if (/SET estado = \$2/.test(sql)) return void (envios.find((e) => e.phone === p[0]).estado = p[1]);
    if (/DELETE FROM campanha_sms_envios/.test(sql)) return void envios.splice(envios.findIndex((e) => e.phone === p[0]), 1);
    return [];
  });
  const manager = { query: jest.fn(async (_: string, [tels]: any[]) => (o.bloqueados ?? []).filter((b) => tels.includes(b))) };
  const s = new SmsService({ query, manager } as any, { get: (k: string) => (o.semChave ? undefined : k.endsWith("USER") ? "u" : "p") } as any);
  return { s, query, envios, ligado: () => ligado };
}
const resposta = (status: number, corpo: any = {}) => ({ ok: status < 400, status, json: async () => corpo });
const enviados = () => (global.fetch as jest.Mock).mock.calls.filter(([u, i]) => u.endsWith("/messages") && i.method === "POST").map(([, i]) => JSON.parse(i.body));

describe("SMS Ano Novo automático (27/12)", () => {
  const original = global.fetch;
  beforeEach(() => (global.fetch = jest.fn().mockResolvedValue(resposta(202)) as any));
  afterAll(() => (global.fetch = original));

  it("texto cabe em 1 SMS, tem o número dele, o SAIR e nada de Duet", () => {
    expect(TEXTO_SMS.length).toBeLessThanOrEqual(160);
    expect(TEXTO_SMS).toMatch(/^[\x20-\x7e]+$/);
    expect(TEXTO_SMS).toContain("99769-3841");
    expect(TEXTO_SMS).toContain("SAIR");
    expect(TEXTO_SMS).not.toMatch(/duet/i);
  });
  it("desligado, sem chave ou já no limite do dia: não manda nada", async () => {
    for (const o of [{ ligado: false }, { semChave: true }, { hoje: 50 }]) await montar({ leads: ["21999991234"], ...o }).s.proximo();
    expect(enviados()).toEqual([]);
  });
  it("manda 1 por vez, no formato certo, pula bloqueado e fixo e nunca repete", async () => {
    const m = montar({ leads: ["2133331234", "21911112222", "(21) 99999-1234", "5521999991234", "21988887777"], bloqueados: ["5521911112222"] });
    await m.s.proximo();
    expect(enviados()).toEqual([expect.objectContaining({ textMessage: { text: TEXTO_SMS }, phoneNumbers: ["+5521999991234"] })]);
    (global.fetch as jest.Mock).mockResolvedValue(resposta(200, { state: "Delivered" }));
    await m.s.proximo();
    await m.s.proximo();
    expect(enviados().map((e) => e.phoneNumbers[0])).toEqual(["+5521999991234", "+5521988887777"]);
    expect(m.ligado()).toBe(false); // acabou a lista
  });
  it("celular desligado (mensagem na espera): não acumula", async () => {
    (global.fetch as jest.Mock).mockResolvedValue(resposta(200, { state: "Pending" }));
    const m = montar({ leads: ["21988887777"], envios: [{ phone: "5521999991234", msgId: "m", estado: "Pending" }] });
    await m.s.proximo();
    expect(enviados()).toEqual([]);
    expect(m.ligado()).toBe(true);
  });
  it("3 falhas seguidas (operadora bloqueando): para sozinho", async () => {
    const m = montar({ leads: ["21988887777"], envios: ["1", "2", "3"].map((phone) => ({ phone, msgId: phone, estado: "Failed" })) });
    await m.s.proximo();
    expect(enviados()).toEqual([]);
    expect(m.ligado()).toBe(false);
  });
  it("chave recusada: para e libera o cliente; queda de internet: segue ligado e não repete o cliente", async () => {
    (global.fetch as jest.Mock).mockResolvedValue(resposta(401));
    const a = montar({ leads: ["21988887777"] });
    await a.s.proximo();
    expect([a.ligado(), a.envios.length]).toEqual([false, 0]);
    (global.fetch as jest.Mock).mockRejectedValue(new Error("timeout"));
    const b = montar({ leads: ["21988887777"] });
    await b.s.proximo();
    expect([b.ligado(), b.envios.length]).toEqual([true, 1]);
  });
  it("só liga se o aviso de SAIR ficou registrado", async () => {
    (global.fetch as jest.Mock).mockResolvedValue(resposta(500));
    const m = montar({ ligado: false });
    await expect(m.s.ligar(true)).rejects.toThrow("celular");
    expect(m.ligado()).toBe(false);
    await expect(montar({ semChave: true }).s.ligar(true)).rejects.toThrow("conectado");
  });
  it("teste diz se o SMS saiu ou por que falhou", async () => {
    expect(motivoFalha({ recipients: [{ state: "Failed", error: "X does not have android.permission.SEND_SMS." }] })).toContain("permissão de SMS");
    expect(motivoFalha({ recipients: [{ error: null }] })).toContain("não informou");
    (global.fetch as jest.Mock).mockResolvedValue(resposta(200, { state: "Failed", recipients: [{ error: "RESULT_NO_DEFAULT_SMS_APP" }] }));
    expect((await montar().s.teste("21999991234")).aviso).toMatch(/NÃO saiu.*chip padrão/);
    (global.fetch as jest.Mock).mockResolvedValue(resposta(200, { state: "Sent" }));
    expect((await montar().s.teste("21999991234")).aviso).toContain("saiu do celular");
  });
  it("SMS recebido: SAIR marca não perturbe; o resto (códigos de banco etc.) é ignorado; sem token não faz nada", async () => {
    const m = montar();
    const manda = (t: string, message: string) => m.s.recebido(t, { payload: { message, sender: "+5521999991234" } });
    await manda(TOKEN, "Seu codigo e 123456");
    await manda("errado", "SAIR");
    expect(m.query).not.toHaveBeenCalled();
    await manda(TOKEN, "Sair");
    expect(m.query.mock.calls[0][0]).toContain('"naoPerturbe" = true');
    expect(m.query.mock.calls[0][1]![0]).toContain("5521999991234");
  });
});
