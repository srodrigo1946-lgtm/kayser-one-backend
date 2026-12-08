import { Controller, Get, Post, Body, Param, Query, UseGuards, Request, Res, NotFoundException } from "@nestjs/common";
import { Response } from "express";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { IsArray, IsEmail, IsOptional, IsString } from "class-validator";
import { DashboardService } from "./dashboard.service";
import { RelatorioGerentesService, semanaAnterior } from "./relatorio-gerentes.service";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles } from "../../common/decorators/roles.decorator";
import { UserRole } from "../users/user.entity";

class EnviarRelatorioDto {
  @IsOptional() @IsArray() @IsString({ each: true }) ids?: string[];
  @IsOptional() @IsEmail() para?: string;
}

@ApiTags("Dashboard")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller("dashboard")
export class DashboardController {
  constructor(
    private readonly dashboardService: DashboardService,
    private readonly relatorio: RelatorioGerentesService
  ) {}

  @Get("relatorio-gerentes")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Gerentes que recebem o relatório semanal do time — só Diretor" })
  async relatorioGerentes() {
    const gs = await this.relatorio.gerentes();
    return { semana: semanaAnterior(), gerentes: gs.map((g) => ({ id: g.id, nome: g.nome, email: g.email, corretores: g.corretores.length })) };
  }

  @Get("relatorio-gerentes/:id/:tipo")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Baixa o PDF ou o Excel do relatório de um gerente (tipo=pdf|xlsx) — só Diretor" })
  async relatorioArquivo(@Param("id") id: string, @Param("tipo") tipo: string, @Res() res: Response) {
    const a = await this.relatorio.arquivos(id);
    if (!a) throw new NotFoundException("Gerente não encontrado.");
    const xlsx = tipo === "xlsx";
    res.setHeader("Content-Type", xlsx ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="relatorio-equipe.${xlsx ? "xlsx" : "pdf"}"`);
    res.send(Buffer.from(xlsx ? a.xlsx : a.pdf));
  }

  @Post("relatorio-gerentes/enviar")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR)
  @ApiOperation({ summary: "Envia o relatório semanal por e-mail a cada gerente (só o time dele), Diretor em cópia" })
  enviarRelatorio(@Body() dto: EnviarRelatorioDto, @Request() req: any) {
    return this.relatorio.enviar(req.user.email, dto?.ids, dto?.para);
  }

  @Get("metrics")
  @ApiOperation({ summary: "Métricas gerais do dashboard" })
  metrics(@Request() req: any) {
    return this.dashboardService.getMetrics(req.user);
  }

  @Get("lista")
  @ApiOperation({ summary: "Leads por trás de um card do painel (tipo=hoje|periodo|visitas|vendas|semAtendimento|semContato)" })
  lista(@Request() req: any, @Query("tipo") tipo: string, @Query("year") year?: string, @Query("month") month?: string) {
    return this.dashboardService.getLista(req.user, tipo, year ? Number(year) : undefined, month ? Number(month) : undefined);
  }

  @Get("ranking")
  @ApiOperation({ summary: "Ranking de corretores" })
  ranking(@Request() req: any) {
    return this.dashboardService.getRanking(req.user);
  }

  @Get("chart/monthly")
  @ApiOperation({ summary: "Dados mensais para gráfico (por ano)" })
  monthlyChart(@Request() req: any, @Query("year") year?: string) {
    return this.dashboardService.getMonthlyData(req.user, year ? Number(year) : undefined);
  }

  @Get("breakdown")
  @ApiOperation({ summary: "Leads/vendas por responsável no período" })
  breakdown(@Request() req: any, @Query("year") year?: string, @Query("month") month?: string) {
    return this.dashboardService.getBreakdown(
      req.user,
      year ? Number(year) : new Date().getFullYear(),
      month ? Number(month) : undefined
    );
  }

  @Get("funil")
  @ApiOperation({ summary: "Funil por etapa (status) de um alvo (ids=a,b,c)" })
  funil(@Request() req: any, @Query("ids") ids?: string, @Query("year") year?: string, @Query("month") month?: string) {
    const lista = (ids ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    return this.dashboardService.getFunil(
      req.user,
      year ? Number(year) : new Date().getFullYear(),
      month ? Number(month) : undefined,
      lista
    );
  }

  @Get("clientes")
  @ApiOperation({ summary: "Clientes do time (1-on-1): por etapa (status) ou esperando resposta (esperando=1)" })
  clientes(
    @Request() req: any,
    @Query("ids") ids?: string,
    @Query("year") year?: string,
    @Query("month") month?: string,
    @Query("status") status?: string,
    @Query("esperando") esperando?: string
  ) {
    const lista = (ids ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    return this.dashboardService.getClientesTime(req.user, lista, {
      year: year ? Number(year) : undefined,
      month: month ? Number(month) : undefined,
      status: status || undefined,
      esperando: esperando === "1",
    });
  }

  @Get("equipe-hoje")
  @UseGuards(RolesGuard)
  @Roles(UserRole.DIRETOR, UserRole.SUPERINTENDENTE, UserRole.GERENTE_GERAL, UserRole.GERENTE)
  @ApiOperation({ summary: "Minha equipe hoje: plantão, esperando resposta, visitas do dia, última mensagem e leads esquecidos" })
  equipeHoje(@Request() req: any) {
    return this.dashboardService.equipeHoje(req.user);
  }

  @Get("meu-dia")
  @ApiOperation({ summary: "Seu dia: clientes pra responder, follow-ups vencidos e visitas de hoje" })
  meuDia(@Request() req: any) {
    return this.dashboardService.meuDia(req.user);
  }

  @Get("daily")
  @ApiOperation({ summary: "Leads pagos por dia do mês (gráfico diário)" })
  daily(@Request() req: any, @Query("year") year?: string, @Query("month") month?: string) {
    return this.dashboardService.getDaily(
      req.user,
      year ? Number(year) : new Date().getFullYear(),
      month ? Number(month) : new Date().getMonth() + 1
    );
  }

  @Get("vgv")
  @ApiOperation({ summary: "VGV total do período (ano todo ou mês)" })
  vgv(@Request() req: any, @Query("year") year?: string, @Query("month") month?: string) {
    return this.dashboardService.getPeriodVgv(
      req.user,
      year ? Number(year) : new Date().getFullYear(),
      month ? Number(month) : undefined
    );
  }

  @Get("champion")
  @ApiOperation({ summary: "Campeão por VGV (ano todo ou mês específico)" })
  champion(
    @Request() req: any,
    @Query("year") year?: string,
    @Query("month") month?: string
  ) {
    return this.dashboardService.getChampion(
      req.user,
      year ? Number(year) : new Date().getFullYear(),
      month ? Number(month) : undefined
    );
  }

  @Get("alerts")
  @ApiOperation({ summary: "Alertas: leads sem atendimento, clientes sem contato" })
  alerts(@Request() req: any) {
    return this.dashboardService.getAlerts(req.user);
  }

  @Get("followups")
  @ApiOperation({ summary: "Follow-ups automáticos da IA no período (ano todo ou mês)" })
  followups(@Request() req: any, @Query("year") year?: string, @Query("month") month?: string) {
    return this.dashboardService.getFollowups(
      req.user,
      year ? Number(year) : new Date().getFullYear(),
      month ? Number(month) : undefined
    );
  }
}
