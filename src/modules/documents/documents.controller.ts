import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  UseGuards,
  Request,
  UploadedFile,
  UseInterceptors,
  Res,
  Query,
  Delete,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ConfigService } from "@nestjs/config";
import { ApiTags, ApiOperation, ApiBearerAuth } from "@nestjs/swagger";
import { Response } from "express";
import { IsBoolean, IsOptional, IsString } from "class-validator";
import { DocumentsService } from "./documents.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles } from "../../common/decorators/roles.decorator";
import { UserRole } from "../users/user.entity";

class CreateRequestDto {
  @IsOptional() @IsString() leadId?: string;
  @IsOptional() @IsString() conversationId?: string;
  @IsString() clientName: string;
  @IsOptional() @IsString() clientPhone?: string;
  @IsOptional() @IsString() fase?: string;
  @IsOptional() @IsString() perfil?: string;
  @IsOptional() @IsString() estadoCivil?: string;
  @IsOptional() @IsBoolean() declaraIR?: boolean;
}

class TipoDto {
  @IsOptional() @IsString() tipo?: string;
}

@ApiTags("Documentos")
@Controller()
export class DocumentsController {
  constructor(
    private readonly service: DocumentsService,
    private readonly config: ConfigService
  ) {}

  // ---------------- Gestor (autenticado) ----------------

  @Post("documents/request")
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: "Gerar link de coleta de documentos" })
  async createRequest(@Body() dto: CreateRequestDto, @Request() req: any) {
    const created = await this.service.createRequest(dto, req.user.id);
    const base = this.config.get<string>("FRONTEND_URL", "");
    return { token: created.token, link: `${base}/docs/${created.token}` };
  }

  @Get("documents/conversation/:id")
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: "Solicitações/progresso de documentos de uma conversa" })
  findByConversation(@Param("id") id: string, @Request() req: any) {
    return this.service.findByConversation(id, req.user);
  }

  @Get("documents/request/:id/files")
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: "Arquivos recebidos de uma solicitação" })
  listFiles(@Param("id") id: string, @Request() req: any) {
    return this.service.listFiles(id, req.user);
  }

  @Get("documents/file/:docId")
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: "Baixar um documento" })
  async download(@Param("docId") docId: string, @Res() res: Response, @Request() req: any) {
    const f = await this.service.getFile(docId, req.user);
    res.setHeader("Content-Type", f.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${f.filename}"`);
    res.send(f.buffer);
  }

  // ---------------- Aba Documentos (08/12) ----------------

  @Get("documents/pastas")
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: "Pastas de documentos por cliente (busca, corretor, mes=AAAA-MM, ordem=nome|recente)" })
  pastas(
    @Request() req: any,
    @Query("busca") busca?: string,
    @Query("corretor") corretor?: string,
    @Query("mes") mes?: string,
    @Query("ordem") ordem?: string,
  ) {
    return this.service.listarPastas(req.user, { busca, corretor, mes, ordem });
  }

  @Get("documents/pasta/:chave")
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: "Arquivos da pasta de um cliente (chave = leadId)" })
  pasta(@Param("chave") chave: string, @Request() req: any) {
    return this.service.abrirPasta(chave, req.user);
  }

  @Post("documents/lead/:leadId/upload")
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 20 * 1024 * 1024 } }))
  @ApiOperation({ summary: "Corretor envia um documento para a pasta do cliente" })
  enviarParaLead(
    @Param("leadId") leadId: string,
    @Body("tipo") tipo: string,
    @UploadedFile() file: Express.Multer.File,
    @Request() req: any,
  ) {
    return this.service.enviarParaLead(leadId, tipo, file, req.user);
  }

  @Post("documents/da-mensagem/:messageId")
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: "Salva o arquivo/foto de uma mensagem do WhatsApp na pasta do cliente" })
  daMensagem(@Param("messageId") messageId: string, @Body() dto: TipoDto, @Request() req: any) {
    return this.service.salvarDaMensagem(messageId, dto?.tipo || "outro", req.user);
  }

  @Delete("documents/pasta/:chave")
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Excluir a pasta inteira de um cliente (só Diretor)" })
  excluirPasta(@Param("chave") chave: string) {
    return this.service.excluirPasta(chave);
  }

  @Delete("documents/file/:docId")
  @ApiBearerAuth()
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Excluir um documento (só Diretor)" })
  excluir(@Param("docId") docId: string) {
    return this.service.excluirArquivo(docId);
  }

  // ---------------- Organização do R2 (autenticada) ----------------

  @Post("documents/migrate-r2")
  @ApiBearerAuth()
  // Só Diretor: varre e regrava todos os arquivos do R2 (pesado) — qualquer login disparava.
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Organizar documentos no R2 em pastas amigáveis (idempotente)" })
  migrateR2() {
    return this.service.organizeR2();
  }

  // ---------------- Público (cliente, sem login) ----------------

  @Get("docs/:token")
  @ApiOperation({ summary: "Checklist público do link de documentos" })
  getPublic(@Param("token") token: string) {
    return this.service.getByToken(token);
  }

  @Post("docs/:token/upload")
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 20 * 1024 * 1024 } }))
  @ApiOperation({ summary: "Upload público de um documento" })
  uploadPublic(
    @Param("token") token: string,
    @Body("tipo") tipo: string,
    @UploadedFile() file: Express.Multer.File
  ) {
    return this.service.upload(token, tipo, file);
  }
}
