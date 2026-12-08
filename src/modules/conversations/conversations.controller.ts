import { Controller, Get, Patch, Post, Body, Param, UseGuards, Request, Res, Query } from "@nestjs/common";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles } from "../../common/decorators/roles.decorator";
import { UserRole } from "../users/user.entity";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { Response } from "express";
import { ConversationsService } from "./conversations.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";

@ApiTags("Conversas")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller("conversations")
export class ConversationsController {
  constructor(private readonly conversationsService: ConversationsService) {}

  @Get()
  @ApiOperation({ summary: "Listar conversas (por hierarquia)" })
  list(@Request() req: any, @Query("busca") busca?: string, @Query("limite") limite?: string) {
    return this.conversationsService.list(req.user, busca, Number(limite) || 300);
  }

  @Get("contagem")
  @ApiOperation({ summary: "Total de conversas do escopo (sinal leve p/ o alerta sonoro)" })
  contagem(@Request() req: any) {
    return this.conversationsService.contarConversas(req.user);
  }

  @Get("respostas")
  @ApiOperation({ summary: "Conversas minhas com resposta do cliente não lida (aviso pro corretor)" })
  respostas(@Request() req: any) {
    return this.conversationsService.respostasPendentes(req.user);
  }

  @Get("links-anuncio")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Conversas cujo cliente mandou link de Facebook/Instagram (prévia da limpeza)" })
  linksAnuncio() {
    return this.conversationsService.limparLinksAnuncio(false);
  }

  @Post("links-anuncio/limpar")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Tira do CRM quem mandou link de Facebook/Instagram (exceto quem está negociando)" })
  limparLinksAnuncio() {
    return this.conversationsService.limparLinksAnuncio(true);
  }

  @Post("restaurar-nao-lidas")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Devolve o 'não lida' das conversas recentes em que o cliente espera resposta" })
  restaurarNaoLidas() {
    return this.conversationsService.restaurarNaoLidas();
  }

  @Post("iniciar")
  @ApiOperation({ summary: "Iniciar conversa pelo lead (cria se não existe) — o corretor manda a 1ª mensagem" })
  iniciar(@Body() body: { leadId: string }, @Request() req: any) {
    return this.conversationsService.iniciarPorLead(String(body?.leadId ?? ""), req.user);
  }

  @Get(":id/messages")
  @ApiOperation({ summary: "Mensagens de uma conversa" })
  messages(@Param("id") id: string, @Request() req: any) {
    return this.conversationsService.getMessages(id, req.user);
  }

  @Patch(":id/assign")
  @ApiOperation({ summary: "Atribuir/trocar o atendente da conversa (userId null p/ remover)" })
  assign(@Param("id") id: string, @Body() body: { userId: string | null }, @Request() req: any) {
    return this.conversationsService.assign(id, body?.userId ?? null, req.user);
  }

  @Patch(":id/etiquetas")
  @ApiOperation({ summary: "Definir as etiquetas da conversa (integra Kanban + Agenda)" })
  etiquetas(@Param("id") id: string, @Body() body: { etiquetas: string[] }, @Request() req: any) {
    return this.conversationsService.setEtiquetas(id, body?.etiquetas ?? [], req.user);
  }

  @Patch(":id/nao-lead")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR, UserRole.SUPERINTENDENTE, UserRole.GERENTE_GERAL, UserRole.GERENTE)
  @ApiOperation({ summary: 'Marcar a conversa como "não é lead" (contato pessoal — remove do CRM e não volta)' })
  naoLead(@Param("id") id: string, @Request() req: any) {
    return this.conversationsService.marcarNaoLead(id, req.user);
  }
}

/**
 * Serve a mídia das mensagens. Requer JWT no header (o front baixa com o cabeçalho e mostra como blob
 * dentro de <img>/<audio>) e valida o escopo por equipe no service.
 */
@ApiTags("Conversas")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller("conversations")
export class ConversationsMediaController {
  constructor(private readonly conversationsService: ConversationsService) {}

  @Get("media/:messageId")
  @ApiOperation({ summary: "Baixar/exibir a mídia de uma mensagem" })
  async media(@Param("messageId") messageId: string, @Res() res: Response, @Request() req: any) {
    const f = await this.conversationsService.getMessageMedia(messageId, req.user);
    res.setHeader("Content-Type", f.contentType);
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.send(f.buffer);
  }
}
