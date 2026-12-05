import { Module } from "@nestjs/common";
import { TicketsModule } from "../tickets/tickets.module";
import { SlaBreachChecker } from "./sla-breach-checker";
import { SlaBreachJob } from "./sla-breach.job";
import { SlaModule } from "./sla.module";

@Module({
  imports: [TicketsModule, SlaModule],
  providers: [SlaBreachChecker, SlaBreachJob],
  exports: [SlaBreachChecker],
})
export class SlaBreachModule {}
