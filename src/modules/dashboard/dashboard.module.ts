import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { Lead } from "../leads/lead.entity";
import { Goal } from "../goals/goal.entity";
import { User } from "../users/user.entity";
import { DashboardController } from "./dashboard.controller";
import { DashboardService } from "./dashboard.service";
import { RelatorioGerentesService } from "./relatorio-gerentes.service";
import { UsersModule } from "../users/users.module";
import { StorageModule } from "../storage/storage.module";

@Module({
  imports: [TypeOrmModule.forFeature([Lead, Goal, User]), UsersModule, StorageModule],
  controllers: [DashboardController],
  providers: [DashboardService, RelatorioGerentesService],
})
export class DashboardModule {}
