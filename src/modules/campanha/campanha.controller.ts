import { Body, Controller, Get, HttpCode, Post, Query, Request, Res, UseGuards } from "@nestjs/common";
import { Response } from "express";
import { SkipThrottle, Throttle } from "@nestjs/throttler";
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength } from "class-validator";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../../common/guards/roles.guard";
import { Roles } from "../../common/decorators/roles.decorator";
import { UserRole } from "../users/user.entity";
import { CampanhaService } from "./campanha.service";
import { SmsService } from "./sms.service";

class FormularioDto {
  @IsOptional() @IsString() @MaxLength(64) leadId?: string;
  @IsString() @MaxLength(120) nome: string;
  @IsString() @MaxLength(30) telefone: string;
  @IsOptional() @IsString() @MaxLength(120) bairro: string;
  @IsOptional() @IsString() @MaxLength(60) renda: string;
  @IsOptional() @IsIn(["sms"]) canal?: "sms";
}

class LigarSmsDto {
  @IsBoolean() ligado: boolean;
}
class TesteSmsDto {
  @IsString() @MaxLength(30) telefone: string;
}
class AberturaSmsDto {
  @IsUUID() aparelho: string;
}

@Controller("campanha")
export class CampanhaController {
  constructor(private readonly campanha: CampanhaService, private readonly sms: SmsService) {}

  @Get("barra-olimpica/previa")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  previa() {
    return this.campanha.previa();
  }

  /** SMS Ano Novo (27/12): quantos clientes têm celular válido, por grupo. Só conta, não envia. */
  @Get("sms/previa")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  previaSms() {
    return this.campanha.previaSms();
  }

  /** Público: a página do SMS avisa que foi aberta (1 por aparelho). */
  @Post("sms/abriu")
  @Throttle({ default: { ttl: 60000, limit: 20 } })
  abriuSms(@Body() dto: AberturaSmsDto) {
    return this.campanha.abriuSms(dto.aparelho);
  }

  @Get("sms/painel")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  async painelSms() {
    return { ...(await this.campanha.painelSms()), envio: await this.sms.situacao() };
  }

  /** Liga/para o envio automático pela linha do Diretor. */
  @Post("sms/ligar")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  ligarSms(@Body() dto: LigarSmsDto) {
    return this.sms.ligar(dto.ligado);
  }

  @Post("sms/teste")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  @Throttle({ default: { ttl: 60000, limit: 3 } })
  testeSms(@Body() dto: TesteSmsDto) {
    return this.sms.teste(dto.telefone);
  }

  /** Público com token: o app do celular avisa os SMS recebidos (só o SAIR é usado). */
  @Post("sms/recebido")
  @HttpCode(200)
  @SkipThrottle()
  smsRecebido(@Query("t") t: string, @Body() corpo: any) {
    return this.sms.recebido(t, corpo);
  }

  @Get("barra-olimpica/painel")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  painel() {
    return this.campanha.painel();
  }

  /** Botão Atualizar: puxa das conversas quem respondeu pelo e-mail e devolve o painel novo. */
  @Post("barra-olimpica/atualizar")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  async atualizar() {
    const { marcados } = await this.campanha.puxar();
    return { ...(await this.campanha.painel()), marcados };
  }

  @Post("barra-olimpica/teste")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  teste(@Request() req: any) {
    return this.campanha.teste(req.user);
  }

  @Post("ano-novo/teste")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  testeAnoNovo(@Request() req: any) {
    return this.campanha.teste(req.user, "anoNovo");
  }

  @Post("barra-olimpica/disparar")
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.DIRETOR)
  disparar() {
    return this.campanha.disparar();
  }

  /** Público: formulário do e-mail (nome, telefone, bairro, renda) → lead na fila normal. */
  @Post("formulario")
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  formulario(@Body() dto: FormularioDto) {
    return this.campanha.formulario(dto);
  }

  /** Público: abertura (capa) e cliques do e-mail → grava e redireciona pro destino fixo. */
  @Get("ev")
  @SkipThrottle()
  async evento(@Query("l") l: string, @Query("k") k: string, @Res() res: Response) {
    res.redirect(302, await this.campanha.evento(l, k));
  }

  /** Público (link do e-mail). GET = clique; POST = descadastro de 1 clique do Gmail. */
  @Get("sair")
  async sairGet(@Query("l") l: string, @Query("t") t: string, @Res() res: Response) {
    const ok = await this.campanha.sair(l, t);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(
      `<div style="font-family:Arial;max-width:480px;margin:60px auto;text-align:center"><h2>${
        ok ? "Pronto! Você não vai mais receber nossos e-mails." : "Link inválido."
      }</h2></div>`
    );
  }

  @Post("sair")
  async sairPost(@Query("l") l: string, @Query("t") t: string) {
    return { ok: await this.campanha.sair(l, t) };
  }
}
