import { Module } from "@nestjs/common";
import { TicketsModule } from "../tickets/tickets.module";
import { MacrosController, TicketMacrosController } from "./macros.controller";
import { MacrosService } from "./macros.service";

@Module({
  imports: [TicketsModule],
  controllers: [MacrosController, TicketMacrosController],
  providers: [MacrosService],
})
export class MacrosModule {}
