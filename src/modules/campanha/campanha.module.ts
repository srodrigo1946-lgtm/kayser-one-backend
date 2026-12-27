import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { Lead } from "../leads/lead.entity";
import { ConversationsModule } from "../conversations/conversations.module";
import { LeadQueueModule } from "../lead-queue/lead-queue.module";
import { CampanhaService } from "./campanha.service";
import { SmsService } from "./sms.service";
import { CampanhaController } from "./campanha.controller";

@Module({
  imports: [TypeOrmModule.forFeature([Lead]), ConversationsModule, LeadQueueModule],
  providers: [CampanhaService, SmsService],
  controllers: [CampanhaController],
})
export class CampanhaModule {}
