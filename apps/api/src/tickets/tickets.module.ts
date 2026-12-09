import { Module } from "@nestjs/common";
import { SlaModule } from "../sla/sla.module";
import { TenantsModule } from "../tenants/tenants.module";
import { TicketCommandsService } from "./ticket-commands.service";
import { TicketStore } from "./ticket-store";
import { TicketsController } from "./tickets.controller";
import { TicketsRepository } from "./tickets.repository";

@Module({
  imports: [TenantsModule, SlaModule],
  controllers: [TicketsController],
  providers: [TicketStore, TicketsRepository, TicketCommandsService],
  exports: [TicketStore, TicketsRepository, TicketCommandsService],
})
export class TicketsModule {}
