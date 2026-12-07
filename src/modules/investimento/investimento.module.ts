import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { AdInvestment } from "./ad-investment.entity";
import { AdInvestmentDay } from "./ad-investment-day.entity";
import { AnuncioDia } from "./anuncio-dia.entity";
import { TathyMensagem } from "./tathy-mensagem.entity";
import { InvestimentoService } from "./investimento.service";
import { TathyService } from "./tathy.service";
import { InvestimentoController } from "./investimento.controller";
import { SettingsModule } from "../settings/settings.module";
import { AiModule } from "../ai/ai.module";
import { StorageModule } from "../storage/storage.module";

@Module({
  imports: [TypeOrmModule.forFeature([AdInvestment, AdInvestmentDay, AnuncioDia, TathyMensagem]), SettingsModule, AiModule, StorageModule],
  providers: [InvestimentoService, TathyService],
  controllers: [InvestimentoController],
  exports: [InvestimentoService],
})
export class InvestimentoModule {}
