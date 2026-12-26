import { Controller, Get, Headers, UnauthorizedException } from "@nestjs/common";
import { ApiExcludeController } from "@nestjs/swagger";
import { KanbanService } from "./kanban.service";
import { tokenConfere } from "../meta-forms/meta-forms.service";

/** Leitura do Escritório K1 com chave própria (env ESCRITORIO_KEY). Sem a env, recusa sempre. */
@ApiExcludeController()
@Controller("escritorio")
export class VendasEscritorioController {
  constructor(private readonly kanban: KanbanService) {}

  @Get("vendas")
  vendas(@Headers("x-escritorio-key") chave?: string) {
    if (!tokenConfere(chave, (process.env.ESCRITORIO_KEY || "").trim())) throw new UnauthorizedException("Chave inválida.");
    return this.kanban.vendasEscritorio();
  }
}
