import { Module } from "@nestjs/common";
import { ReportRollupJob } from "./report-rollup.job";
import { ReportRollups } from "./report-rollups";
import { ReportsController } from "./reports.controller";
import { ReportsService } from "./reports.service";

@Module({
  controllers: [ReportsController],
  providers: [ReportsService, ReportRollups, ReportRollupJob],
  exports: [ReportsService, ReportRollups],
})
export class ReportsModule {}
