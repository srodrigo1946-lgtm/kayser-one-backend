import { Module } from "@nestjs/common";
import { PlantaoModule } from "./modules/plantao/plantao.module";
import { ClientesSaasModule } from "./modules/clientes-saas/clientes-saas.module";
import { APP_GUARD } from "@nestjs/core";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { TypeOrmModule } from "@nestjs/typeorm";
import { ScheduleModule } from "@nestjs/schedule";
import { ThrottlerModule, ThrottlerGuard } from "@nestjs/throttler";
import { AuthModule } from "./modules/auth/auth.module";
import { UsersModule } from "./modules/users/users.module";
import { LeadsModule } from "./modules/leads/leads.module";
import { KanbanModule } from "./modules/kanban/kanban.module";
import { DashboardModule } from "./modules/dashboard/dashboard.module";
import { AiModule } from "./modules/ai/ai.module";
import { WhatsappModule } from "./modules/whatsapp/whatsapp.module";
import { SettingsModule } from "./modules/settings/settings.module";
import { KnowledgeModule } from "./modules/knowledge/knowledge.module";
import { ConversationsModule } from "./modules/conversations/conversations.module";
import { AppointmentsModule } from "./modules/appointments/appointments.module";
import { LeadHistoryModule } from "./modules/lead-history/lead-history.module";
import { AutomationModule } from "./modules/automation/automation.module";
import { GoalsModule } from "./modules/goals/goals.module";
import { PropertiesModule } from "./modules/properties/properties.module";
import { DocumentsModule } from "./modules/documents/documents.module";
import { BackupModule } from "./modules/backup/backup.module";
import { LeadQueueModule } from "./modules/lead-queue/lead-queue.module";
import { EscalaModule } from "./modules/escala/escala.module";
import { CorujaoModule } from "./modules/corujao/corujao.module";
import { CampanhaModule } from "./modules/campanha/campanha.module";
import { DiscadorModule } from "./modules/discador/discador.module";
import { MetaFormsModule } from "./modules/meta-forms/meta-forms.module";
import { InvestimentoModule } from "./modules/investimento/investimento.module";
import { FeedbackModule } from "./modules/feedback/feedback.module";
import { PastasModule } from "./modules/pastas/pastas.module";
import { EmpresasModule } from "./modules/empresas/empresas.module";
import { SupportModule } from "./modules/support/support.module";
import { MeetingsModule } from "./modules/meetings/meetings.module";
import { SchemaBootstrapService } from "./database/schema-bootstrap.service";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    // Rate-limit global: 120 requisições por minuto por IP (freia força bruta/abuso).
    // O webhook do WhatsApp usa @SkipThrottle (serviço externo, pode ter rajadas).
    ThrottlerModule.forRoot([{ ttl: 60000, limit: 120 }]),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => {
        // Em produção (Railway/Render) usa DATABASE_URL + SSL; localmente usa as vars discretas.
        const databaseUrl = config.get<string>("DATABASE_URL");
        // Sem migrations no projeto: o schema é criado por synchronize.
        // Pode ser desligado com DB_SYNC=false quando houver migrations.
        const synchronize = config.get("DB_SYNC", "true") !== "false";
        const common = {
          type: "postgres" as const,
          entities: [__dirname + "/**/*.entity{.ts,.js}"],
          synchronize,
          logging: config.get("NODE_ENV") === "development",
        };
        if (databaseUrl) {
          return { ...common, url: databaseUrl, ssl: { rejectUnauthorized: false } };
        }
        return {
          ...common,
          host: config.get<string>("DB_HOST", "localhost"),
          port: config.get<number>("DB_PORT", 5432),
          username: config.get<string>("DB_USER", "postgres"),
          password: config.get<string>("DB_PASS", "postgres"),
          database: config.get<string>("DB_NAME", "kayser_one"),
        };
      },
    }),
    AuthModule,
    UsersModule,
    LeadsModule,
    KanbanModule,
    DashboardModule,
    AiModule,
    WhatsappModule,
    SettingsModule,
    KnowledgeModule,
    ConversationsModule,
    AppointmentsModule,
    LeadHistoryModule,
    AutomationModule,
    PlantaoModule,
    ClientesSaasModule,
    GoalsModule,
    PropertiesModule,
    DocumentsModule,
    BackupModule,
    LeadQueueModule,
    EscalaModule,
    CorujaoModule,
    CampanhaModule,
    DiscadorModule,
    MetaFormsModule,
    InvestimentoModule,
    FeedbackModule,
    PastasModule,
    EmpresasModule,
    SupportModule,
    MeetingsModule,
  ],
  providers: [
    SchemaBootstrapService,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule {}
