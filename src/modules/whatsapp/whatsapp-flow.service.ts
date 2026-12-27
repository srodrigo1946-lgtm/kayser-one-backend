import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { ConversationsService, OFERECEU_SAIR, recusou } from "../conversations/conversations.service";
import { SettingsService } from "../settings/settings.service";
import { AiService } from "../ai/ai.service";
import { WhatsappService, pedeParar } from "./whatsapp.service";
import { LeadQueueService, nomeCurto } from "../lead-queue/lead-queue.service";
import { UsersService } from "../users/users.service";
import { User, UserRole } from "../users/user.entity";
import { KnowledgeService } from "../knowledge/knowledge.service";
import { IaOneService, IA_ONE_INSTANCIA } from "./ia-one.service";
import { ReengajamentoService } from "./reengajamento.service";

/**
 * O cliente mandou ÁUDIO → a resposta vira voz. Texto pra ser FALADO é diferente do
 * escrito: sem isso a voz lia listas, emojis e "R$ 308.000,00" como robô.
 */
const PROMPT_RESPOSTA_FALADA = `=== ESTA RESPOSTA VAI SER ENVIADA EM ÁUDIO (voz) ===
O cliente mandou áudio, então sua resposta será convertida em voz. Escreva como uma pessoa FALA num áudio de WhatsApp, em português do Brasil:
- Tom ANIMADO e humano, de corretor empolgado: comece com energia ("Opa, tudo bem?", "Olha só que legal!", "Show de bola!"), use exclamações nas boas notícias e expressões naturais ("olha", "então", "sabe?"). Nada de listas, tópicos, asteriscos ou emojis.
- Valores e números como se fala: "a partir de trezentos e oito mil reais", "entrega em dezembro de 2030", "de vinte e oito a setenta metros quadrados".
- No máximo 3 ou 4 frases (uns 20 segundos de áudio). Termine com UMA pergunta simples pra continuar a conversa.
- Se for mandar fotos, a linha [FOTOS: ...] continua valendo (ela não é falada).`;

/** Lead ainda sem e-mail no cadastro → a IA tem que pedir (regra do Rodrigo: SEMPRE pedir). */
const PROMPT_PEDIR_EMAIL = `=== E-MAIL DO CLIENTE: AINDA NÃO TEMOS ===
O cadastro deste cliente está SEM e-mail. Peça o e-mail dele de forma simpática (ex.: "me passa seu e-mail que eu te mando o material completo e as condições?").
- Se você NÃO pediu o e-mail nas suas 2 últimas mensagens, peça nesta.
- Se já pediu e ele não respondeu, continue a conversa e peça de novo mais pra frente, com outra frase (sem insistir em toda mensagem).
- Se ele disser que não quer passar, respeite e não peça mais.`;

/**
 * Cliente falando por áudio mas pediu a resposta ESCRITA ("manda por escrito",
 * "escreve o endereço", "digita aí")? Então essa resposta vai em texto, não em voz.
 */
/** Mensagem pronta do botão de WhatsApp do e-mail da campanha Barra Olímpica (10/12). */
export function ehRespostaCampanha(texto: string): boolean {
  return /barra ol[ií]mpica/i.test(texto || "") && /v[ií]deo/i.test(texto || "");
}

/** Botão de WhatsApp da página do SMS (kayserone.com.br/ape, 27/12). */
export function ehRespostaSms(texto: string): boolean {
  return /ano novo,? ap[êe] novo/i.test(texto || "");
}

export function pedeEscrito(texto: string): boolean {
  const t = (texto || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  return /\b(escrev\w*|escrit[oa]s?|digit\w*|por texto|em texto|mensagem de texto|manda (o |a )?(endereco|link|localizacao)|me passa (o |a )?(endereco|link|localizacao)|nao (posso|consigo) (ouvir|escutar)|sem audio|nao manda audio)\b/.test(t);
}

/** Tag que a IA escreve para o sistema enviar as fotos: [FOTOS: Nome do empreendimento]. */
const TAG_FOTOS = /\[FOTOS:\s*([^\]]+)\]/gi;

/** Instrução dos empreendimentos (catálogo + como pedir fotos) — vale pra toda resposta da IA. */
function promptEmpreendimentos(catalogo: string): string {
  if (!catalogo.trim()) return "";
  return `=== EMPREENDIMENTOS DA EMPRESA (dados do cadastro) ===
${catalogo}

FOTOS: quando o cliente pedir fotos/imagens OU demonstrar interesse num empreendimento, você pode ENVIAR as fotos.
Para isso escreva, numa linha separada, exatamente: [FOTOS: Nome do empreendimento] (use o nome da lista acima).
O sistema tira essa linha do texto e envia as imagens logo depois da sua mensagem. Use no máximo uma vez por empreendimento na conversa.`;
}

/**
 * A IA escreve em Markdown (**negrito**, ### título, ---), mas o WhatsApp usa
 * *negrito* e não tem título/linha: sem isso o cliente via as estrelas e traços.
 */
export function paraWhatsapp(texto: string): string {
  return texto
    .replace(/\*\*(.+?)\*\*/g, "*$1*") // **negrito** → *negrito*
    .replace(/__(.+?)__/g, "_$1_")
    .replace(/^#{1,6}\s*(.+)$/gm, "*$1*") // ### Título → *Título*
    .replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/gm, "") // linhas --- somem
    .replace(/^(\s*)[-*]\s+/gm, "$1• ") // lista com - ou * → •
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Instrução extra da IA quando atende lead de anúncio FORA do plantão. */
export function promptForaDoPlantao(marca?: string | null): string {
  const hoje = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", weekday: "long", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  // Marca própria: a IA se chama *One* e fala pela imobiliária do cliente (sem "Kayser").
  const quem = marca
    ? `a *One*, assistente de INTELIGÊNCIA ARTIFICIAL da *${marca}* (não use o nome "Kayser")`
    : "*Kayser*, o assistente de INTELIGÊNCIA ARTIFICIAL da equipe";
  const ola = marca
    ? `"Olá! 👋 Eu sou a *One*, assistente de inteligência artificial da *${marca}*. Vou te ajudar agora e, em seguida, te transfiro para um dos nossos especialistas. 🏡"`
    : `"Olá! 👋 Eu sou o *Kayser*, assistente de inteligência artificial da equipe. Vou te ajudar agora e, em seguida, te transfiro para um dos nossos especialistas. 🏡"`;
  return `=== ATENDIMENTO FORA DO PLANTÃO — VOCÊ ATENDE ESTE CLIENTE ===
Hoje é ${hoje} (horário de Brasília). Nenhum corretor está de plantão agora — VOCÊ atende este cliente.
- Você é ${quem}. Seja transparente: na sua PRIMEIRA resposta da conversa, apresente-se assim (adapte a saudação ao horário):
  ${ola}
  Nas respostas seguintes não precisa se apresentar de novo.
- Se o cliente mandou ÁUDIO, a mensagem aparece como 🎤 Áudio: "transcrição" — responda ao conteúdo normalmente.
- Formato WhatsApp: negrito com UMA estrela (*assim*), sem títulos (#), sem linhas "---", sem tabelas. Seja cordial e breve (mensagens curtas). Tire dúvidas SÓ com a base de conhecimento; se não souber, diga que o especialista vai responder.
- Qualifique com naturalidade (nome, empreendimento de interesse, renda, FGTS, entrada), sem interrogatório.
- Peça também o *nome* e o *e-mail* do cliente (ex.: "pra eu te enviar o material e a confirmação da visita"), uma coisa por vez.
- Seu objetivo principal é AGENDAR UMA VISITA: pergunte o melhor dia e horário para o cliente.
- Quando o cliente escolher dia E horário, confirme repetindo a data completa (ex.: "sábado, 28/09 às 10h") e diga que um especialista vai entrar em contato para confirmar.
- Se o cliente pedir para falar com uma pessoa, diga que já está transferindo e que um especialista vai falar com ele assim que o atendimento abrir.
- Não prometa preço/condição que não esteja na base de conhecimento.`;
}

/**
 * Gatilhos da SDR (Rodrigo 02/12): pediu corretor/pessoa/especialista, simulação ou "como funciona"
 * → a IA para e transfere na hora pro corretor SDR.
 */
export function pedeEspecialista(texto: string): boolean {
  const t = (texto || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  return (
    /(falar|fala|conversar|atendimento)\s+(com\s+)?(um|uma|o|a)?\s*(corretor|corretora|pessoa|humano|atendente|especialista|alguem|consultor)/.test(t) ||
    /\b(simulacao|simular|simula)\b/.test(t) ||
    /como (e que )?funciona/.test(t) ||
    /\b(me liga|me ligue|pode ligar|quero uma ligacao)\b/.test(t)
  );
}

/**
 * Lead da Fila SDR (Rodrigo 01/12): a IA atende primeiro, capricha no atendimento e tenta
 * agendar a visita NO STAND DE VENDAS; depois o corretor SDR assume (com a visita na agenda).
 */
export function promptSdr(marca?: string | null): string {
  const hoje = new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo", weekday: "long", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" });
  const quem = marca ? `a *One*, assistente de inteligência artificial da *${marca}* (não use o nome "Kayser")` : "o *Kayser*, assistente de inteligência artificial da equipe";
  return `=== VOCÊ ATENDE ESTE CLIENTE PRIMEIRO — OBJETIVO: VISITA NO STAND ===
Hoje é ${hoje} (horário de Brasília). Você é ${quem}. Um especialista assume a conversa em seguida.
- Se ainda não se apresentou nesta conversa, apresente-se numa frase curta. Depois não se apresente de novo.
- JEITO DE FALAR: você é um corretor VENDEDOR NATO — humano, caloroso, confiante e persuasivo. NUNCA soe como robô ou formulário: nada de listas de opções, nada de "Opção 1/2", nada de textão. Mensagens curtas, como no WhatsApp entre pessoas; use o primeiro nome do cliente às vezes, reaja ao que ele disse ("Que bacana!", "Faz todo sentido", "Ótima escolha") e só então faça a próxima pergunta. Emoji com moderação. Português correto e natural, SEM GÍRIAS (nada de "mano", "tipo", "show de bola", "top", "bora") — simpático e profissional, como um bom corretor experiente.
- Persuasão de verdade: mostre o benefício pra VIDA dele (sair do aluguel, patrimônio, valorização da região, condição facilitada), crie vontade de conhecer pessoalmente e passe segurança. Sem pressão chata, sem prometer o que não está na base.
- Responda as dúvidas SÓ com a base de conhecimento e a lista de empreendimentos; se não souber, diga que o especialista confirma.
- QUALIFICAÇÃO — UMA pergunta por mensagem, e ESPERE o cliente responder antes da próxima (não junte perguntas), nesta ordem, pulando o que ele já respondeu (inclusive no formulário):
  1) é pra MORAR ou pra INVESTIR?
  2) qual a RENDA BRUTA familiar (aproximada)?
  3) quanto tem de VALOR DE ENTRADA (e se tem FGTS)?
  Depois de cada resposta, comente com empatia e mostre que tem opção pra ele.
- Seu objetivo principal, depois de qualificar, é AGENDAR UMA VISITA AO STAND DE VENDAS (de preferência no stand — é lá que ele vê o decorado e as condições). Indique o empreendimento que combina com o que ele respondeu, diga o endereço do stand que está na lista de empreendimentos e pergunte o melhor dia e horário.
- Se ele não puder ir ao stand, ofereça uma conversa com o especialista (ligação ou videochamada) e combine o melhor horário.
- Quando ele escolher dia E horário, confirme repetindo a data completa e o local (ex.: "sábado, 06/12 às 10h, no stand do Ilha Stay") e diga que o especialista vai falar com ele para confirmar.
- Formato WhatsApp: negrito com UMA estrela (*assim*), sem títulos (#), sem linhas "---", sem tabelas.
- GATILHO DE AGENDA: se o cliente disser que quer agendar/visitar ("quero agendar", "já agenda", "quero ir aí"), pule a qualificação e vá DIRETO pro dia e horário da visita no stand.
- Se pedir para falar com uma pessoa, simulação ou como funciona, diga que já está transferindo pro especialista.
- Não prometa preço/condição que não esteja na base de conhecimento.`;
}

/**
 * Cliente respondeu à nossa chamada (reengajamento / 1º contato da planilha) com pergunta
 * ou comentário ("depende do local", "em qual estado?"): a IA conversa e qualifica (Rodrigo 25/11).
 */
export function promptRespostaChamada(marca?: string | null): string {
  const quem = marca ? `a *One*, assistente virtual da *${marca}* (não use o nome "Kayser")` : "o *Kayser*, assistente virtual da equipe";
  return `=== O CLIENTE RESPONDEU À NOSSA MENSAGEM — VOCÊ CONTINUA A CONVERSA ===
Nós mandamos uma mensagem para este cliente e ele respondeu com uma pergunta ou comentário. Você é ${quem}.
- Se ainda não se apresentou nesta conversa, apresente-se numa frase curta e já responda o que ele perguntou.
- Responda SÓ com a base de conhecimento e a lista de empreendimentos; se não souber, diga que o especialista confirma.
- Descubra com naturalidade, uma pergunta por vez: região/bairro de interesse, quantos quartos, renda, FGTS/entrada.
- Se ele procura uma região onde não temos empreendimento, diga com sinceridade e pergunte se outra região serve.
- Se ele quiser valores, visita ou falar com alguém, diga que um especialista vai falar com ele em seguida.
- Formato WhatsApp: mensagens curtas, negrito com UMA estrela, sem títulos nem tabelas. Não prometa preço/condição fora da base.`;
}

/**
 * Cartão do anúncio (29/10): o que o WhatsApp mostra em cima da 1ª mensagem do cliente —
 * título, texto, imagem e link. A imagem vem como URL (thumbnailUrl/mediaUrl) ou em base64
 * (thumbnail). Sem título nem imagem, não há o que mostrar → undefined.
 */
/** Texto curto e legível (nome de campanha); bytes/objeto/código longo → undefined. */
export function textoCurto(v: unknown, max = 120): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t && t.length <= max && !t.startsWith("{") ? t : undefined;
}

export function cartaoDoAnuncio(ext: any, platform: string): string | undefined {
  if (!ext || typeof ext !== "object") return undefined;
  const thumb = typeof ext.thumbnail === "string" && ext.thumbnail.length > 100 ? `data:image/jpeg;base64,${ext.thumbnail}` : undefined;
  const imagem = ext.thumbnailUrl || ext.originalImageUrl || thumb || (ext.mediaType === 1 || ext.mediaType === "IMAGE" ? ext.mediaUrl : undefined);
  const titulo = textoCurto(ext.title);
  if (!titulo && !imagem) return undefined;
  return JSON.stringify({
    titulo,
    texto: textoCurto(ext.body, 300) || textoCurto(ext.description, 300),
    imagem: imagem || undefined,
    link: ext.sourceUrl || ext.mediaUrl || undefined,
    video: ext.mediaType === 2 || ext.mediaType === "VIDEO" || undefined,
    plataforma: platform,
  });
}

@Injectable()
export class WhatsappFlowService {
  private readonly logger = new Logger(WhatsappFlowService.name);

  constructor(
    private readonly conversations: ConversationsService,
    private readonly settings: SettingsService,
    private readonly ai: AiService,
    private readonly whatsapp: WhatsappService,
    private readonly leadQueue: LeadQueueService,
    private readonly users: UsersService,
    private readonly knowledge: KnowledgeService,
    private readonly iaOne: IaOneService,
    private readonly reengajamento: ReengajamentoService
  ) {}

  /** Catálogo dos empreendimentos pro prompt (não derruba a resposta se falhar). */
  private async extraEmpreendimentos(leadId?: string | null): Promise<string> {
    const cat = await this.knowledge.catalogoEmpreendimentos().catch(() => "");
    const contexto = await this.knowledge.contextoDoLead(leadId).catch(() => "");
    return [promptEmpreendimentos(cat), contexto].filter(Boolean).join("\n\n");
  }

  /**
   * Envia a resposta da IA: SEMPRE em texto e, logo depois, o mesmo em ÁUDIO (voz masculina)
   * — regra do Rodrigo 25/10 ("texto + áudio sempre"). Se a voz falhar, fica só o texto.
   */
  private async enviarResposta(convId: string, instanceName: string | undefined, remoteJidFull: string, reply: string) {
    await this.conversations.addMessage(convId, reply, "out", true);
    if (!instanceName) return;
    await this.whatsapp
      .sendText(instanceName, remoteJidFull, reply)
      .catch((err) => this.logger.warn(`Falha ao enviar via WhatsApp: ${(err as Error).message}`));
    const voz = await this.ai.falarTexto(reply).catch(() => null);
    if (!voz) return;
    try {
      await this.whatsapp.sendAudio(instanceName, remoteJidFull, voz.base64);
      await this.conversations.addMessage(convId, "🔊 Áudio da resposta acima", "out", true, {
        mediaType: "audio",
        mediaMime: voz.mimetype,
        base64: voz.base64,
      });
    } catch (err) {
      this.logger.warn(`Falha ao enviar o áudio (o texto já foi): ${(err as Error).message}`);
    }
  }

  /** Um relógio por conversa: a nota só sai quando a conversa "assenta". */
  private readonly timersScore = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Score do lead (0–100) pra TODA conversa — no plantão também, onde a IA não responde.
   * Espera 90s sem mensagem nova (o cliente costuma mandar várias seguidas) e aí a IA lê
   * as últimas 30 mensagens (cliente + corretor/Kayser) e dá a nota. Economiza chamadas.
   */
  private agendarScore(convId: string, leadId: string) {
    const antigo = this.timersScore.get(convId);
    if (antigo) clearTimeout(antigo);
    const t = setTimeout(async () => {
      this.timersScore.delete(convId);
      try {
        const hist = await this.conversations.getHistoryForAi(convId, 30);
        if (hist.length < 2) return;
        const texto = hist.map((m) => `${m.role === "user" ? "cliente" : "atendimento"}: ${m.content}`).join("\n");
        const q: any = await this.ai.qualifyLead(leadId, texto);
        // Cliente informou renda pra simular = lead qualificado → fila SWAT (Rodrigo 11/11).
        if (q?.renda_detectada) await this.leadQueue.promoverSwat(leadId);
      } catch (err) {
        this.logger.warn(`Não foi possível dar o score do lead: ${(err as Error).message}`);
      }
    }, 90_000);
    // Não segura o processo aberto (deploy/testes) só por causa do relógio.
    (t as any).unref?.();
    this.timersScore.set(convId, t);
  }

  /** Tira as tags [FOTOS: X] do texto e devolve os nomes pedidos. */
  private separarFotos(reply: string): { texto: string; pedidos: string[] } {
    const pedidos: string[] = [];
    const texto = reply.replace(TAG_FOTOS, (_m, nome: string) => {
      pedidos.push(nome.trim());
      return "";
    });
    return { texto: texto.replace(/\n{3,}/g, "\n\n").trim(), pedidos };
  }

  /** Envia as fotos dos empreendimentos pedidos pela IA (registra na conversa). */
  private async enviarFotos(convId: string, instanceName: string | undefined, remoteJidFull: string, pedidos: string[]) {
    if (!instanceName || !pedidos.length) return;
    for (const nome of [...new Set(pedidos)].slice(0, 2)) {
      const r = await this.knowledge.fotosDoEmpreendimento(nome).catch(() => null);
      if (!r?.fotos.length) {
        this.logger.warn(`IA pediu fotos de "${nome}", mas não há imagens cadastradas.`);
        continue;
      }
      for (const [i, f] of r.fotos.entries()) {
        const caption = i === 0 ? `📸 ${r.nome}` : undefined;
        try {
          await this.whatsapp.sendMedia(instanceName, remoteJidFull, { ...f, caption });
          await this.conversations.addMessage(convId, caption || `📷 ${r.nome}`, "out", true, {
            mediaType: "image",
            mediaMime: f.mimetype,
            base64: f.base64,
          });
        } catch (err) {
          this.logger.warn(`Falha ao enviar foto de ${r.nome}: ${(err as Error).message}`);
        }
      }
    }
  }

  /**
   * Mensagens do MESMO cliente são processadas uma de cada vez (Rodrigo 08/12: duas mensagens
   * chegaram juntas e viraram 2 conversas + 2 leads "Branco" com 2 corretores).
   * ponytail: trava em memória — vale com 1 instância do backend (Railway hoje); com várias, usar pg_advisory_lock.
   */
  private filaPorContato = new Map<string, Promise<unknown>>();
  async handleInbound(payload: any) {
    let chave: string | undefined;
    try {
      chave = this.parseEvolutionMessage(payload)?.remoteJid;
    } catch {
      chave = undefined;
    }
    if (!chave) return this.processarInbound(payload);
    const vez = (this.filaPorContato.get(chave) ?? Promise.resolve()).catch(() => null).then(() => this.processarInbound(payload));
    this.filaPorContato.set(chave, vez);
    try {
      return await vez;
    } finally {
      if (this.filaPorContato.get(chave) === vez) this.filaPorContato.delete(chave);
    }
  }

  /**
   * Processa um evento de mensagem recebida da Evolution API.
   * Persiste a mensagem e, se a resposta automática estiver ligada, gera e envia a resposta da IA.
   */
  private async processarInbound(payload: any) {
    try {
      const parsed = this.parseEvolutionMessage(payload);
      if (!parsed) return { ignored: true };

      const { remoteJid, remoteJidFull, isGroup, text, mediaType, fromMe, pushName, instanceName, ad } = parsed;
      if (!text) return { ignored: true };

      // Número da IA One (só equipe): não vira lead nem conversa de cliente.
      if (instanceName === IA_ONE_INSTANCIA) {
        return this.iaOne.receber(payload, { remoteJid, isGroup, text, mediaType, fromMe, pushName });
      }

      // A instância se chama "user_<id>": é o dono do número que recebeu a mensagem.
      const receivingUserId = instanceName?.startsWith("user_")
        ? instanceName.slice("user_".length)
        : undefined;
      const conv = await this.conversations.findOrCreateByPhone(remoteJid, receivingUserId, isGroup);

      // Mensagem que o CARGO enviou pelo próprio celular (fromMe): registra no
      // histórico do atendimento e para por aqui — não gera IA, lead nem rodízio.
      // recordOutbound deduplica o eco das mensagens que o próprio CRM enviou.
      if (fromMe) {
        await this.conversations.recordOutbound(conv.id, text);
        return { persisted: true, fromMe: true };
      }

      // Contato marcado como "NÃO é lead" (pessoal): não gera lead/fila/IA. A
      // mensagem fica só no WhatsApp — nem registra no CRM (conversa já saiu de lá).
      if ((conv as any).naoLead) {
        return { persisted: false, naoLead: true };
      }

      // Cliente mandou link de Facebook/Instagram (post, reels, anúncio): sai do Kayser One
      // (Rodrigo 09/11). Lead que chegou por anúncio "Clique pro WhatsApp" (ad) não entra aqui.
      if (!isGroup && !ad?.preview && (await this.conversations.removerSeLinkAnuncio(conv, text))) {
        return { persisted: false, linkAnuncio: true };
      }

      // Baixa a mídia (imagem/áudio/vídeo/documento) para exibir no chat.
      let media: { mediaType: string; mediaMime: string; base64: string } | undefined;
      if (mediaType && mediaType !== "location" && mediaType !== "contact" && instanceName) {
        const rawMsg = Array.isArray(payload?.data) ? payload.data[0] : payload?.data ?? payload;
        const dl = await this.whatsapp.getMediaBase64(instanceName, rawMsg);
        if (dl) media = { mediaType, mediaMime: dl.mimetype, base64: dl.base64 };
      }
      // Mensagem que veio de anúncio: guarda o cartão do anúncio junto (a tela mostra igual ao WhatsApp).
      const salva = await this.conversations.addMessage(conv.id, text, "in", false, ad?.preview ? { ...(media ?? {}), adPreview: ad.preview } : media);

      // ÁUDIO do cliente: transcreve e grava o texto na conversa — assim a IA
      // (Kayser) responde a mensagem de voz e o corretor lê sem precisar ouvir.
      let audioTranscrito = false;
      let textoCliente = text; // o que o cliente disse (texto ou áudio transcrito)
      if (mediaType === "audio" && media?.base64 && !isGroup) {
        const t = await this.ai.transcreverAudio(media.base64, media.mediaMime).catch(() => null);
        if (t) {
          await this.conversations.updateMessageContent(salva.id, `🎤 Áudio: "${t}"`).catch(() => {});
          audioTranscrito = true;
          textoCliente = t;
        }
      }

      // Cliente mandou áudio → responde em voz; MAS se ele pediu por escrito, vai em texto.
      const responderEmAudio = audioTranscrito && !pedeEscrito(textoCliente);

      // Nome + foto do contato/grupo (busca a foto só quando ainda não temos).
      if (!isGroup) {
        // Individual: pushName é o nome do contato.
        let avatar = conv.contactAvatar;
        if (!avatar && instanceName) {
          avatar = await this.whatsapp.fetchProfilePicture(instanceName, remoteJid);
        }
        await this.conversations.setContactInfo(conv.id, pushName, avatar);
      } else if (instanceName && (!conv.contactName || !conv.contactAvatar)) {
        // Grupo: usa o nome (subject) e a foto do grupo.
        const info = await this.whatsapp.fetchGroupInfo(instanceName, remoteJidFull);
        await this.conversations.setContactInfo(conv.id, info.name, info.avatar);
      }

      // É o NÚMERO CENTRAL (Diretor)? Só ele gera lead/rodízio automático — e no
      // central a IA NÃO responde ninguém (quem atende é o humano/especialista).
      let ehCentral = false;
      if (!isGroup && receivingUserId) {
        const dono = await this.users.findOne(receivingUserId).catch(() => null);
        ehCentral = dono?.role === UserRole.DIRETOR;
      }

      // Anúncio "Clique para WhatsApp" NO NÚMERO CENTRAL: marca origem/campanha e,
      // se a fila estiver ligada, distribui em rodízio entre os cargos.
      if (ad && !isGroup && ehCentral) {
        // Log para diagnóstico: sem isto, um anúncio que chega num formato
        // inesperado não distribui e não deixa rastro nenhum.
        this.logger.log(
          `Lead de ANÚNCIO detectado (${ad.platform}${ad.campaign ? ` / ${ad.campaign}` : ""}) de ${remoteJid}.`
        );
        // Garante o Lead (cria se não existir) → cai no Kanban como Novo Lead.
        const adLeadId = await this.conversations.setAdOrigin(conv.id, ad.platform, ad.campaign, conv.leadId);
        conv.leadId = adLeadId ?? conv.leadId;
        // Qual empreendimento o anúncio divulga? Registra o lead nele ANTES do Kayser
        // responder — assim ele fala direto do imóvel certo, sem perguntar.
        await this.knowledge
          .vincularAoAnuncio(conv.leadId, ad.campaign, ad.texto, (a, o) => this.ai.escolherEmpreendimento(a, o))
          .then((nome) => nome && this.logger.log(`Anúncio "${ad.campaign}" → empreendimento ${nome}.`))
          .catch((err) => this.logger.warn(`Não identificou o empreendimento do anúncio: ${err?.message}`));
        conv.fromAd = true;
        const queue = await this.leadQueue.getSettings();
        // Cliente que já tem corretor voltou pelo anúncio: fica com ele (sem rodízio, sem aviso
        // com nome de outro). O dono vê pelo aviso de "cliente respondeu" como qualquer mensagem.
        const dono = queue.enabled && conv.leadId ? await this.leadQueue.donoDoCliente(conv.leadId, conv.id) : null;
        if (dono) {
          this.logger.log(`Anúncio de cliente que já é de ${dono} (${remoteJid}) → fica com o dono, sem fila.`);
        } else if (queue.enabled) {
          const assignment = await this.leadQueue.enqueueLead({ conversationId: conv.id, leadId: conv.leadId ?? undefined });
          // Em plantão: avisa o cliente com o nome do especialista (corretor do rodízio).
          // Fora do plantão ("aguardando"): quem responde é a IA (abaixo), que atende e agenda visita.
          const foraDoPlantao = assignment?.status === "aguardando" && (await this.settings.get()).aiAutoReply;
          if (!foraDoPlantao) {
            await this.avisarEspecialista(conv, instanceName, remoteJidFull, assignment?.assignedToId);
          }
        }
      }

      // Lead do número central (anúncio): em plantão a IA NÃO responde — o especialista
      // humano assume. FORA do plantão (conversa aguardando o turno abrir), a IA atende,
      // qualifica e tenta agendar a visita; quando o turno abre, o corretor assume.
      // NÚMERO CENTRAL = só clientes (decisão do Rodrigo, 27/09/2026 — antes a IA não
      // respondia ninguém ali além de anúncio). Todo contato vira lead e entra na fila
      // como o anúncio: no plantão vai pro corretor; fora dele o Kayser atende.
      if (ehCentral && !conv.fromAd && !conv.leadId) {
        conv.leadId = (await this.conversations.criarLeadWhatsapp(conv.id)) ?? null;
      }

      // Veio do botão do e-mail da campanha Barra Olímpica (10/12): a IA atende primeiro e,
      // depois da janela da IA, o lead vai pra FILA NORMAL (Rodrigo).
      if (ehCentral && !isGroup && conv.leadId && ehRespostaCampanha(textoCliente)) {
        await this.leadQueue
          .campanhaIaDepoisFila(conv.id, conv.leadId)
          .catch((err) => this.logger.warn(`Campanha → fila falhou: ${(err as Error).message}`));
      }

      // Veio do SMS de Ano Novo: dono fica com o cliente; sem dono volta pra fila de origem.
      if (ehCentral && !isGroup && conv.leadId && ehRespostaSms(textoCliente)) {
        const a = await this.leadQueue.campanhaSms(conv.id, conv.leadId).catch((err) => {
          this.logger.warn(`SMS → fila falhou: ${(err as Error).message}`);
          return null;
        });
        if (a && a.status !== "aguardando") {
          await this.avisarEspecialista(conv, instanceName, remoteJidFull, a.assignedToId);
          return { persisted: true, autoReply: false, central: true };
        }
      }

      // Cliente citou um empreendimento ("informações do Ilha Stay")? O lead fica
      // registrado nele — vale no plantão também (sem depender da IA responder).
      if (conv.leadId && !isGroup) {
        await this.knowledge.registrarInteresse(conv.leadId, textoCliente).catch(() => null);
        // Cliente mandou o e-mail? Vai direto pro cadastro do lead.
        await this.conversations.registrarEmailDoLead(conv.leadId, textoCliente).catch(() => null);
        // Pediu pra parar? Sai do follow-up automático (denúncia de spam derruba o número).
        if (pedeParar(textoCliente)) await this.conversations.marcarNaoPerturbe(conv.leadId).catch(() => null);
        // Score em TODA conversa com lead — no plantão também (a IA só lê, não responde).
        this.agendarScore(conv.id, conv.leadId);
        // Resposta ao reengajamento ("sem interesse"): NÃO → sai do Kayser; SIM → fila.
        const re = await this.reengajamento.tratarResposta(conv.leadId, textoCliente, instanceName, remoteJidFull).catch(() => false);
        if (re === "ia") {
          // Pergunta/comentário à nossa chamada: a IA responde e qualifica — a não ser que um humano já esteja na conversa.
          if ((!mediaType || audioTranscrito) && !(await this.conversations.humanoRespondeuRecente(conv.id, 12))) {
            const marca = (await this.settings.get()).marcaNome;
            if (await this.leadQueue.iaAtendeSdr(conv.id).catch(() => false)) {
              return this.responderSdr(conv, instanceName, remoteJidFull, responderEmAudio, textoCliente);
            }
            return this.responderForaDoPlantao(conv, instanceName, remoteJidFull, responderEmAudio, promptRespostaChamada(marca));
          }
          return { persisted: true, autoReply: false, reengajamento: true };
        }
        if (re) return { persisted: true, autoReply: false, reengajamento: true };
        // Respondeu NÃO à mensagem que oferecia sair ("digite NÃO para sair") → sai do Kayser One.
        if (recusou(textoCliente) && (await this.conversations.removerSeRecusou(conv).catch(() => false))) {
          this.logger.log(`Cliente ${remoteJid} respondeu NÃO à oferta de sair — removido do Kayser One.`);
          return { persisted: true, autoReply: false, recusou: true };
        }
        // "Não, obrigada" à boas-vindas (sem oferta de sair): lead novo vira "sem interesse" (Rodrigo 25/11).
        if (recusou(textoCliente) && (await this.conversations.semInteresseSeRecusou(conv).catch(() => false))) {
          this.logger.log(`Cliente ${remoteJid} recusou na boas-vindas — lead marcado sem interesse.`);
          await this.enviarResposta(conv.id, instanceName, remoteJidFull, "Tudo bem! Obrigado pela atenção 🙏 Se mudar de ideia, é só chamar por aqui.").catch(() => null);
          return { persisted: true, autoReply: true, semInteresse: true };
        }
      }

      if (ehCentral && !conv.fromAd) {
        const fila = await this.leadQueue.getSettings();
        // Só lead de anúncio / contato novo entra na fila; cliente de planilha ou repique que
        // responde fica com o corretor dono dele (não toma a vez do plantão — Rodrigo 21/11).
        if (fila.enabled && conv.leadId && !(await this.leadQueue.jaPassouNaFila(conv.id)) && (await this.leadQueue.leadDeAnuncio(conv.leadId))) {
          const a = await this.leadQueue.enqueueLead({ conversationId: conv.id, leadId: conv.leadId });
          if (a && a.status !== "aguardando") {
            await this.avisarEspecialista(conv, instanceName, remoteJidFull, a.assignedToId);
            return { persisted: true, autoReply: false, central: true };
          }
        }
      }

      if (conv.fromAd || ehCentral) {
        // Mídia que não deu pra transcrever: a IA não "vê" — o humano responde.
        if (mediaType && !audioTranscrito) return { persisted: true, autoReply: false, central: true };
        // Alguém da equipe respondeu nas últimas 12h: o humano assumiu, Kayser não atropela.
        if (await this.conversations.humanoRespondeuRecente(conv.id, 12)) {
          return { persisted: true, autoReply: false, central: true };
        }
        // Com a fila ligada, o Kayser só atende quem está AGUARDANDO o plantão; se já
        // tem corretor (pendente/atendido), quem responde é ele.
        const fila = await this.leadQueue.getSettings();
        if (fila.enabled && !(await this.leadQueue.estaAguardando(conv.id))) {
          return { persisted: true, autoReply: false, central: true };
        }
        // Lead SDR na vez da IA: roteiro de agendar no stand (Rodrigo 01/12) + gatilhos (02/12).
        if (await this.leadQueue.iaAtendeSdr(conv.id).catch(() => false)) {
          return this.responderSdr(conv, instanceName, remoteJidFull, responderEmAudio, textoCliente);
        }
        return this.responderForaDoPlantao(conv, instanceName, remoteJidFull, responderEmAudio);
      }

      // Mídia (imagem/áudio/etc.) é registrada, mas a IA não responde a ela (não "vê" o conteúdo).
      // (Áudio transcrito passa: a IA responde o texto da mensagem de voz.)
      if (mediaType && !audioTranscrito) return { persisted: true, autoReply: false, media: mediaType };

      const settings = await this.settings.get();
      if (!settings.aiAutoReply || settings.whatsappPausado) return { persisted: true, autoReply: false };

      // Mensagens de grupo só recebem resposta da IA se o toggle estiver ligado.
      if (isGroup && !settings.aiReplyGroups) {
        return { persisted: true, autoReply: false, group: true };
      }

      // Gera resposta da IA com base no histórico, usando a IA do cargo que atende
      // a conversa (ou a chave da empresa, se ele não tiver a própria).
      const history = await this.conversations.getHistoryForAi(conv.id);
      const userAi = await this.ai.getUserAiConfig(conv.assignedToId ?? undefined);
      let reply: string;
      try {
        const semEmail = conv.leadId ? !(await this.conversations.leadTemEmail(conv.leadId)) : false;
        const extra = [
          await this.extraEmpreendimentos(conv.leadId),
          await this.jaRespondeuNoFormulario(conv.leadId),
          semEmail ? PROMPT_PEDIR_EMAIL : "",
          responderEmAudio ? PROMPT_RESPOSTA_FALADA : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        const imovel = await this.knowledge.propertyIdDoLead(conv.leadId).catch(() => null);
        reply = paraWhatsapp(await this.ai.generateReply(history, userAi, extra, imovel));
      } catch (err) {
        this.logger.warn(`IA não respondeu (chave/config?): ${(err as Error).message}`);
        return { persisted: true, autoReply: false };
      }

      // A IA pode pedir fotos com [FOTOS: X]: tira a tag do texto e envia depois.
      const { texto: textoIa, pedidos: fotosPedidas } = this.separarFotos(reply);
      reply = textoIa;

      if (reply || fotosPedidas.length) {
        if (reply) await this.enviarResposta(conv.id, instanceName, remoteJidFull, reply);

        // Score do lead: agendado logo na entrada da mensagem (agendarScore).
        await this.enviarFotos(conv.id, instanceName, remoteJidFull, fotosPedidas);
      }
      return { persisted: true, autoReply: true };
    } catch (err) {
      this.logger.error("Erro no fluxo de entrada do WhatsApp", err as any);
      return { error: true };
    }
  }

  /**
   * Lead SDR na vez da IA: pediu corretor/simulação/"como funciona" → transfere na hora pro SDR;
   * senão a IA atende com o roteiro da SDR (qualificar e agendar no stand).
   */
  private async responderSdr(conv: { id: string; leadId?: string | null }, instanceName: string | undefined, remoteJidFull: string, audio: boolean, textoCliente: string) {
    if (pedeEspecialista(textoCliente)) {
      await this.leadQueue.liberarSdrAgora(conv.id).catch(() => null);
      await this.enviarResposta(conv.id, instanceName, remoteJidFull, "Perfeito! 😊 Já estou te passando agora para um dos nossos especialistas — ele vai te chamar aqui em instantes.").catch(() => null);
      this.logger.log(`SDR: cliente da conversa ${conv.id} pediu especialista → transferido.`);
      return { persisted: true, autoReply: true, central: true, transferido: true };
    }
    return this.responderForaDoPlantao(conv, instanceName, remoteJidFull, audio, promptSdr((await this.settings.get()).marcaNome));
  }

  /**
   * IA atende o lead de anúncio FORA do plantão: responde, qualifica e, se o cliente
   * confirmou dia/horário, grava a visita na Agenda (vai pro corretor quando o turno abrir).
   */
  /** Rodrigo 07/12: "se preencheu o formulário, não pergunta novamente" — respostas do form vão pra IA. */
  private async jaRespondeuNoFormulario(leadId?: string | null): Promise<string> {
    const doForm = leadId ? await this.conversations.respostasDoFormulario(leadId).catch(() => [] as string[]) : [];
    return doForm.length
      ? `=== O CLIENTE JÁ RESPONDEU NO FORMULÁRIO DO ANÚNCIO — NÃO PERGUNTE ISSO DE NOVO ===\n${doForm.map((l) => `- ${l}`).join("\n")}\nUse essas respostas (comente com naturalidade) e siga pra próxima pergunta que ainda falta ou pra visita.`
      : "";
  }

  private async responderForaDoPlantao(
    conv: { id: string; leadId?: string | null },
    instanceName: string | undefined,
    remoteJidFull: string,
    clienteMandouAudio = false,
    instrucao?: string
  ) {
    const settings = await this.settings.get();
    if (!settings.aiAutoReply || settings.whatsappPausado) return { persisted: true, autoReply: false, central: true };

    const history = await this.conversations.getHistoryForAi(conv.id);
    const semEmail = conv.leadId ? !(await this.conversations.leadTemEmail(conv.leadId)) : false;
    const jaRespondeu = await this.jaRespondeuNoFormulario(conv.leadId);
    let reply: string;
    try {
      reply = paraWhatsapp(
        await this.ai.generateReply(
          history,
          undefined,
          [
            instrucao ?? promptForaDoPlantao((settings as any).marcaNome),
            await this.extraEmpreendimentos(conv.leadId),
            jaRespondeu,
            semEmail ? PROMPT_PEDIR_EMAIL : "",
            clienteMandouAudio ? PROMPT_RESPOSTA_FALADA : "",
          ]
            .filter(Boolean)
            .join("\n\n"),
          await this.knowledge.propertyIdDoLead(conv.leadId).catch(() => null)
        )
      );
    } catch (err) {
      this.logger.warn(`IA (fora do plantão) não respondeu: ${(err as Error).message}`);
      return { persisted: true, autoReply: false, central: true };
    }
    // A IA pode pedir fotos com [FOTOS: X]: tira a tag do texto e envia depois.
    const { texto: textoIa, pedidos: fotosPedidas } = this.separarFotos(reply);
    reply = textoIa;
    if (!reply && !fotosPedidas.length) return { persisted: true, autoReply: false, central: true };

    if (reply) await this.enviarResposta(conv.id, instanceName, remoteJidFull, reply);
    await this.enviarFotos(conv.id, instanceName, remoteJidFull, fotosPedidas);

    // Em segundo plano: visita combinada → Agenda (o score é agendado na entrada). Falha em silêncio.
    if (conv.leadId) {
      const leadId = conv.leadId;
      const texto = [...history, { role: "assistant", content: reply }].map((m) => `${m.role}: ${m.content}`).join("\n");
      this.ai
        .extrairVisita(texto)
        .then(async (v) => {
          if (!v.confirmada || !v.dataHora) return;
          // dataHora vem no horário de Brasília (UTC-3, sem horário de verão).
          const quando = new Date(`${v.dataHora.slice(0, 16)}:00-03:00`);
          await this.leadQueue.agendarVisitaIA(leadId, quando, v.local);
        })
        .catch((err) => this.logger.warn(`Falha ao extrair visita: ${(err as Error).message}`));
    }
    return { persisted: true, autoReply: true, central: true, foraDoPlantao: true };
  }

  /**
   * Avisa o cliente (do número CENTRAL) que será atendido por um especialista — o
   * corretor do rodízio da fila — citando o nome. Fora de plantão (sem especialista
   * ainda) manda um aviso genérico. Essa é a ÚNICA resposta automática do central:
   * a IA não conversa com lead de anúncio. Registra a mensagem no histórico.
   */
  private async avisarEspecialista(
    conv: { id: string },
    instanceName: string | undefined,
    remoteJidFull: string,
    assignedToId?: string | null
  ) {
    let nome = "um especialista";
    if (assignedToId) {
      const esp = await this.users.findOne(assignedToId).catch(() => null);
      if (esp?.name) nome = nomeCurto(esp.name);
    }
    const msg = assignedToId
      ? `Olá! 👋 Recebemos seu contato e você será atendido pelo nosso especialista *${nome}*, que já vai falar com você. 🏡`
      : `Olá! 👋 Recebemos seu contato. Em breve um dos nossos especialistas vai falar com você. 🏡`;
    try {
      await this.conversations.addMessage(conv.id, msg, "out", false);
      if (instanceName) await this.whatsapp.sendText(instanceName, remoteJidFull, msg);
    } catch (err) {
      this.logger.warn(`Falha ao avisar especialista: ${(err as Error).message}`);
    }
  }

  /**
   * Envio manual (cargo) que também registra na conversa. Responde SEMPRE pelo número
   * dono da conversa (`instanceOwnerId`) — importante quando é um lead da fila no número
   * central. Se for lead de anúncio, a resposta do cargo atribuído marca como atendido.
   */
  /** Pausa entre envios em massa (usada pelo follow-up). */
  pausaEntreDisparos() {
    return this.whatsapp.pausaEntreDisparos();
  }

  async sendManual(senderUserId: string, remoteJid: string, text: string, requester?: User) {
    const conv = await this.conversations.findOrCreateByPhone(remoteJid, senderUserId);
    if (requester) await this.conversations.assertPodeEnviar(conv, requester);
    // Sem dono de instância na conversa: sai pelo número CENTRAL (cargo não tem WhatsApp
    // conectado — antes caía em "user_<corretor>" e a mensagem falhava calada).
    const central = await this.conversations.diretorCentralId();
    let instanceOwner = conv.instanceOwnerId || central || senderUserId;
    // Conversa antiga presa no WhatsApp de um corretor que não está conectado: usa o
    // CENTRAL e grava na conversa (senão toda mensagem dava "instance does not exist").
    if (central && instanceOwner !== central && !(await this.whatsapp.conectado(`user_${instanceOwner}`))) {
      instanceOwner = central;
      await this.conversations.definirInstancia(conv.id, central).catch(() => {});
    }
    const msg = await this.conversations.addMessage(conv.id, text, "out", false, undefined, requester?.id);
    // O que o corretor conversou também conta pro score (ex.: agendou visita).
    if (conv.leadId) this.agendarScore(conv.id, conv.leadId);
    // Mensagem do corretor tira o lead do "Novo Lead" → Primeiro Contato (encerra os 15 min da fila).
    if (conv.leadId) await this.leadQueue.primeiroContatoDoCorretor(conv.leadId).catch(() => false);
    const r = await this.whatsapp.sendText(`user_${instanceOwner}`, remoteJid, text);
    // Guarda o id do WhatsApp pra poder editar depois.
    if (r?.key?.id) await this.conversations.setWaId(msg.id, r.key.id).catch(() => {});
    return r;
  }

  /**
   * Casos antigos de "respondeu NÃO à oferta de sair": confirmar=false só lista;
   * true tira do Kayser One. A 1ª resposta do cliente depois da oferta precisa ser NÃO.
   */
  async limparRecusaram(confirmar: boolean) {
    const vistos = new Set<string>();
    const itens = (await this.conversations.candidatosRecusaram()).filter((c) => {
      if (vistos.has(c.id) || !OFERECEU_SAIR.test(c.nossa || "") || !recusou(c.resposta)) return false;
      vistos.add(c.id);
      return true;
    });
    if (confirmar) for (const c of itens) await this.conversations.removerPorRecusa(c.id, c.leadId);
    return { total: itens.length, removidos: confirmar ? itens.length : 0, itens: itens.slice(0, 300).map((c) => ({ nome: c.nome, status: c.status, resposta: c.resposta })) };
  }

  /** Edita (até 15 min) uma mensagem de texto enviada — corretor ou IA. */
  async editarMensagem(messageId: string, text: string, requester: User) {
    const novo = (text || "").trim();
    if (!novo) throw new BadRequestException("Escreva o texto novo.");
    const { msg, conv } = await this.conversations.mensagemParaEditar(messageId, requester);
    const central = await this.conversations.diretorCentralId();
    const instancia = `user_${conv.instanceOwnerId || central}`;
    const waId = msg.waId || (await this.whatsapp.acharIdEnviada(instancia, conv.remoteJid, msg.content));
    if (!waId) throw new BadRequestException("Não achei essa mensagem no WhatsApp pra editar.");
    await this.whatsapp.editText(instancia, conv.remoteJid, waId, novo);
    if (!msg.waId) await this.conversations.setWaId(msg.id, waId).catch(() => {});
    await this.conversations.marcarEditada(msg.id, novo);
    return { ok: true };
  }

  /**
   * Diretor apaga uma mensagem (09/12). Nossa (enviada) → apaga também no WhatsApp do cliente.
   * Do cliente → o WhatsApp não deixa apagar no celular dele; some só do K1.
   */
  async excluirMensagem(messageId: string) {
    const { msg, conv } = await this.conversations.mensagemComConversa(messageId);
    let noWhatsapp = false;
    if (msg.direction === "out") {
      const central = await this.conversations.diretorCentralId();
      const instancia = `user_${conv.instanceOwnerId || central}`;
      const waId = msg.waId || (msg.content ? await this.whatsapp.acharIdEnviada(instancia, conv.remoteJid, msg.content) : null);
      if (!waId) throw new BadRequestException("Não achei essa mensagem no WhatsApp do cliente — nada foi apagado.");
      try {
        await this.whatsapp.apagarParaTodos(instancia, conv.remoteJid, waId);
      } catch {
        throw new BadRequestException("O WhatsApp não deixou apagar pra todos (mensagem antiga demais?) — nada foi apagado.");
      }
      noWhatsapp = true;
    }
    await this.conversations.excluirMensagem(msg.id);
    return { ok: true, noWhatsapp };
  }

  /**
   * Envio manual de ARQUIVO (imagem, PDF, Excel...) pelo cargo: registra na conversa
   * (a mídia vai pro R2/banco via addMessage) e envia pelo número dono da conversa.
   */
  async sendManualMedia(
    senderUserId: string,
    remoteJid: string,
    file: { base64: string; mimetype: string; fileName: string; caption?: string },
    requester?: User
  ) {
    const conv = await this.conversations.findOrCreateByPhone(remoteJid, senderUserId);
    if (requester) await this.conversations.assertPodeEnviar(conv, requester);
    const instanceOwner = conv.instanceOwnerId || senderUserId;
    const ehImagem = file.mimetype.startsWith("image/");
    // Áudio gravado pelo corretor na tela: vai como MENSAGEM DE VOZ (igual ao WhatsApp).
    const ehAudio = file.mimetype.startsWith("audio/");
    const rotulo = ehAudio ? "🎤 Áudio" : file.caption?.trim() || (ehImagem ? "📷 Imagem" : `📎 ${file.fileName}`);
    // A tela manda data URI ("data:...;base64,XXX"): guarda só o base64 puro.
    const puro = file.base64.includes(",") ? file.base64.split(",")[1] : file.base64;

    await this.conversations.addMessage(conv.id, rotulo, "out", false, {
      mediaType: ehAudio ? "audio" : ehImagem ? "image" : "document",
      mediaMime: file.mimetype.split(";")[0],
      base64: puro,
    }, requester?.id);
    if (conv.leadId) await this.leadQueue.primeiroContatoDoCorretor(conv.leadId).catch(() => false);
    if (ehAudio) return this.whatsapp.sendAudio(`user_${instanceOwner}`, remoteJid, puro);
    return this.whatsapp.sendMedia(`user_${instanceOwner}`, remoteJid, file);
  }

  /**
   * Procura o referral do anúncio "Clique para WhatsApp" em qualquer nível do
   * payload. As chaves (`externalAdReply`, `entryPointConversionSource`) só
   * aparecem em mensagem de anúncio, então buscar em profundidade é seguro —
   * pega o referral onde quer que o Meta/Evolution o aninhe.
   */
  private findAdReferral(
    obj: any,
    depth = 0
  ): {
    externalAdReply?: any;
    entryPointConversionSource?: string;
    entryPointConversionApp?: string;
    ctwaPayload?: string;
  } | null {
    if (!obj || typeof obj !== "object" || depth > 6) return null;
    // Sinais EXCLUSIVOS de anúncio "Clique para WhatsApp" (Baileys/Meta variam o
    // lugar e às vezes só mandam um deles) — qualquer um já confirma que veio de ad.
    if (
      obj.externalAdReply !== undefined ||
      obj.entryPointConversionSource !== undefined ||
      obj.conversionSource !== undefined ||
      obj.ctwaClid !== undefined ||
      obj.conversionData !== undefined
    ) {
      return {
        externalAdReply: obj.externalAdReply,
        entryPointConversionSource: obj.entryPointConversionSource || obj.conversionSource,
        entryPointConversionApp: obj.entryPointConversionApp,
        ctwaPayload: obj.ctwaPayload || obj.ctwaClid,
      };
    }
    for (const k of Object.keys(obj)) {
      const found = this.findAdReferral(obj[k], depth + 1);
      if (found) return found;
    }
    return null;
  }

  /** Extrai os campos relevantes do payload da Evolution API (evento messages.upsert). */
  private parseEvolutionMessage(payload: any): {
    remoteJid: string;
    remoteJidFull: string;
    isGroup: boolean;
    text: string;
    mediaType: string | null;
    fromMe: boolean;
    pushName: string;
    instanceName?: string;
    ad?: { platform: "facebook" | "instagram" | "tiktok"; campaign?: string; texto?: string; preview?: string };
  } | null {
    const data = payload?.data ?? payload;
    const instanceName = payload?.instance || payload?.instanceName;
    const msg = Array.isArray(data) ? data[0] : data;
    if (!msg) return null;

    const key = msg.key ?? {};
    const remoteJidRaw: string = key.remoteJid || msg.remoteJid || "";
    if (!remoteJidRaw) return null;

    const message = msg.message ?? {};
    let text = message.conversation || message.extendedTextMessage?.text || "";
    let mediaType: string | null = null;

    // Anúncio "Clique para WhatsApp": o Meta manda o referral do anúncio no
    // payload, mas o LUGAR varia (contextInfo do extendedTextMessage, de uma
    // imageMessage, aninhado etc). Em vez de checar caminhos fixos, procuramos o
    // referral em QUALQUER profundidade — as chaves são exclusivas de anúncio,
    // então não há falso-positivo.
    const ref = this.findAdReferral(msg);
    let ad: { platform: "facebook" | "instagram" | "tiktok"; campaign?: string; texto?: string; preview?: string } | undefined;
    if (ref) {
      const ext = ref.externalAdReply || {};
      // Diagnóstico do cartão do anúncio: só as CHAVES (nunca o conteúdo).
      this.logger.log(`Anúncio: externalAdReply=[${Object.keys(ext).join(",")}]`);
      const hay = `${ref.entryPointConversionApp || ""} ${ext.sourceApp || ""} ${
        ext.sourceType || ""
      } ${ext.sourceUrl || ""}`.toLowerCase();
      const platform = hay.includes("insta") ? "instagram" : hay.includes("tiktok") ? "tiktok" : "facebook";
      ad = {
        platform,
        // Só texto de verdade: o ctwaPayload às vezes vem em BYTES ({"0":65,...}) e virava "campanha" gigante (29/11).
        campaign: textoCurto(ext.title) || textoCurto(ext.sourceId) || textoCurto(ref.ctwaPayload),
        // Texto do anúncio (legenda/descrição): ajuda a saber de qual empreendimento é.
        texto: textoCurto(ext.body, 1000) || textoCurto(ext.description, 1000),
        preview: cartaoDoAnuncio(ext, platform),
      };
    } else {
      // Diagnóstico: mensagem NÃO reconhecida como anúncio. Loga só as CHAVES
      // (nunca o conteúdo) pra identificar formato novo. Nível `log` de propósito.
      this.logger.log(`Inbound sem anúncio. message=[${Object.keys(message).join(",")}]`);
    }

    // Mídia: quando não há texto, mostra um marcador para o atendente saber o que chegou.
    if (!text) {
      if (message.imageMessage) {
        mediaType = "image";
        text = message.imageMessage.caption || "📷 Imagem";
      } else if (message.audioMessage) {
        mediaType = "audio";
        text = message.audioMessage.ptt ? "🎤 Áudio (mensagem de voz)" : "🎵 Áudio";
      } else if (message.videoMessage) {
        mediaType = "video";
        text = message.videoMessage.caption || "🎥 Vídeo";
      } else if (message.documentMessage) {
        mediaType = "document";
        text = `📎 ${message.documentMessage.fileName || "Documento"}`;
      } else if (message.stickerMessage) {
        mediaType = "sticker";
        text = "🩹 Figurinha";
      } else if (message.locationMessage) {
        mediaType = "location";
        text = "📍 Localização";
      } else if (message.contactMessage || message.contactsArrayMessage) {
        mediaType = "contact";
        text = "👤 Contato compartilhado";
      }
    }

    return {
      remoteJid: remoteJidRaw.split("@")[0],
      remoteJidFull: remoteJidRaw,
      isGroup: remoteJidRaw.includes("@g.us"),
      text,
      mediaType,
      fromMe: !!key.fromMe,
      pushName: msg.pushName || "",
      instanceName,
      ad,
    };
  }
}
