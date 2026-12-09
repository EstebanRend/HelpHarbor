import { Module } from "@nestjs/common";
import { AuthModule } from "./auth/auth.module";
import { ConfigModule } from "./config/config.module";
import { DatabaseModule } from "./database/database.module";
import { HealthModule } from "./health/health.module";
import { InboundModule } from "./inbound/inbound.module";
import { MacrosModule } from "./macros/macros.module";
import { RealtimeModule } from "./realtime/realtime.module";
import { SlaBreachModule } from "./sla/sla-breach.module";
import { SlaModule } from "./sla/sla.module";
import { TenantsModule } from "./tenants/tenants.module";
import { TicketsModule } from "./tickets/tickets.module";

@Module({
  imports: [ConfigModule, DatabaseModule, HealthModule, TenantsModule, AuthModule, TicketsModule, MacrosModule, SlaModule, SlaBreachModule, InboundModule, RealtimeModule],
})
export class AppModule {}
