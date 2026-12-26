import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { Lead } from "../leads/lead.entity";
import { KanbanController } from "./kanban.controller";
import { VendasEscritorioController } from "./vendas-escritorio.controller";
import { KanbanService } from "./kanban.service";
import { KanbanColumnEntity } from "./kanban-column.entity";
import { LeadsModule } from "../leads/leads.module";
import { UsersModule } from "../users/users.module";

@Module({
  imports: [TypeOrmModule.forFeature([Lead, KanbanColumnEntity]), LeadsModule, UsersModule],
  controllers: [KanbanController, VendasEscritorioController],
  providers: [KanbanService],
})
export class KanbanModule {}
