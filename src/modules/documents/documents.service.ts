import { Injectable, NotFoundException, ForbiddenException, ConflictException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, Repository } from "typeorm";
import { createHash, randomInt } from "crypto";
import { DocumentRequest } from "./document-request.entity";
import { Document } from "./document.entity";
import { StorageService } from "../storage/storage.service";
import { UsersService } from "../users/users.service";
import { User } from "../users/user.entity";
import { Lead } from "../leads/lead.entity";
import { Conversation } from "../conversations/conversation.entity";
import { Message } from "../conversations/message.entity";

export interface ChecklistItem {
  key: string;
  label: string;
  pendente?: boolean;
}

/** Monta o checklist conforme fase (simplificada/completa), perfil (clt/autônomo) e estado civil. */
function buildChecklist(req: DocumentRequest): ChecklistItem[] {
  const completa = req.fase === "completa";
  const items: ChecklistItem[] = [
    { key: "rg_cnh", label: "RG ou CNH" },
    { key: "comprovante_residencia", label: "Comprovante de residência" },
  ];
  if (req.perfil === "autonomo") {
    items.push({ key: "extrato", label: completa ? "12 extratos bancários" : "6 extratos bancários" });
  } else {
    items.push({ key: "contracheque", label: completa ? "3 últimos contracheques" : "1 contracheque" });
  }
  if (completa && req.declaraIR) {
    items.push({ key: "ir", label: "Declaração completa de Imposto de Renda" });
  }
  if (req.estadoCivil === "casado") {
    items.push({ key: "certidao_casamento", label: "Certidão de casamento" });
  } else {
    items.push({ key: "certidao_nascimento", label: "Certidão de nascimento" });
  }
  // Pendências pedidas depois (a empresa apontou o que faltou) — viram espaços extras.
  (req.extraDocs || []).forEach((label, i) => {
    items.push({ key: `pend_${i}`, label, pendente: true });
  });
  return items;
}

function shortToken(len = 8) {
  // Alfabeto sem caracteres ambíguos (0/O/1/l/i).
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  let t = "";
  for (let i = 0; i < len; i++) t += alphabet[randomInt(alphabet.length)];
  return t;
}

function slug(s: string) {
  return (
    (s || "")
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-zA-Z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "documento"
  );
}

/** Nome de pasta amigável no R2: NomeDoCliente_Telefone (fácil de achar). */
function folderName(req: DocumentRequest): string {
  const name = slug(req.clientName);
  const phone = (req.clientPhone || "").replace(/\D/g, "");
  return [name, phone].filter(Boolean).join("_") || req.token || req.id;
}

/** Rótulo legível do tipo de documento, usado no nome do arquivo (fácil de identificar). */
const TIPO_LABELS: Record<string, string> = {
  rg_cnh: "RG-ou-CNH",
  comprovante_residencia: "Comprovante-de-residencia",
  contracheque: "Contracheque",
  extrato: "Extrato-bancario",
  ir: "Imposto-de-renda",
  certidao_nascimento: "Certidao-de-nascimento",
  certidao_casamento: "Certidao-de-casamento",
  outro: "Outro-documento",
};

function tipoLabel(tipo: string): string {
  return TIPO_LABELS[tipo] || slug(tipo);
}

/** Pasta = cliente: lead do link (ou da conversa do link); sem lead, o telefone; sem nada, o próprio link. */
const FROM_PASTAS = `FROM document_requests r
         LEFT JOIN conversations cv ON cv.id::text = r."conversationId"::text
         LEFT JOIN leads l ON l.id::text = COALESCE(r."leadId"::text, cv."leadId"::text)`;
const CHAVE_PASTA = `COALESCE(l.id::text, 't:' || NULLIF(regexp_replace(COALESCE(r."clientPhone", ''), '\\D', '', 'g'), ''), 'r:' || r.id::text)`;

// Cliente com corretor → corretor + chefe dele; cliente com gestor direto → só "Gerente: ele".
const CORRETOR_SQL = `CASE WHEN u.role::text = 'corretor' THEN u.name END`;
const GERENTE_SQL = `CASE WHEN u.role::text = 'corretor' THEN g.name ELSE u.name END`;

@Injectable()
export class DocumentsService {
  constructor(
    @InjectRepository(DocumentRequest)
    private readonly reqRepo: Repository<DocumentRequest>,
    @InjectRepository(Document)
    private readonly docRepo: Repository<Document>,
    @InjectRepository(Lead)
    private readonly leadsRepo: Repository<Lead>,
    @InjectRepository(Conversation)
    private readonly convRepo: Repository<Conversation>,
    private readonly users: UsersService,
    private readonly storage: StorageService
  ) {}

  /**
   * Garante que o usuário tem acesso aos documentos desta solicitação (escopo por equipe):
   * Diretor vê tudo; os demais só se o CRIADOR do link, o dono do LEAD ou o atendente da
   * CONVERSA estiver dentro do seu escopo (ele + subordinados). Protege PII de clientes.
   */
  private async assertRequestAccess(req: DocumentRequest, user: User) {
    const scope = await this.users.getScopeIds(user);
    if (scope === null) return; // Diretor
    const owners: (string | null | undefined)[] = [req.createdById];
    if (req.leadId) {
      const lead = await this.leadsRepo.findOne({ where: { id: req.leadId }, select: ["id", "responsavelId"] });
      owners.push(lead?.responsavelId);
    }
    if (req.conversationId) {
      const conv = await this.convRepo.findOne({ where: { id: req.conversationId }, select: ["id", "assignedToId"] });
      owners.push(conv?.assignedToId);
    }
    if (owners.some((o) => o && scope.includes(o))) return;
    throw new ForbiddenException("Você não tem acesso a estes documentos.");
  }

  async createRequest(data: Partial<DocumentRequest>, userId?: string) {
    // Token curto e amigável (sem caracteres ambíguos), único.
    let token = shortToken();
    for (let i = 0; i < 5; i++) {
      const exists = await this.reqRepo.findOne({ where: { token } });
      if (!exists) break;
      token = shortToken();
    }
    const req = this.reqRepo.create({ ...data, token, createdById: userId });
    return this.reqRepo.save(req);
  }

  /** Visão pública (cliente) do link: checklist + o que já chegou. */
  async getByToken(token: string) {
    const req = await this.reqRepo.findOne({ where: { token }, relations: ["documents"] });
    if (!req) throw new NotFoundException("Link inválido ou expirado.");
    const checklist = buildChecklist(req).map((it) => {
      const files = (req.documents || []).filter((d) => d.tipo === it.key);
      return { ...it, recebido: files.length > 0, count: files.length };
    });
    return {
      clientName: req.clientName,
      fase: req.fase,
      checklist,
      concluido: checklist.every((c) => c.recebido),
    };
  }

  async upload(token: string, tipo: string, file: Express.Multer.File) {
    if (!file) throw new NotFoundException("Arquivo não enviado.");
    const req = await this.reqRepo.findOne({ where: { token } });
    if (!req) throw new NotFoundException("Link inválido.");
    return this.salvarArquivo(req, tipo, file.buffer, file.mimetype, file.originalname);
  }

  /** Grava o arquivo na pasta do cliente no R2 (docs/Nome_Telefone/) e no banco. */
  private async salvarArquivo(req: DocumentRequest, tipo: string, buffer: Buffer, mime: string, nomeOriginal: string) {
    // A extensão vem de fora → só letras/números (vai pra chave do R2 e pro nome no download).
    const ext = (nomeOriginal.split(".").pop() || "").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "bin";
    // Mesmo arquivo já está na pasta do cliente (qualquer pedido do mesmo lead)? Não repete.
    const hash = createHash("sha256").update(buffer).digest("hex");
    const repetido = await this.docRepo.query(
      `SELECT d.tipo FROM documents d JOIN document_requests r ON r.id::text = d."requestId"::text
        WHERE d.hash = $1 AND (r.id = $2 OR ($3::text IS NOT NULL AND r."leadId"::text = $3::text)) LIMIT 1`,
      [hash, req.id, req.leadId ?? null]
    );
    if (repetido.length) {
      throw new ConflictException(`Esse arquivo já está na pasta (${tipoLabel(repetido[0].tipo).replace(/-/g, " ")}).`);
    }
    const date = new Date().toISOString().slice(0, 10);
    const filename = `${slug(req.clientName)}_${(req.clientPhone || "").replace(/\D/g, "")}_${date}_${tipoLabel(tipo)}.${ext}`;

    let fileKey: string;
    if (this.storage.isEnabled) {
      const key = `docs/${folderName(req)}/${Date.now()}-${filename}`;
      const stored = await this.storage.upload(key, buffer, mime);
      fileKey = stored || `data:${mime};base64,${buffer.toString("base64")}`;
    } else {
      fileKey = `data:${mime};base64,${buffer.toString("base64")}`;
    }

    const doc = this.docRepo.create({ requestId: req.id, tipo, filename, fileKey, contentType: mime, hash });
    await this.docRepo.save(doc);
    return { ok: true, id: doc.id, filename };
  }

  // ---------------- Aba Documentos (08/12) ----------------

  /** Lead dentro do escopo de quem pede (Diretor: qualquer um). */
  private async leadNoEscopo(leadId: string, user: User) {
    const lead = await this.leadsRepo.findOne({ where: { id: leadId } });
    if (!lead) throw new NotFoundException("Cliente não encontrado.");
    const scope = await this.users.getScopeIds(user);
    if (scope !== null && !(lead.responsavelId && scope.includes(lead.responsavelId))) {
      throw new ForbiddenException("Esse cliente não é da sua equipe.");
    }
    return lead;
  }

  /** Pasta do cliente = a solicitação mais recente do lead; cria uma se ainda não tem. */
  private async pastaDoLead(lead: Lead, user: User) {
    const existente = await this.reqRepo.findOne({ where: { leadId: lead.id }, order: { createdAt: "DESC" } });
    if (existente) return existente;
    return this.createRequest(
      { leadId: lead.id, clientName: lead.name || "Cliente", clientPhone: lead.whatsapp || lead.phone || undefined },
      user.id,
    );
  }

  /**
   * Pastas de clientes (uma por lead; link sem lead vira pasta própria), com nº de arquivos e
   * último envio. Escopo por equipe. Filtros: busca (nome/telefone), corretor, mês (AAAA-MM).
   */
  async listarPastas(user: User, f: { busca?: string; corretor?: string; mes?: string; ordem?: string }) {
    const scope = await this.users.getScopeIds(user);
    const params: any[] = [];
    const where: string[] = [];
    if (scope !== null) {
      params.push(scope);
      where.push(`(l."responsavelId"::text = ANY($${params.length}) OR r."createdById"::text = ANY($${params.length}))`);
    }
    const busca = (f.busca || "").trim();
    if (busca) {
      params.push(`%${busca}%`);
      const pNome = params.length;
      const dig = busca.replace(/\D/g, "");
      let cond = `COALESCE(l.name, r."clientName") ILIKE $${pNome}`;
      if (dig.length >= 4) {
        params.push(`%${dig}%`);
        cond += ` OR COALESCE(l.whatsapp, l.phone, r."clientPhone", '') LIKE $${params.length}`;
      }
      where.push(`(${cond})`);
    }
    if (f.corretor) {
      params.push(f.corretor);
      where.push(`l."responsavelId"::text = $${params.length}`);
    }
    let having = "";
    if (f.mes && /^\d{4}-\d{2}$/.test(f.mes)) {
      params.push(`${f.mes}-01`);
      having = `HAVING bool_or(d."uploadedAt" >= $${params.length}::date AND d."uploadedAt" < ($${params.length}::date + INTERVAL '1 month'))`;
    }
    const ordem = f.ordem === "nome" ? `nome ASC` : `COALESCE(MAX(d."uploadedAt"), MAX(r."createdAt")) DESC`;
    // Link antigo sem leadId: acha o cliente pela conversa; sem nada, junta pelo telefone.
    const rows: any[] = await this.reqRepo.query(
      `SELECT ${CHAVE_PASTA} AS chave,
              MAX(COALESCE(l.name, r."clientName")) AS nome,
              MAX(COALESCE(l.whatsapp, l.phone, r."clientPhone")) AS telefone,
              MAX(${CORRETOR_SQL}) AS corretor,
              MAX(${GERENTE_SQL}) AS gerente,
              COUNT(d.id)::int AS arquivos,
              MAX(d."uploadedAt") AS "ultimoEnvio",
              MIN(r."createdAt") AS "criadaEm"
         ${FROM_PASTAS}
         LEFT JOIN users u ON u.id::text = l."responsavelId"::text
         LEFT JOIN users g ON g.id::text = u."managerId"::text
         LEFT JOIN documents d ON d."requestId" = r.id
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        GROUP BY 1
        ${having}
        ORDER BY ${ordem}
        LIMIT 500`,
      params,
    );
    return rows;
  }

  /** Arquivos de uma pasta (chave = leadId, "t:<telefone>" ou "r:<id>" pra link sem cliente). */
  async abrirPasta(chave: string, user: User) {
    const ids: { id: string; leadId: string | null }[] = await this.reqRepo.query(
      `SELECT r.id, l.id::text AS "leadId" ${FROM_PASTAS} WHERE ${CHAVE_PASTA} = $1`,
      [chave],
    );
    const reqs = ids.length
      ? await this.reqRepo.find({ where: { id: In(ids.map((i) => i.id)) }, relations: ["documents"], order: { createdAt: "DESC" } })
      : [];
    const leadId = ids.find((i) => i.leadId)?.leadId ?? null;
    if (!reqs.length) {
      // Cliente ainda sem nenhum documento: pasta vazia (se for da equipe).
      const lead = await this.leadNoEscopo(chave, user);
      const equipe = await this.corretorEGerente(lead.id);
      return {
        nome: lead.name,
        telefone: lead.whatsapp || lead.phone || "",
        leadId: lead.id,
        corretor: equipe?.corretor ?? null,
        gerente: equipe?.gerente ?? null,
        arquivos: [],
      };
    }
    await this.assertRequestAccess(reqs[0], user);
    const arquivos = reqs
      .flatMap((r) =>
        (r.documents || []).map((d) => ({
          id: d.id,
          tipo: (TIPO_LABELS[d.tipo] || d.tipo).replace(/-/g, " "),
          filename: d.filename,
          contentType: d.contentType,
          uploadedAt: d.uploadedAt,
        })),
      )
      .sort((a, b) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime());
    const equipe = leadId ? await this.corretorEGerente(leadId) : null;
    return {
      nome: equipe?.nome || reqs[0].clientName,
      telefone: reqs[0].clientPhone || "",
      leadId,
      corretor: equipe?.corretor ?? null,
      gerente: equipe?.gerente ?? null,
      arquivos,
    };
  }

  /** Nome do cliente no K1 + corretor responsável + gerente dele. */
  private async corretorEGerente(leadId: string): Promise<{ nome: string; corretor: string | null; gerente: string | null } | null> {
    const [r] = await this.reqRepo.query(
      `SELECT l.name AS nome, ${CORRETOR_SQL} AS corretor, ${GERENTE_SQL} AS gerente FROM leads l
         LEFT JOIN users u ON u.id::text = l."responsavelId"::text
         LEFT JOIN users g ON g.id::text = u."managerId"::text
        WHERE l.id::text = $1`,
      [leadId],
    );
    return r ?? null;
  }

  /** Corretor sobe um documento recebido por fora (e-mail, papel) pra pasta do cliente. */
  async enviarParaLead(leadId: string, tipo: string, file: Express.Multer.File, user: User) {
    if (!file) throw new NotFoundException("Arquivo não enviado.");
    const lead = await this.leadNoEscopo(leadId, user);
    const req = await this.pastaDoLead(lead, user);
    return this.salvarArquivo(req, tipo || "outro", file.buffer, file.mimetype, file.originalname);
  }

  /** Arquivo/foto que o cliente mandou no WhatsApp → pasta de documentos dele. */
  async salvarDaMensagem(messageId: string, tipo: string, user: User) {
    const msg = await this.docRepo.manager.getRepository(Message).findOne({ where: { id: messageId } });
    if (!msg?.mediaKey) throw new NotFoundException("Essa mensagem não tem arquivo.");
    const conv = await this.convRepo.findOne({ where: { id: msg.conversationId } });
    if (!conv?.leadId) throw new NotFoundException("Essa conversa não tem cliente (lead) ligado.");
    const lead = await this.leadsRepo.findOne({ where: { id: conv.leadId } });
    if (!lead) throw new NotFoundException("Cliente não encontrado.");
    const scope = await this.users.getScopeIds(user);
    if (scope !== null && ![conv.assignedToId, lead.responsavelId].some((o) => o && scope.includes(o))) {
      throw new ForbiddenException("Você não tem acesso a esta conversa.");
    }
    let buffer: Buffer;
    let mime = msg.mediaMime || "application/octet-stream";
    if (msg.mediaKey.startsWith("data:")) {
      const m = msg.mediaKey.match(/^data:(.+?);base64,(.*)$/s);
      buffer = Buffer.from(m ? m[2] : "", "base64");
      if (m && !msg.mediaMime) mime = m[1];
    } else {
      const obj = await this.storage.getObject(msg.mediaKey);
      if (!obj) throw new NotFoundException("Arquivo indisponível.");
      buffer = obj.buffer;
      mime = msg.mediaMime || obj.contentType;
    }
    const ext = (mime.split("/")[1] || "bin").split(";")[0];
    const req = await this.pastaDoLead(lead, user);
    return this.salvarArquivo(req, tipo || "outro", buffer, mime, `arquivo.${ext}`);
  }

  /** Só o Diretor: apaga a pasta inteira do cliente (links + arquivos, banco + R2). */
  async excluirPasta(chave: string) {
    const ids: { id: string }[] = await this.reqRepo.query(`SELECT r.id ${FROM_PASTAS} WHERE ${CHAVE_PASTA} = $1`, [chave]);
    if (!ids.length) throw new NotFoundException("Pasta não encontrada.");
    for (const { id } of ids) await this.deleteRequest(id);
    return { ok: true, links: ids.length };
  }

  /** Só o Diretor exclui um documento (banco + R2). */
  async excluirArquivo(docId: string) {
    const doc = await this.docRepo.findOne({ where: { id: docId } });
    if (!doc) throw new NotFoundException("Documento não encontrado.");
    if (doc.fileKey && !doc.fileKey.startsWith("data:")) {
      try {
        await this.storage.remove(doc.fileKey);
      } catch {
        /* best-effort: segue apagando do banco */
      }
    }
    await this.docRepo.delete({ id: docId });
    return { ok: true };
  }

  /** Lista os arquivos de uma solicitação (para o gestor baixar). */
  async listFiles(requestId: string, user: User) {
    const req = await this.reqRepo.findOne({ where: { id: requestId }, relations: ["documents"] });
    if (!req) throw new NotFoundException("Solicitação não encontrada.");
    await this.assertRequestAccess(req, user);
    return {
      request: {
        id: req.id,
        clientName: req.clientName,
        clientPhone: req.clientPhone,
        fase: req.fase,
        token: req.token,
      },
      documents: (req.documents || []).map((d) => ({
        id: d.id,
        tipo: d.tipo,
        filename: d.filename,
        uploadedAt: d.uploadedAt,
      })),
    };
  }

  async getFile(docId: string, user: User) {
    const doc = await this.docRepo.findOne({ where: { id: docId } });
    if (!doc) throw new NotFoundException("Documento não encontrado.");
    const req = await this.reqRepo.findOne({ where: { id: doc.requestId } });
    if (!req) throw new NotFoundException("Solicitação não encontrada.");
    await this.assertRequestAccess(req, user);
    if (doc.fileKey.startsWith("data:")) {
      const m = doc.fileKey.match(/^data:(.+?);base64,(.*)$/s);
      return {
        buffer: Buffer.from(m ? m[2] : "", "base64"),
        contentType: doc.contentType || (m ? m[1] : "application/octet-stream"),
        filename: doc.filename,
      };
    }
    const obj = await this.storage.getObject(doc.fileKey);
    if (!obj) throw new NotFoundException("Arquivo indisponível.");
    return { buffer: obj.buffer, contentType: obj.contentType, filename: doc.filename };
  }

  /**
   * Lista os arquivos de uma solicitação SEM checar escopo — para quando o chamador
   * já autorizou o acesso por outra via (ex.: a empresa parceira via pasta atribuída).
   */
  async listFilesByRequestId(requestId: string) {
    const req = await this.reqRepo.findOne({ where: { id: requestId }, relations: ["documents"] });
    if (!req) throw new NotFoundException("Solicitação não encontrada.");
    const recebidosTipos = new Set((req.documents || []).map((d) => d.tipo));
    return {
      request: { id: req.id, clientName: req.clientName, clientPhone: req.clientPhone, fase: req.fase, token: req.token },
      documents: (req.documents || []).map((d) => ({
        id: d.id,
        tipo: d.tipo,
        filename: d.filename,
        uploadedAt: d.uploadedAt,
      })),
      // Pendências pedidas depois (extraDocs) + se já foram recebidas (tipo pend_N).
      pendencias: (req.extraDocs || []).map((label, i) => ({
        label,
        recebido: recebidosTipos.has(`pend_${i}`),
      })),
    };
  }

  /**
   * Carrega um arquivo por id SEM checar escopo. Devolve também o requestId para o
   * chamador confirmar a posse (ex.: o doc pertence mesmo à pasta da empresa).
   */
  async getFileRaw(docId: string) {
    const doc = await this.docRepo.findOne({ where: { id: docId } });
    if (!doc) throw new NotFoundException("Documento não encontrado.");
    if (doc.fileKey.startsWith("data:")) {
      const m = doc.fileKey.match(/^data:(.+?);base64,(.*)$/s);
      return {
        buffer: Buffer.from(m ? m[2] : "", "base64"),
        contentType: doc.contentType || (m ? m[1] : "application/octet-stream"),
        filename: doc.filename,
        requestId: doc.requestId,
      };
    }
    const obj = await this.storage.getObject(doc.fileKey);
    if (!obj) throw new NotFoundException("Arquivo indisponível.");
    return { buffer: obj.buffer, contentType: obj.contentType, filename: doc.filename, requestId: doc.requestId };
  }

  /** Apaga a solicitação e seus documentos (DB + best-effort no R2). */
  async deleteRequest(requestId: string) {
    const docs = await this.docRepo.find({ where: { requestId } });
    for (const d of docs) {
      if (d.fileKey && !d.fileKey.startsWith("data:")) {
        try {
          await this.storage.remove(d.fileKey);
        } catch {
          /* best-effort: se o R2 falhar, segue apagando do banco */
        }
      }
    }
    await this.docRepo.delete({ requestId });
    await this.reqRepo.delete({ id: requestId });
  }

  /** Atualiza fase/perfil da solicitação (reflete no checklist do mesmo link). */
  async updateRequestProfile(requestId: string, data: { fase?: string; perfil?: string }) {
    const req = await this.reqRepo.findOne({ where: { id: requestId } });
    if (!req) return;
    if (data.fase) req.fase = data.fase;
    if (data.perfil) req.perfil = data.perfil;
    await this.reqRepo.save(req);
  }

  /** Adiciona um documento pendente (espaço extra) ao link. */
  async addExtraDoc(requestId: string, label: string) {
    const req = await this.reqRepo.findOne({ where: { id: requestId } });
    if (!req) throw new NotFoundException("Solicitação não encontrada.");
    const clean = (label || "").trim();
    if (!clean) return req;
    req.extraDocs = [...(req.extraDocs || []), clean];
    return this.reqRepo.save(req);
  }

  /**
   * Organiza os documentos no R2 em pastas amigáveis (NomeCliente_Telefone):
   * - os que ainda estão como data URI no banco → sobem pro R2;
   * - os que já estão no R2 mas em pasta antiga (ID) → são copiados pra pasta
   *   amigável e a cópia antiga é apagada.
   * Idempotente: quem já está na pasta certa é ignorado; nada é perdido.
   */
  async organizeR2() {
    if (!this.storage.isEnabled) {
      return { ok: false, reason: "R2 não está configurado.", migrated: 0, moved: 0, failed: 0 };
    }
    const docs = await this.docRepo.find();
    const reqs = await this.reqRepo.find();
    const reqMap = new Map(reqs.map((r) => [r.id, r]));
    let migrated = 0;
    let moved = 0;
    let failed = 0;

    for (const doc of docs) {
      const req = reqMap.get(doc.requestId);
      if (!req || !doc.fileKey) continue;
      const desiredPrefix = `docs/${folderName(req)}/`;

      // 1) Ainda no banco (data URI) → sobe pro R2 na pasta amigável.
      if (doc.fileKey.startsWith("data:")) {
        const m = doc.fileKey.match(/^data:(.+?);base64,(.*)$/s);
        if (!m) {
          failed++;
          continue;
        }
        const buffer = Buffer.from(m[2], "base64");
        const key = `${desiredPrefix}${Date.now()}-${doc.filename}`;
        const stored = await this.storage.upload(key, buffer, doc.contentType || m[1]);
        if (stored) {
          doc.fileKey = stored;
          await this.docRepo.save(doc);
          migrated++;
        } else {
          failed++;
        }
        continue;
      }

      // 2) Já no R2 mas em pasta antiga → copia pra amigável e apaga a antiga.
      if (!doc.fileKey.startsWith(desiredPrefix)) {
        const obj = await this.storage.getObject(doc.fileKey);
        if (!obj) {
          failed++;
          continue;
        }
        const newKey = `${desiredPrefix}${Date.now()}-${doc.filename}`;
        const stored = await this.storage.upload(newKey, obj.buffer, obj.contentType);
        if (!stored) {
          failed++;
          continue;
        }
        const oldKey = doc.fileKey;
        doc.fileKey = stored;
        await this.docRepo.save(doc);
        await this.storage.remove(oldKey);
        moved++;
      }
    }
    return { ok: true, migrated, moved, failed };
  }

  /** Resumo das solicitações de uma conversa (progresso recebidos/total). */
  async findByConversation(conversationId: string, user: User) {
    // Escopo por equipe: só vê os documentos de conversas que ele pode atender.
    const scope = await this.users.getScopeIds(user);
    if (scope !== null) {
      const conv = await this.convRepo.findOne({ where: { id: conversationId }, select: ["id", "assignedToId"] });
      if (!conv || !(conv.assignedToId && scope.includes(conv.assignedToId))) {
        throw new ForbiddenException("Você não tem acesso a esta conversa.");
      }
    }
    const reqs = await this.reqRepo.find({
      where: { conversationId },
      relations: ["documents"],
      order: { createdAt: "DESC" },
    });
    return reqs.map((req) => {
      const checklist = buildChecklist(req);
      const recebidos = checklist.filter((it) => (req.documents || []).some((d) => d.tipo === it.key)).length;
      return {
        id: req.id,
        token: req.token,
        fase: req.fase,
        total: checklist.length,
        recebidos,
        concluido: recebidos === checklist.length,
        createdAt: req.createdAt,
      };
    });
  }
}
