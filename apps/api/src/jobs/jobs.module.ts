import { Module } from "@nestjs/common";
import { JobRetryRegistry } from "./job-retry.registry";
import { JobRunStore } from "./job-run.store";
import { JobRunner } from "./job-runner";
import { JobsController } from "./jobs.controller";
import { JobsService } from "./jobs.service";

@Module({
  controllers: [JobsController],
  providers: [
    JobRunStore,
    JobRetryRegistry,
    { provide: JobRunner, inject: [JobRunStore], useFactory: (runs: JobRunStore) => new JobRunner(runs) },
    JobsService,
  ],
  exports: [JobRunStore, JobRunner, JobRetryRegistry],
})
export class JobsModule {}
