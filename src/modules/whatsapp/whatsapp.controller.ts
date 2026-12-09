import { Controller, Get, Post, Delete, Body, Param, UseGuards, Request } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { WhatsappService } from "./whatsapp.service";
import { WhatsappFlowService } from "./whatsapp-flow.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles } from "../../common/decorators/roles.decorator";
import { UserRole } from "../users/user.entity";

@ApiTags("WhatsApp")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller("whatsapp")
export class WhatsappController {
  constructor(
    private readonly whatsappService: WhatsappService,
    private readonly flowService: WhatsappFlowService
  ) {}

  @Get("instances")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR) // lista de todos os números: só Diretor (auditoria 19/10)
  @ApiOperation({ summary: "Listar sessões WhatsApp ativas" })
  listInstances() {
    return this.whatsappService.listInstances();
  }

  @Post("instance")
  @ApiOperation({ summary: "Criar sessão WhatsApp para um usuário" })
  createInstance(@Request() req: any) {
    return this.whatsappService.createInstance(`user_${req.user.id}`);
  }

  @Get("instance/qr")
  @ApiOperation({ summary: "Obter QR Code para conectar WhatsApp" })
  getQr(@Request() req: any) {
    return this.whatsappService.getQrCode(`user_${req.user.id}`);
  }

  @Get("instance/status")
  @ApiOperation({ summary: "Status da sessão WhatsApp" })
  getStatus(@Request() req: any) {
    return this.whatsappService.getInstanceStatus(`user_${req.user.id}`);
  }

  @Post("send")
  @ApiOperation({ summary: "Enviar mensagem de texto (registra na conversa)" })
  sendMessage(
    @Body() body: { to: string; text: string },
    @Request() req: any
  ) {
    return this.flowService.sendManual(req.user.id, body.to, body.text, req.user);
  }

  @Post("recusaram")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Quem respondeu NÃO à oferta de sair (confirmar=true tira do Kayser One)" })
  recusaram(@Body() body: { confirmar?: boolean }) {
    return this.flowService.limparRecusaram(body?.confirmar === true);
  }

  @Post("edit")
  @ApiOperation({ summary: "Editar mensagem de texto enviada (até 15 min)" })
  editMessage(@Body() body: { messageId: string; text: string }, @Request() req: any) {
    return this.flowService.editarMensagem(String(body?.messageId ?? ""), String(body?.text ?? ""), req.user);
  }

  @Post("apagar-mensagem")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Diretor apaga mensagem (nossa: pra todos, inclusive o cliente; do cliente: só do K1)" })
  apagarMensagem(@Body() body: { messageId: string }) {
    return this.flowService.excluirMensagem(String(body?.messageId ?? ""));
  }

  @Post("send-media")
  @ApiOperation({ summary: "Enviar arquivo/imagem (registra na conversa)" })
  sendMediaMessage(
    @Body()
    body: { to: string; base64: string; mimetype: string; fileName: string; caption?: string },
    @Request() req: any
  ) {
    return this.flowService.sendManualMedia(req.user.id, body.to, {
      base64: body.base64,
      mimetype: body.mimetype,
      fileName: body.fileName,
      caption: body.caption,
    }, req.user);
  }

  @Delete("instance")
  @ApiOperation({ summary: "Desconectar sessão WhatsApp" })
  deleteInstance(@Request() req: any) {
    return this.whatsappService.deleteInstance(`user_${req.user.id}`);
  }
}
