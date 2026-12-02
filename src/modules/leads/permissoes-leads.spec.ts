import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { LeadsService } from "./leads.service";
import { UserRole } from "../users/user.entity";

function servico(query: (q: string, p?: any[]) => any, escopo: string[] | null = ["c1"]) {
  const leadsRepo: any = { manager: { query: async (q: string, p?: any[]) => query(q, p) } };
  const users: any = { getScopeIds: async () => escopo };
  return new LeadsService(leadsRepo, {} as any, {} as any, {} as any, users, { get: () => undefined } as any);
}

describe("Permissões de leads (segurança 02/10)", () => {
  it("coluna 'só gerentes' barra corretor em qualquer rota, libera gestor", async () => {
    const s: any = servico(async () => [{ somenteGestores: true }]);
    await expect(s.checarColunaGestores("arquivo_times", { role: UserRole.CORRETOR })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.checarColunaGestores("arquivo_times", { role: UserRole.GERENTE })).resolves.toBeUndefined();
  });

  it("apagar planilha: corretor só apaga os leads que ainda estão com ele", async () => {
    const qs: { q: string; p?: any[] }[] = [];
    const s = servico(async (q, p) => {
      qs.push({ q, p });
      if (q.includes("FROM lead_imports")) return [{ id: "imp", userId: "c1" }];
      if (q.startsWith("SELECT id FROM leads")) return [{ id: "l1" }];
      if (q.includes("COUNT(*)")) return [{ n: 2 }];
      return [];
    });
    const r = await s.apagarImportacao("imp", { id: "c1", name: "C", role: UserRole.CORRETOR } as any);
    const sel = qs.find((x) => x.q.startsWith("SELECT id FROM leads"))!;
    expect(sel.q).toContain(`"responsavelId"::text = ANY($2)`);
    expect(sel.p).toEqual(["imp", ["c1"]]);
    expect(r).toEqual({ removidos: 1, mantidos: 2 });
    expect(qs.some((x) => x.q.includes("apagado = true"))).toBe(false); // ainda tem lead da planilha
  });

  it("apagar planilha: gerente apaga os leads com ele e com o time dele (30/11)", async () => {
    const qs: { q: string; p?: any[] }[] = [];
    const s = servico(async (q, p) => {
      qs.push({ q, p });
      if (q.includes("FROM lead_imports")) return [{ id: "imp", userId: "g1" }];
      if (q.startsWith("SELECT id FROM leads")) return [{ id: "l1" }, { id: "l2" }];
      if (q.includes("COUNT(*)")) return [{ n: 0 }];
      return [];
    }, ["g1", "c1", "c2"]);
    const r = await s.apagarImportacao("imp", { id: "g1", name: "G", role: UserRole.GERENTE } as any);
    expect(qs.find((x) => x.q.startsWith("SELECT id FROM leads"))!.p).toEqual(["imp", ["g1", "c1", "c2"]]);
    expect(r).toEqual({ removidos: 2, mantidos: 0 });
    expect(qs.some((x) => x.q.includes("apagado = true"))).toBe(true);
  });

  it("chave da planilha: SDR só na planilha do Diretor; troca tira do caminho antigo e marca o novo (30/11)", async () => {
    const qs: { q: string; p?: any[] }[] = [];
    let dono = { userId: "g1", role: UserRole.GERENTE };
    const s = servico(async (q, p) => {
      qs.push({ q, p });
      if (q.includes("FROM lead_imports")) return [dono];
      if (q.includes(`"viaSdr" = true`)) return [{ id: "l1" }, { id: "l2" }];
      if (q.includes(`"viaSwat" = true`)) return [{ id: "l3" }];
      return [];
    });
    const diretor = { id: "d", name: "D", role: UserRole.DIRETOR } as any;
    // Planilha de gerente: nem o gerente nem o Diretor mandam pra SDR — e nada é mexido.
    await expect(s.destinoImportacao("imp", "sdr", { id: "g1", role: UserRole.GERENTE } as any)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(s.destinoImportacao("imp", "sdr", diretor)).rejects.toBeInstanceOf(BadRequestException);
    expect(qs.some((x) => x.q.startsWith("UPDATE"))).toBe(false);
    await expect(s.destinoImportacao("imp", "nenhuma", { id: "g1", name: "G", role: UserRole.GERENTE } as any)).resolves.toEqual({ naFila: 0 });
    await expect(s.destinoImportacao("imp", "nenhuma", { id: "g2", role: UserRole.GERENTE } as any)).rejects.toBeInstanceOf(ForbiddenException);
    // Planilha do Diretor → SDR.
    dono = { userId: "d", role: UserRole.DIRETOR };
    expect(await s.destinoImportacao("imp", "sdr", diretor)).toEqual({ naFila: 2 });
    expect(qs.some((x) => x.q.includes(`"filaEquipeId" = NULL, "viaSdr" = false, "viaSwat" = false`) && x.q.includes(`"reengajadoEm" IS NULL`))).toBe(true);
    // Planilha do Diretor → SWAT; gerente não manda nem pra SWAT.
    expect(await s.destinoImportacao("imp", "swat", diretor)).toEqual({ naFila: 1 });
    await expect(s.destinoImportacao("imp", "swat", { id: "g1", role: UserRole.GERENTE } as any)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it("recuperar lead excluído (02/12): desbloqueia o telefone, recria e devolve ao mesmo corretor", async () => {
    const qs: { q: string; p?: any[] }[] = [];
    const leadsRepo: any = {
      manager: {
        query: async (q: string, p?: any[]) => {
          qs.push({ q, p });
          if (q.includes("FROM conversations")) return [{ id: "cv1", contactName: "agnLdo", remoteJid: "5521999998888@s.whatsapp.net", assignedToId: "D" }];
          if (q.includes("FROM lead_queue_assignments a")) return [{ assignedToId: "C7" }];
          return [];
        },
      },
      create: (v: any) => v,
      save: async (v: any) => ({ ...v, id: "novo" }),
    };
    const s = new LeadsService(leadsRepo, {} as any, {} as any, {} as any, { getScopeIds: async () => null } as any, { get: () => undefined } as any);
    const r = await s.recuperarExcluido("agnLdo", { id: "D", name: "Diretor", role: UserRole.DIRETOR } as any);
    expect(r).toEqual({ id: "novo", nome: "agnLdo", phone: "5521999998888", responsavelId: "C7" });
    expect(qs.some((x) => x.q.startsWith("DELETE FROM leads_bloqueados"))).toBe(true);
    expect(qs.find((x) => x.q.startsWith(`UPDATE conversations SET "leadId"`))!.p).toEqual(["novo", "C7", "cv1"]);
    await expect(s.recuperarExcluido("ab", { id: "D", role: UserRole.DIRETOR } as any)).rejects.toBeInstanceOf(BadRequestException);
  });

  it("apagar planilha: gerente não apaga planilha de outro", async () => {
    const s = servico(async (q) => (q.includes("FROM lead_imports") ? [{ id: "imp", userId: "outro" }] : []), ["g1"]);
    await expect(s.apagarImportacao("imp", { id: "g1", name: "G", role: UserRole.GERENTE } as any)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
