import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
  OneToMany,
} from "typeorm";
import { Lead } from "../leads/lead.entity";
import { User } from "../users/user.entity";
import { Message } from "./message.entity";

@Entity("conversations")
export class Conversation {
  @PrimaryGeneratedColumn("uuid")
  id: string;

  @Column({ default: "whatsapp" })
  channel: string;

  // Número/identificador remoto no WhatsApp (ex: 5511999998888)
  @Column({ nullable: true })
  remoteJid: string;

  // Grupo do WhatsApp (@g.us). Grupo NUNCA vira lead.
  @Column({ default: false })
  isGroup: boolean;

  // Nome de exibição do contato no WhatsApp (pushName) e foto de perfil (URL).
  @Column({ type: "text", nullable: true })
  contactName: string;

  @Column({ type: "text", nullable: true })
  contactAvatar: string;

  @Column({ nullable: true })
  leadId: string;

  @ManyToOne(() => Lead, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "leadId" })
  lead: Lead;

  // Marcada como "não é lead" (contato pessoal): não vira lead nem entra na fila,
  // e some do CRM. Mensagens futuras desse número ficam só no WhatsApp.
  @Column({ default: false })
  naoLead: boolean;

  // Atendente responsável pela conversa (define a visibilidade por equipe).
  @Column({ nullable: true })
  assignedToId: string;

  @ManyToOne(() => User, { nullable: true, onDelete: "SET NULL" })
  @JoinColumn({ name: "assignedToId" })
  assignedTo: User;

  @Column({ type: "text", nullable: true })
  lastMessage: string;

  @Column({ nullable: true })
  lastMessageAt: Date;

  @Column({ type: "int", default: 0 })
  unreadCount: number;

  // Lead pego do Bolsão (28/11): quem não é Diretor só vê mensagens a partir daqui (conversa limpa pro novo corretor).
  @Column({ type: "timestamp", nullable: true })
  limpaDesde: Date | null;

  // Etiquetas da conversa (ex.: agendamento, visita_realizada, venda_ganha).
  // simple-array guarda como texto separado por vírgula.
  @Column({ type: "simple-array", nullable: true })
  etiquetas: string[];

  // Conversa nascida de um anúncio "Clique para WhatsApp" (Facebook/Instagram/TikTok).
  @Column({ default: false })
  fromAd: boolean;

  // Dono do NÚMERO/instância que recebe esta conversa (user_<id>). O cargo responde
  // sempre por este número — importante quando a conversa da fila cai no número central.
  @Column({ nullable: true })
  instanceOwnerId: string;

  @OneToMany(() => Message, (m) => m.conversation)
  messages: Message[];

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
