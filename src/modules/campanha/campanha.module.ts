import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { Lead } from "../leads/lead.entity";
import { CampanhaService } from "./campanha.service";
import { CampanhaController } from "./campanha.controller";

@Module({
  imports: [TypeOrmModule.forFeature([Lead])],
  providers: [CampanhaService],
  controllers: [CampanhaController],
})
export class CampanhaModule {}
