import { Controller, Get, Post, Body, Param, UseGuards, Request } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { IsArray, IsOptional, IsString, MaxLength } from "class-validator";
import { AiService } from "./ai.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles } from "../../common/decorators/roles.decorator";
import { UserRole } from "../users/user.entity";

class ChatDto {
  @IsArray()
  messages: { role: "user" | "assistant"; content: string }[];
}

class TraduzirDto {
  @IsString()
  @MaxLength(4000)
  texto: string;

  /** Mensagem do cliente: traduz PARA o idioma dela. Sem isso, traduz para português. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  exemplo?: string;
}

@ApiTags("IA")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller("ai")
export class AiController {
  constructor(private readonly aiService: AiService) {}

  @Post("chat")
  @ApiOperation({ summary: "Chat com a K1 AI (usa a IA do usuário logado)" })
  // req.user não carrega mais a aiApiKey (select:false) — busca a config pelo id.
  async chat(@Body() dto: ChatDto, @Request() req: any) {
    return this.aiService.chat(dto.messages, await this.aiService.getUserAiConfig(req.user.id));
  }

  @Post("traduzir")
  @ApiOperation({ summary: "Tradutor das conversas (qualquer idioma ↔ português)" })
  async traduzir(@Body() dto: TraduzirDto) {
    return { texto: await this.aiService.traduzir(dto.texto, dto.exemplo) };
  }

  @Get("diagnostico-audio")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Diagnóstico da transcrição de áudio (só Diretor)" })
  diagnosticoAudio() {
    return this.aiService.diagnosticoAudio();
  }

  // Só Diretor: a rota grava renda/e-mail/nome no lead a partir de texto do body e não
  // checava o escopo (qualquer corretor mexia em lead de outra equipe). O fluxo normal
  // chama o service por dentro; o front não usa esta rota.
  @Post("qualify/:leadId")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Qualificar lead automaticamente com IA (só Diretor)" })
  async qualify(
    @Param("leadId") leadId: string,
    @Body() body: { conversation: string },
    @Request() req: any
  ) {
    return this.aiService.qualifyLead(
      leadId,
      body.conversation,
      await this.aiService.getUserAiConfig(req.user.id)
    );
  }
}
