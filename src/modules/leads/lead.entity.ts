import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
} from "typeorm";
import { User } from "../users/user.entity";
import { consertaAcento } from "../../common/acento";

// Origem de criação do lead — usada para escopar automações (ex.: follow-up).
export enum LeadSource {
  ANUNCIO = "anuncio", // veio de anúncio "Clique para WhatsApp" (Face/Insta/TikTok)
  MANUAL = "manual", // cadastrado por um cargo no formulário de Leads
  WHATSAPP = "whatsapp", // chegou sozinho no WhatsApp (sem anúncio)
  TIME = "time", // cadastrado por um cargo abaixo do Diretor (com time de origem) — fora do painel
  PLANILHA = "planilha", // veio de planilha importada — fora do painel (não mistura com anúncio)
}

export enum LeadStatus {
  NOVO_LEAD = "novo_lead",
  PRIMEIRO_CONTATO = "primeiro_contato",
  EM_ATENDIMENTO = "em_atendimento",
  DOCUMENTACAO = "documentacao",
  AGENDAMENTO = "agendamento",
  VISITA_AGENDADA = "visita_agendada",
  VISITA_REALIZADA = "visita_realizada",
  SIMULACAO = "simulacao",
  SUBIDA_PASTA = "subida_pasta",
  APROVACAO = "aprovacao",
  REPROVACAO = "reprovacao",
  VENDA_GANHA = "venda_ganha",
  VENDA_PERDIDA = "venda_perdida",
}

@Entity("leads")
export class Lead {
  @PrimaryGeneratedColumn("uuid")
  id: string;

  // Conserta acento quebrado na gravação ("HÃ©lia" → "Hélia"), venha de planilha, time ou formulário.
  @Column({ transformer: { to: (v: any) => (typeof v === "string" ? consertaAcento(v) : v), from: (v: any) => v } })
  name: string;

  @Column()
  phone: string;

  @Column({ nullable: true })
  whatsapp: string;

  @Column({ nullable: true })
  email: string;

  @Column({ nullable: true })
  empreendimento: string;

  // Vínculo com o imóvel cadastrado (empreendimento continua guardando o nome p/ exibição).
  @Column({ nullable: true })
  propertyId: string;

  @Column({ nullable: true })
  origem: string;

  // Como o lead entrou no sistema (escopa o follow-up automático).
  // varchar (não enum do Postgres) para facilitar novos valores sem migrar tipo.
  @Column({ default: LeadSource.MANUAL })
  source: string;

  @Column({ nullable: true })
  campanha: string;

  @Column({ nullable: true })
  cidade: string;

  @Column({ type: "decimal", nullable: true })
  renda: number;

  @Column({ type: "decimal", nullable: true })
  fgts: number;

  @Column({ type: "decimal", nullable: true })
  entrada: number;

  // Valor da venda fechada (preenchido ao marcar "Venda Ganha"). Base do VGV.
  @Column({ type: "decimal", nullable: true })
  valorVenda: number;

  // Data em que a venda foi fechada (auto no "Venda Ganha", editável). "YYYY-MM-DD".
  @Column({ type: "date", nullable: true })
  dataVenda: string;

  // Corujão: lead liberado pelo Diretor pro pool do repique (aparece pros corretores).
  @Column({ default: false })
  corujaoLiberado: boolean;

  // Cadastro completo (financiamento / "Subir Pasta para Análise"). Endereço tem
  // o `cidade` reaproveitado acima.
  @Column({ nullable: true })
  cpf: string;

  // Ranking do cliente (Diamante/Ouro/Prata/Bronze/Aço/Não elegível…), vem da planilha (20/11).
  @Column({ type: "varchar", nullable: true })
  ranking: string | null;

  @Column({ type: "date", nullable: true })
  dataNascimento: string;

  @Column({ nullable: true })
  estadoCivil: string;

  @Column({ nullable: true })
  cep: string;

  @Column({ nullable: true })
  logradouro: string;

  @Column({ nullable: true })
  numero: string;

  @Column({ nullable: true })
  complemento: string;

  @Column({ nullable: true })
  bairro: string;

  @Column({ nullable: true })
  estado: string;

  @Column({ type: "text", nullable: true })
  observacoes: string;

  // varchar (não enum do Postgres) para permitir editar/adicionar colunas do
  // Kanban sem precisar migrar o tipo do banco.
  @Column({ default: LeadStatus.NOVO_LEAD })
  status: string;

  @Column({ type: "int", nullable: true })
  score: number;

  // Lead da fila SWAT → aparece no Kanban SWAT (Rodrigo 11/11).
  @Column({ default: false })
  swat: boolean;

  // Lead da fila SDR → selo 🎧 SDR (Rodrigo 30/11).
  @Column({ default: false })
  sdr: boolean;

  // Planilha → Fila SDR (Rodrigo 30/11): a IA Kayser chama primeiro; "sim" → Fila SDR.
  @Column({ default: false })
  viaSdr: boolean;

  // Planilha do Diretor → Fila SWAT (Rodrigo 30/11): mesmo caminho, "sim" → Fila SWAT.
  @Column({ default: false })
  viaSwat: boolean;

  // Bolsão (20/11): lead SWAT parado 48h na 1ª etapa → qualquer um do K1 pode pegar.
  @Column({ default: false })
  bolsao: boolean;
  @Column({ type: "timestamptz", nullable: true })
  bolsaoEm: Date | null;

  // Veio pelo botão de WhatsApp do e-mail de remarketing (10/12) → selo "📧 Remarketing e-mail".
  @Column({ type: "timestamptz", nullable: true })
  remarketingEm: Date | null;

  @Column({ nullable: true })
  responsavelId: string;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: "responsavelId" })
  responsavel: User;

  @Column({ nullable: true })
  lastContactAt: Date;

  // De qual importação de planilha veio (botão "apagar todos desta planilha").
  @Column({ nullable: true })
  importLote: string;

  // Cliente pediu pra parar de receber: sem follow-up automático (protege o número).
  @Column({ default: false })
  naoPerturbe: boolean;

  // Quando a IA mandou a mensagem de reengajamento (cliente "sem interesse") — 1x só.
  @Column({ type: "timestamp", nullable: true })
  reengajadoEm: Date | null;

  // 2ª chamada do reengajamento (só fila do Diretor; quem ficou calado 15 dias depois da 1ª).
  @Column({ type: "timestamp", nullable: true })
  reengajado2Em: Date | null;

  @Column({ nullable: true })
  kanbanOrder: number;

  // Transferência manual (gestor mandou o lead pra alguém): dispara o aviso com
  // fogos na tela de quem recebeu.
  @Column({ type: "timestamp", nullable: true })
  transferidoEm: Date | null;

  @Column({ type: "varchar", nullable: true })
  transferidoPorId: string | null;

  // Fila da Equipe (25/10): gestor dono da fila. O K1 faz o 1º contato pelo número central
  // (9h–22h, sem check-in) e, no "sim", o lead vai em rodízio pra um corretor da equipe dele.
  @Column({ type: "varchar", nullable: true })
  filaEquipeId: string | null;

  // Dia/hora do agendamento, perguntado ao mover o card pra coluna "Agendamento" (21/10).
  @Column({ type: "timestamp", nullable: true })
  dataAgendamento: Date | null;

  // Desde quando está na etapa atual (trigger no banco atualiza a cada mudança de status — 13/11).
  @Column({ type: "timestamp", nullable: true })
  etapaDesde: Date | null;

  // "Sem interesse" (13/11): motivo obrigatório, quem marcou, de qual corretor era e quando. Só o Diretor vê.
  @Column({ type: "text", nullable: true })
  perdaMotivo: string | null;
  @Column({ type: "varchar", nullable: true })
  perdaPorId: string | null;
  @Column({ type: "varchar", nullable: true })
  perdaCorretorId: string | null;
  @Column({ type: "timestamp", nullable: true })
  perdaEm: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
