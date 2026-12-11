import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
  Request,
  Res,
  UploadedFile,
  UseInterceptors,
} from "@nestjs/common";
import { Response } from "express";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { LeadsService } from "./leads.service";
import { CreateLeadDto } from "./dto/create-lead.dto";
import { UpdateLeadDto } from "./dto/update-lead.dto";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles } from "../../common/decorators/roles.decorator";
import { UserRole } from "../users/user.entity";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsOptional, IsString } from "class-validator";

class RecuperarLeadDto {
  @IsString() busca: string;
}

class DestinoPlanilhaDto {
  @IsIn(["nenhuma", "equipe", "sdr", "swat"]) destino: "nenhuma" | "equipe" | "sdr" | "swat";
}

class TransferirLeadsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsString({ each: true }) leadIds: string[];
  @IsString() responsavelId: string;
}

class IdsSemZapDto {
  @IsOptional() @IsArray() @IsString({ each: true }) ids?: string[];
}

@ApiTags("Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller("leads")
export class LeadsController {
  constructor(private readonly leadsService: LeadsService) {}

  @Get()
  @ApiOperation({ summary: "Listar leads com filtros" })
  findAll(
    @Query("status") status?: string,
    @Query("responsavelId") responsavelId?: string,
    @Query("search") search?: string,
    @Query("page") page?: number,
    @Query("limit") limit?: number,
    @Request() req?: any,
    @Query("equipeDe") equipeDe?: string
  ) {
    // Teto de 500 por página na API (o front pede até 50): ninguém puxa a base inteira de uma vez.
    const porPagina = Math.min(500, Number(limit) || 50);
    return this.leadsService.findAll({ status, responsavelId, equipeDe, search, page, limit: porPagina, user: req.user });
  }

  @Get("sem-whatsapp")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Andamento e prévia dos leads sem WhatsApp — só o Diretor" })
  semWhatsapp() {
    return this.leadsService.statusSemWhatsapp();
  }

  @Get("acentos")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Prévia dos nomes com acento quebrado (HÃ©lia → Hélia) — não altera nada" })
  acentos() {
    return this.leadsService.acentosQuebrados(false);
  }

  @Post("acentos/corrigir")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Corrige os nomes com acento quebrado — só o Diretor" })
  corrigirAcentos() {
    return this.leadsService.acentosQuebrados(true);
  }

  @Post("sem-whatsapp/verificar")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Começa a verificar quais leads não têm WhatsApp (não apaga nada)" })
  verificarSemWhatsapp() {
    return this.leadsService.verificarSemWhatsapp();
  }

  @Post("sem-whatsapp/limpar")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Remove do Kayser os leads sem WhatsApp da prévia — só o Diretor" })
  limparSemWhatsapp(@Body() dto: IdsSemZapDto) {
    return this.leadsService.limparSemWhatsapp(dto?.ids);
  }

  @Get(":id")
  @ApiOperation({ summary: "Buscar lead por ID (escopo por equipe)" })
  findOne(@Param("id") id: string, @Request() req: any) {
    return this.leadsService.findOne(id, req.user);
  }

  @Get(":id/history")
  @ApiOperation({ summary: "Histórico/timeline do lead (escopo por equipe)" })
  history(@Param("id") id: string, @Request() req: any) {
    return this.leadsService.findHistory(id, req.user);
  }

  @Delete(":id/history")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Limpar todo o histórico do lead — só o Diretor" })
  clearHistory(@Param("id") id: string, @Request() req: any) {
    return this.leadsService.removeHistory(id, req.user);
  }

  @Delete(":id/history/:historyId")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Apagar um item do histórico do lead — só o Diretor" })
  removeHistoryItem(@Param("id") id: string, @Param("historyId") historyId: string, @Request() req: any) {
    return this.leadsService.removeHistory(id, req.user, historyId);
  }

  @Post()
  @ApiOperation({ summary: "Criar novo lead" })
  create(@Body() dto: CreateLeadDto, @Request() req: any) {
    return this.leadsService.create(dto, req.user);
  }

  @Post("transferir")
  @ApiOperation({ summary: "Transferir vários leads de uma vez (Diretor: qualquer um; gestor: dentro do time; corretor: não)" })
  transferir(@Body() dto: TransferirLeadsDto, @Request() req: any) {
    return this.leadsService.transferirEmMassa(dto.leadIds, dto.responsavelId, req.user);
  }

  @Put(":id")
  @ApiOperation({ summary: "Atualizar lead (escopo por equipe)" })
  update(@Param("id") id: string, @Body() dto: UpdateLeadDto, @Request() req: any) {
    return this.leadsService.update(id, dto, req.user);
  }

  @Put(":id/status")
  @ApiOperation({ summary: "Mover lead no Kanban" })
  updateStatus(
    @Param("id") id: string,
    @Body() body: { status: string; order?: number; motivo?: string },
    @Request() req: any
  ) {
    return this.leadsService.updateStatus(id, body.status, body.order, req.user, body.motivo);
  }

  @Delete(":id")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Excluir lead — só o Diretor" })
  remove(@Param("id") id: string, @Request() req: any) {
    return this.leadsService.remove(id, req.user);
  }

  @Post("import/excel")
  @ApiOperation({ summary: "Importar leads via Excel" })
  // Até 10 MB (planilha de lead não passa disso; evita travar o servidor).
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: 10 * 1024 * 1024 } }))
  importExcel(
    @UploadedFile() file: Express.Multer.File,
    @Body("time") time: string,
    @Body("status") status: string,
    @Body("lotes") lotes: string,
    @Request() req: any,
    @Body("filaEquipe") filaEquipe?: string
  ) {
    return this.leadsService.importFromExcel(file, req.user, time, status, lotes, filaEquipe === "1");
  }

  @Get("import/lista")
  @ApiOperation({ summary: "Planilhas importadas (Diretor: todas; cargos: as suas)" })
  listarImportacoes(@Request() req: any) {
    return this.leadsService.listarImportacoes(req.user);
  }

  @Post("import/:importId/fila-equipe")
  @ApiOperation({ summary: "Mandar uma planilha já subida para a Fila da Equipe de quem subiu" })
  mandarImportacaoParaFila(@Param("importId", ParseUUIDPipe) importId: string, @Request() req: any) {
    return this.leadsService.mandarImportacaoParaFila(importId, req.user);
  }

  @Post("recuperar")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Recupera lead excluído por engano (pela conversa que ficou) — só Diretor" })
  recuperar(@Body() dto: RecuperarLeadDto, @Request() req: any) {
    return this.leadsService.recuperarExcluido(dto.busca, req.user);
  }

  @Post("import/:importId/destino")
  @ApiOperation({ summary: "Chave da planilha: nenhuma fila, Fila da Equipe ou Fila SDR (Diretor)" })
  destinoImportacao(@Param("importId", ParseUUIDPipe) importId: string, @Body() dto: DestinoPlanilhaDto, @Request() req: any) {
    return this.leadsService.destinoImportacao(importId, dto.destino, req.user);
  }

  @Delete("import/:importId")
  @ApiOperation({ summary: "Apagar todos os leads de uma planilha importada" })
  apagarImportacao(@Param("importId", ParseUUIDPipe) importId: string, @Request() req: any) {
    return this.leadsService.apagarImportacao(importId, req.user);
  }

  @Get("export/excel")
  @ApiOperation({ summary: "Exportar leads para Excel" })
  async exportExcel(@Request() req: any, @Res() res: Response) {
    const buf = await this.leadsService.exportToExcel(req.user);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="leads-kayser-one.xlsx"');
    res.send(buf);
  }
}
