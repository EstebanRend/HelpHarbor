import { Module } from "@nestjs/common";
import { AiModule } from "./ai/ai.module";
import { AuthModule } from "./auth/auth.module";
import { ConfigModule } from "./config/config.module";
import { DatabaseModule } from "./database/database.module";
import { HealthModule } from "./health/health.module";
import { InboundModule } from "./inbound/inbound.module";
import { KbModule } from "./kb/kb.module";
import { MacrosModule } from "./macros/macros.module";
import { RealtimeModule } from "./realtime/realtime.module";
import { ReportsModule } from "./reports/reports.module";
import { SlaBreachModule } from "./sla/sla-breach.module";
import { SlaModule } from "./sla/sla.module";
import { TenantsModule } from "./tenants/tenants.module";
import { TicketsModule } from "./tickets/tickets.module";

@Module({
  imports: [ConfigModule, DatabaseModule, HealthModule, TenantsModule, AuthModule, TicketsModule, MacrosModule, SlaModule, SlaBreachModule, InboundModule, RealtimeModule, KbModule, AiModule, ReportsModule],
})
export class AppModule {}
