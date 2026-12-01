import { Injectable, NotFoundException, ConflictException, BadRequestException, ForbiddenException } from "@nestjs/common";
import { InjectRepository } from "@nestjs/typeorm";
import { In, IsNull, Repository } from "typeorm";
import * as bcrypt from "bcryptjs";
import { User, UserRole } from "./user.entity";
import { CreateUserDto } from "./dto/create-user.dto";
import { UpdateUserDto } from "./dto/update-user.dto";
import { StorageService } from "../storage/storage.service";
import { descendantIds } from "../../common/hierarchy";

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private readonly usersRepo: Repository<User>,
    private readonly storage: StorageService
  ) {}

  // Campos sensíveis que NUNCA podem sair para o front.
  private static readonly SENSITIVE = ["passwordHash", "aiApiKey", "recoveryCodeHash"];

  /** Remove campos sensíveis do usuário e das relações aninhadas (manager/subordinates). */
  private clean(u: any): any {
    if (!u || typeof u !== "object") return u;
    const copy: any = { ...u };
    for (const f of UsersService.SENSITIVE) delete copy[f];
    if (copy.manager) copy.manager = this.clean(copy.manager);
    if (Array.isArray(copy.subordinates)) copy.subordinates = copy.subordinates.map((s) => this.clean(s));
    return copy;
  }

  private cleanMany(list: any[]): any[] {
    return list.map((u) => this.clean(u));
  }

  /** Config de IA do próprio usuário (sem expor a chave). */
  async getMyAi(userId: string) {
    // aiApiKey é select:false — addSelect só para calcular o booleano (a chave não sai daqui).
    const u = await this.usersRepo
      .createQueryBuilder("u")
      .addSelect("u.aiApiKey")
      .where("u.id = :id", { id: userId })
      .getOneOrFail();
    return { aiProvider: u.aiProvider ?? null, aiModel: u.aiModel ?? null, hasAiKey: !!u.aiApiKey };
  }

  /** Salva a IA do próprio usuário. Chave vazia mantém a atual; "__clear__" remove. */
  async updateMyAi(userId: string, dto: { aiProvider?: string; aiModel?: string; aiApiKey?: string }) {
    const u = await this.usersRepo.findOneOrFail({ where: { id: userId } });
    if (dto.aiProvider !== undefined) u.aiProvider = dto.aiProvider || null;
    if (dto.aiModel !== undefined) u.aiModel = dto.aiModel || null;
    if (dto.aiApiKey === "__clear__") u.aiApiKey = null;
    else if (dto.aiApiKey?.trim()) u.aiApiKey = dto.aiApiKey.trim();
    await this.usersRepo.save(u);
    return this.getMyAi(userId);
  }

  /** Define a foto de perfil a partir de um arquivo enviado (MinIO; fallback data URI). */
  async setAvatar(userId: string, file: Express.Multer.File) {
    if (!file) throw new BadRequestException("Nenhum arquivo enviado.");
    if (!file.mimetype?.startsWith("image/")) throw new BadRequestException("Envie um arquivo de imagem.");

    const user = await this.usersRepo.findOneOrFail({ where: { id: userId } });

    if (this.storage.isEnabled) {
      const ext = (file.originalname?.split(".").pop() || "jpg").toLowerCase();
      const key = `avatars/${userId}-${Date.now()}.${ext}`;
      const stored = await this.storage.upload(key, file.buffer, file.mimetype);
      user.avatar = stored || `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;
    } else {
      // Sem MinIO configurado: guarda a imagem embutida (data URI) para não bloquear o uso.
      user.avatar = `data:${file.mimetype};base64,${file.buffer.toString("base64")}`;
    }
    const saved = await this.usersRepo.save(user);
    return this.clean(saved);
  }

  /** Retorna os bytes da foto de perfil (de data URI ou do MinIO), ou null. */
  async getAvatar(userId: string): Promise<{ buffer: Buffer; contentType: string } | null> {
    const user = await this.usersRepo.findOne({ where: { id: userId } });
    if (!user?.avatar) return null;

    if (user.avatar.startsWith("data:")) {
      const match = user.avatar.match(/^data:([^;]+);base64,(.*)$/);
      if (!match) return null;
      return { contentType: match[1], buffer: Buffer.from(match[2], "base64") };
    }
    return this.storage.getObject(user.avatar);
  }

  /**
   * Ids do usuário + todos os descendentes na árvore de gestão.
   * Carrega a lista mínima (id/managerId) e calcula em memória.
   */
  async getDescendantIds(userId: string): Promise<string[]> {
    const all = await this.usersRepo.find({ select: ["id", "managerId"] });
    return descendantIds(all, userId);
  }

  /**
   * Define o escopo de visibilidade de dados (responsavelId/userId) do usuário:
   * - Diretor: null (sem restrição — vê a empresa toda)
   * - Corretor: apenas ele mesmo
   * - Demais gestores: ele + toda a sua equipe (descendentes)
   */
  async getScopeIds(user: User): Promise<string[] | null> {
    if (user.role === UserRole.DIRETOR) return null;
    if (user.role === UserRole.CORRETOR) return [user.id];
    return this.getDescendantIds(user.id);
  }

  async findAll(requestingUser: User) {
    // Empresa parceira (users.empresaId) NÃO é membro da equipe — fica de fora das
    // listas de usuários / dropdowns de responsável/atendente (ela vive em "Empresas").
    if (requestingUser.role === UserRole.DIRETOR) {
      return this.cleanMany(
        await this.usersRepo.find({
          where: { empresaId: IsNull() },
          relations: ["manager"],
          order: { role: "ASC", name: "ASC" },
        })
      );
    }
    // INCLUI o próprio usuário: ele precisa aparecer na lista para poder ficar com
    // o lead (ou receber de volta). Sem isso, um gestor sem equipe cadastrada abaixo
    // dele via lista vazia e não conseguia transferir lead para ninguém.
    // (Ações de gerenciar/aprovar/excluir a si mesmo seguem bloqueadas em assertCanManage.)
    const ids = await this.getDescendantIds(requestingUser.id);
    return this.cleanMany(
      await this.usersRepo.find({
        where: { id: In(ids), empresaId: IsNull() },
        relations: ["manager"],
        order: { role: "ASC", name: "ASC" },
      })
    );
  }

  async findOne(id: string, requester?: User) {
    // Cada cargo só vê o próprio time; o Diretor vê tudo (auditoria 19/10).
    if (requester && requester.role !== UserRole.DIRETOR && !(await this.getDescendantIds(requester.id)).includes(id)) {
      throw new NotFoundException("Usuário não encontrado.");
    }
    const user = await this.usersRepo.findOne({ where: { id }, relations: ["manager", "subordinates"] });
    if (!user) throw new NotFoundException("Usuário não encontrado.");
    return this.clean(user);
  }

  /**
   * Plano da instalação (venda do K1): LIMITE_USUARIOS é definido por NÓS no
   * servidor de cada cliente (Railway) — o cliente não muda. Vazio/0 = sem limite (Kayser).
   * Conta usuários ativos e aprovados da equipe (empresa parceira não entra).
   */
  async checarLimitePlano() {
    const limite = Number(process.env.LIMITE_USUARIOS) || 0;
    if (!limite) return;
    const ativos = await this.usersRepo.count({ where: { active: true, approved: true, empresaId: IsNull() } as any });
    if (ativos >= limite) {
      throw new ForbiddenException(
        `Seu plano permite até ${limite} usuário(s) ativo(s). Para aumentar o plano, fale com a K1: contato@kayserone.com.br`
      );
    }
  }

  async create(dto: CreateUserDto, creator: User) {
    const exists = await this.usersRepo.findOne({ where: { email: dto.email } });
    if (exists) throw new ConflictException("E-mail já cadastrado.");
    if (creator.role !== UserRole.DIRETOR) {
      // Só o Diretor cria Diretor; o gestor só cadastra gente no próprio time (auditoria 19/10).
      if (dto.role === UserRole.DIRETOR) throw new ForbiddenException("Só o Diretor cria outro Diretor.");
      if (!dto.managerId) dto.managerId = creator.id;
      else if (!(await this.getDescendantIds(creator.id)).includes(dto.managerId)) {
        throw new ForbiddenException("O chefe precisa ser do seu time.");
      }
    }
    await this.checarLimitePlano();

    const passwordHash = await bcrypt.hash("123456789", 12);
    const user = this.usersRepo.create({ ...dto, passwordHash, firstLogin: true });
    const saved = await this.usersRepo.save(user);
    return this.clean(saved);
  }

  /** Atualização do próprio perfil — apenas campos pessoais (não troca papel/e-mail/foto). */
  async updateSelf(
    userId: string,
    dto: { name?: string; phone?: string; whatsapp?: string }
  ) {
    const user = await this.usersRepo.findOneOrFail({ where: { id: userId } });
    if (dto.name !== undefined) user.name = dto.name;
    if (dto.phone !== undefined) user.phone = dto.phone;
    if (dto.whatsapp !== undefined) user.whatsapp = dto.whatsapp;
    const saved = await this.usersRepo.save(user);
    return this.clean(saved);
  }

  async update(id: string, dto: UpdateUserDto, requester: User) {
    const user = await this.usersRepo.findOneOrFail({ where: { id } });
    if (dto.role === UserRole.DIRETOR) throw new ForbiddenException("Ninguém vira Diretor por aqui.");
    if (requester.role !== UserRole.DIRETOR) {
      // Gestor só edita alguém da própria equipe, não muda cargo nem tira a pessoa do time.
      await this.assertCanManage(user, requester);
      if (dto.role !== undefined && dto.role !== user.role) throw new ForbiddenException("Só o Diretor muda o cargo.");
      if (dto.managerId !== undefined && !(await this.getDescendantIds(requester.id)).includes(dto.managerId as string)) {
        throw new ForbiddenException("O chefe precisa ser da sua equipe.");
      }
    }
    Object.assign(user, dto);
    const saved = await this.usersRepo.save(user);
    return this.clean(saved);
  }

  /**
   * Move os leads/conversas/pastas de quem saiu para o CHEFE dele (gerente de origem);
   * sem chefe ativo, vão pro DIRETOR (o mais antigo). Rodrigo 05/11: corretor excluído
   * pelo gerente devolve os leads pro gerente, não pro Diretor.
   */
  private async moverLeadsDoUsuario(user: User): Promise<User | null> {
    const userId = user.id;
    const chefe = user.managerId ? await this.usersRepo.findOne({ where: { id: user.managerId } }) : null;
    const diretor =
      chefe && chefe.active !== false && chefe.id !== userId
        ? chefe
        : await this.usersRepo.findOne({ where: { role: UserRole.DIRETOR }, order: { createdAt: "ASC" } });
    if (!diretor || diretor.id === userId) return null;
    const moves: [string, string][] = [
      ["leads", "responsavelId"],
      ["conversations", "assignedToId"],
      ["analysis_folders", "responsavelId"],
    ];
    for (const [table, col] of moves) {
      try {
        await this.usersRepo.query(
          `UPDATE ${table} SET "${col}" = $1 WHERE "${col}" = $2`,
          [diretor.id, userId]
        );
      } catch {
        /* best-effort: tabela/coluna pode não existir */
      }
    }
    return diretor;
  }

  /**
   * Limpeza única: puxa pro DIRETOR os leads/conversas ANTIGOS que ficaram órfãos
   * (responsável nulo ou apontando pra usuário que não existe mais). Só Diretor.
   */
  async adotarOrfaos(requester: User): Promise<{ leads: number; conversas: number }> {
    if (requester.role !== UserRole.DIRETOR) {
      throw new ForbiddenException("Apenas o Diretor pode puxar os leads órfãos.");
    }
    const diretor = await this.usersRepo.findOne({
      where: { role: UserRole.DIRETOR },
      order: { createdAt: "ASC" },
    });
    const alvoId = diretor?.id ?? requester.id;
    // Leads sem responsável ou apontando pra usuário que não existe mais.
    const condLead = `"responsavelId" IS NULL OR "responsavelId" NOT IN (SELECT id FROM users)`;
    // Conversas DE LEAD (leadId não nulo) sem atendente OU apontando pra removido.
    const condConv = `"leadId" IS NOT NULL AND ("assignedToId" IS NULL OR "assignedToId" NOT IN (SELECT id FROM users))`;

    const rLeads = await this.usersRepo.query(`SELECT COUNT(*)::int AS n FROM leads WHERE ${condLead}`);
    const rConv = await this.usersRepo.query(`SELECT COUNT(*)::int AS n FROM conversations WHERE ${condConv}`);
    const nLeads = Number(rLeads?.[0]?.n) || 0;
    const nConv = Number(rConv?.[0]?.n) || 0;

    if (nLeads > 0) {
      await this.usersRepo.query(`UPDATE leads SET "responsavelId" = $1 WHERE ${condLead}`, [alvoId]);
    }
    if (nConv > 0) {
      await this.usersRepo
        .query(`UPDATE conversations SET "assignedToId" = $1 WHERE ${condConv}`, [alvoId])
        .catch(() => {});
    }
    return { leads: nLeads, conversas: nConv };
  }

  async deactivate(id: string, requester: User) {
    const user = await this.usersRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException("Usuário não encontrado.");
    // Cada gestor só pode desativar alguém da própria equipe (Diretor pode todos).
    await this.assertCanManage(user, requester);
    user.active = false;
    await this.usersRepo.save(user);
    // Leads do corretor desativado voltam pro chefe dele (sem chefe: Diretor).
    const destino = await this.moverLeadsDoUsuario(user);
    return { message: `Usuário desativado. Os leads dele foram para ${destino?.name?.trim() || "o Diretor"}.` };
  }

  /**
   * Gestor deixa a função e vira CORRETOR (só Diretor). O time que respondia a ele
   * passa direto pro Diretor até ser levado pra outro gerente (pedido do Rodrigo 06/10).
   */
  async tornarCorretor(id: string, requester: User) {
    if (requester.role !== UserRole.DIRETOR) throw new ForbiddenException("Só o Diretor muda o cargo.");
    const user = await this.usersRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException("Usuário não encontrado.");
    if (user.role === UserRole.CORRETOR) throw new BadRequestException("Já é corretor.");
    if (user.role === UserRole.DIRETOR) throw new BadRequestException("Não dá pra rebaixar um Diretor.");
    const time = await this.usersRepo.find({ where: { managerId: id } });
    if (time.length) await this.usersRepo.update({ managerId: id }, { managerId: requester.id });
    await this.usersRepo.update(id, { role: UserRole.CORRETOR, managerId: user.managerId || requester.id } as any);
    return {
      message: `${user.name} agora é corretor. ${time.length} pessoa(s) do time dele passaram pro Diretor.`,
      timeMovido: time.length,
    };
  }

  /** Corretor vira gestor (só Diretor): Gerente, Gerente geral ou Superintendente. Mantém o chefe. */
  async tornarGestor(id: string, cargo: string, requester: User) {
    if (requester.role !== UserRole.DIRETOR) throw new ForbiddenException("Só o Diretor muda o cargo.");
    const permitidos = [UserRole.GERENTE, UserRole.GERENTE_GERAL, UserRole.SUPERINTENDENTE] as string[];
    if (!permitidos.includes(cargo)) throw new BadRequestException("Cargo inválido (gerente, gerente_geral ou superintendente).");
    const user = await this.usersRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException("Usuário não encontrado.");
    if (user.role !== UserRole.CORRETOR) throw new BadRequestException("Só corretor pode ser promovido por aqui.");
    if (user.empresaId) throw new BadRequestException("Empresa parceira não vira gestor.");
    await this.usersRepo.update(id, { role: cargo as UserRole, managerId: user.managerId || requester.id } as any);
    return { message: `${user.name} agora é ${cargo.replace("_", " ")}. Coloque os corretores do time dele no seletor de chefe.` };
  }

  async activate(id: string, requester: User) {
    const user = await this.usersRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException("Usuário não encontrado.");
    await this.assertCanManage(user, requester);
    if (!user.active && user.approved !== false && !user.empresaId) await this.checarLimitePlano();
    user.active = true;
    await this.usersRepo.save(user);
    return { message: "Usuário ativado." };
  }

  /**
   * Exclui um usuário DE VEZ (só Diretor). Protege: não exclui a si mesmo nem outro
   * Diretor. Os leads/conversas/pastas dele vão para o DIRETOR (não ficam órfãos);
   * as demais referências (instância/gestor) são soltas pra não quebrar FK.
   */
  async hardRemove(id: string, requester: User) {
    if (requester.role !== UserRole.DIRETOR) {
      throw new ForbiddenException("Apenas o Diretor pode excluir usuários.");
    }
    const user = await this.usersRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException("Usuário não encontrado.");
    if (user.id === requester.id) throw new BadRequestException("Você não pode excluir a si mesmo.");
    if (user.role === UserRole.DIRETOR) throw new BadRequestException("Não é possível excluir um Diretor.");

    // Leads/conversas/pastas voltam pro chefe dele (sem chefe: Diretor) antes de excluir.
    await this.moverLeadsDoUsuario(user);

    const clears: [string, string][] = [
      ["conversations", "instanceOwnerId"],
      ["users", "managerId"],
    ];
    for (const [table, col] of clears) {
      try {
        await this.usersRepo.query(`UPDATE ${table} SET "${col}" = NULL WHERE "${col}" = $1`, [id]);
      } catch {
        /* best-effort: se a tabela/coluna não existir, segue */
      }
    }
    await this.usersRepo.delete({ id });
    return { message: "Usuário excluído." };
  }

  /** Redefine a senha de alguém da equipe para a padrão, forçando troca no próximo acesso. */
  async resetPassword(id: string, requester: User) {
    const user = await this.usersRepo.findOne({ where: { id } });
    if (!user) throw new NotFoundException("Usuário não encontrado.");
    await this.assertCanManage(user, requester);
    user.passwordHash = await bcrypt.hash("123456789", 12);
    user.firstLogin = true;
    await this.usersRepo.save(user);
    return {
      message: "Senha redefinida para a padrão (123456789). O usuário deverá criar uma nova no próximo acesso.",
    };
  }

  /** Garante que o solicitante pode gerenciar o usuário-alvo (Diretor ou gestor dele). */
  private async assertCanManage(target: User, requester: User) {
    if (requester.role === UserRole.DIRETOR) return;
    const ids = await this.getDescendantIds(requester.id);
    if (target.id === requester.id || !ids.includes(target.id)) {
      throw new ForbiddenException("Você não pode gerenciar este usuário.");
    }
  }

  /** Autocadastros aguardando aprovação, dentro do escopo do solicitante. */
  async findPending(requester: User) {
    if (requester.role === UserRole.DIRETOR) {
      return this.cleanMany(
        await this.usersRepo.find({
          where: { approved: false },
          relations: ["manager"],
          order: { createdAt: "ASC" },
        })
      );
    }
    const ids = (await this.getDescendantIds(requester.id)).filter((id) => id !== requester.id);
    if (ids.length === 0) return [];
    return this.cleanMany(
      await this.usersRepo.find({
        where: { id: In(ids), approved: false },
        relations: ["manager"],
        order: { createdAt: "ASC" },
      })
    );
  }

  async approve(id: string, requester: User) {
    const target = await this.usersRepo.findOne({ where: { id } });
    if (!target) throw new NotFoundException("Usuário não encontrado.");
    await this.assertCanManage(target, requester);
    if (!target.approved && target.active !== false && !target.empresaId) await this.checarLimitePlano();
    target.approved = true;
    const saved = await this.usersRepo.save(target);
    return this.clean(saved);
  }

  async reject(id: string, requester: User) {
    const target = await this.usersRepo.findOne({ where: { id } });
    if (!target) throw new NotFoundException("Usuário não encontrado.");
    // Recusar é só para autocadastro pendente; quem já foi aprovado se desativa (auditoria 19/10).
    if (target.approved !== false) throw new BadRequestException("Este usuário já foi aprovado. Use desativar.");
    await this.assertCanManage(target, requester);
    await this.usersRepo.remove(target);
    return { message: "Cadastro recusado e removido." };
  }
}
