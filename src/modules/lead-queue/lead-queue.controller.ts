import { Body, Controller, Get, Param, Post, Put, UseGuards, Request } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { ArrayMaxSize, IsArray, IsBoolean, IsInt, IsISO8601, IsOptional, IsString, Min } from "class-validator";
import { LeadQueueService } from "./lead-queue.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { DiretorGuard } from "../auth/guards/diretor.guard";

class UpdateQueueDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsInt() @Min(1) slaMinutes?: number;
  @IsOptional() @IsArray() @IsString({ each: true }) memberIds?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(16) @IsString({ each: true }) swatMemberIds?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(16) @IsString({ each: true }) sdrMemberIds?: string[];
}

class IdsSdrDto {
  @IsArray() @ArrayMaxSize(500) @IsString({ each: true }) ids!: string[];
}

class FilaNormalDto {
  // Opcional: devolve pra este corretor (ex.: o que já atendia o lead).
  @IsOptional() @IsString() corretorId?: string;
}

class DistribuirDto {
  // true = fila SWAT (só os SWAT de plantão); vazio = fila normal.
  @IsOptional() @IsBoolean() swat?: boolean;
  // true = fila SDR (só os SDR de plantão).
  @IsOptional() @IsBoolean() sdr?: boolean;
}

class AgendarDto {
  // Horário futuro em ISO (o front manda o datetime-local convertido pra ISO).
  @IsISO8601() quando!: string;
}

@ApiTags("Fila de Leads")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller("lead-queue")
export class LeadQueueController {
  constructor(private readonly queue: LeadQueueService) {}

  @Get("settings")
  @ApiOperation({ summary: "Configuração atual da fila" })
  getSettings() {
    return this.queue.getSettings();
  }

  @Put("settings")
  @UseGuards(DiretorGuard)
  @ApiOperation({ summary: "Atualizar a fila (somente Diretor)" })
  update(@Body() dto: UpdateQueueDto) {
    return this.queue.updateSettings(dto);
  }

  @Get("board")
  @UseGuards(DiretorGuard)
  @ApiOperation({ summary: "Painel do dia (somente Diretor)" })
  board() {
    return this.queue.getBoard();
  }

  @Get("pendentes")
  @ApiOperation({ summary: "Atribuições pendentes (leadId + prazo) para o relógio no card" })
  pendentes() {
    return this.queue.getPendentes();
  }

  @Get("meus")
  @ApiOperation({ summary: "Leads da fila esperando eu atender (aviso na tela)" })
  meus(@Request() req: any) {
    return this.queue.getMeusPendentes(req.user.id);
  }

  @Get("ordem")
  @ApiOperation({ summary: "Ordem da fila agora (todos os cargos VEEM, só leitura)" })
  ordem(@Request() req: any) {
    return this.queue.getOrdem(req.user);
  }

  @Post("testar-email")
  @UseGuards(DiretorGuard)
  @ApiOperation({ summary: "Testa o disparo de e-mail de novo lead (envia pro Diretor)" })
  testarEmail(@Request() req: any) {
    return this.queue.testarEmail(req.user);
  }

  @Post("distribuir/:leadId")
  @UseGuards(DiretorGuard)
  @ApiOperation({ summary: "Joga um lead manual no rodízio de plantão — fila normal ou SWAT (somente Diretor)" })
  distribuir(@Param("leadId") leadId: string, @Body() dto: DistribuirDto) {
    return this.queue.distribuirLeadManual(leadId, dto?.swat === true, dto?.sdr === true);
  }

  @Post("fila-normal/:leadId")
  @UseGuards(DiretorGuard)
  @ApiOperation({ summary: "Tira o lead da SDR/SWAT e joga na fila normal do plantão (somente Diretor)" })
  filaNormal(@Param("leadId") leadId: string, @Body() dto: FilaNormalDto) {
    return this.queue.moverParaFilaNormal(leadId, dto?.corretorId);
  }

  @Post("planilha/:importId/sdr")
  @UseGuards(DiretorGuard)
  @ApiOperation({ summary: "Manda a planilha (leads ainda com o Diretor, em Novo Lead) pra Fila SDR (somente Diretor)" })
  planilhaSdr(@Param("importId") importId: string) {
    return this.queue.planilhaParaSdr(importId);
  }

  @Post("sdr")
  @UseGuards(DiretorGuard)
  @ApiOperation({ summary: "Manda leads escolhidos (ex.: planilha antiga do Corujão) pra Fila SDR (somente Diretor)" })
  leadsSdr(@Body() dto: IdsSdrDto) {
    return this.queue.leadsParaSdr(dto.ids);
  }

  @Post("agendar/:leadId")
  @UseGuards(DiretorGuard)
  @ApiOperation({ summary: "Agenda um lead pra cair no rodízio num horário futuro (somente Diretor)" })
  agendar(@Param("leadId") leadId: string, @Body() dto: AgendarDto) {
    return this.queue.agendarLead(leadId, new Date(dto.quando));
  }
}
