import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { TenantsModule } from "../tenants/tenants.module";
import { TicketsModule } from "../tickets/tickets.module";
import { RealtimeGateway } from "./realtime.gateway";
import { SocketAuthenticator } from "./socket-auth";

@Module({
  imports: [AuthModule, TenantsModule, TicketsModule],
  providers: [SocketAuthenticator, RealtimeGateway],
  exports: [RealtimeGateway],
})
export class RealtimeModule {}
