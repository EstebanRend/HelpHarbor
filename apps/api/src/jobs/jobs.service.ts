import { HttpStatus, Inject, Injectable, Logger } from "@nestjs/common";
import type { JobListQuery, JobListResponse, JobRun } from "@helpharbor/contracts";
import type { TenantAuthContext } from "../auth/auth-context";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { ApiError } from "../http/api-error";
import { JobRetryRegistry } from "./job-retry.registry";
import { JobRunStore, toJobRun } from "./job-run.store";

const JOB_ID = /^[a-z][a-z0-9-]{0,99}$/;

@Injectable()
export class JobsService {
  private readonly logger = new Logger("Jobs");

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly runs: JobRunStore,
    private readonly retries: JobRetryRegistry,
  ) {}

  /** A job of the caller's workspace; malformed IDs and other workspaces' jobs answer 404 alike. */
  async get(auth: TenantAuthContext, jobId: string): Promise<JobRun> {
    if (!JOB_ID.test(jobId)) throw ApiError.notFound("Job");
    const doc = await this.runs.get(auth.tenant.id, jobId);
    if (!doc) throw ApiError.notFound("Job");
    return toJobRun(doc);
  }

  async list(auth: TenantAuthContext, query: JobListQuery): Promise<JobListResponse> {
    const { docs, nextCursor } = await this.runs.list(auth.tenant.id, query);
    return { jobs: docs.map(toJobRun), nextCursor };
  }

  /**
   * Sends a dead-lettered job back to its queue with a fresh set of attempts.
   * 409 `job_not_dead_lettered` for any other state (including a retry that
   * another request already started).
   */
  async retry(auth: TenantAuthContext, jobId: string): Promise<JobRun> {
    const tenantId = auth.tenant.id;
    const current = await this.get(auth, jobId);
    const notDeadLettered = (job: JobRun) =>
      new ApiError(HttpStatus.CONFLICT, "job_not_dead_lettered", `This job is ${job.state.replace("_", " ")}; only dead-lettered jobs can be retried`, undefined, { job });
    if (current.state !== "dead_letter") throw notDeadLettered(current);
    const handler = this.retries.get(current.kind);
    if (!handler) throw new ApiError(HttpStatus.CONFLICT, "job_not_retryable", "Jobs of this kind cannot be retried");

    const before = await this.runs.get(tenantId, jobId);
    const claimed = await this.runs.claimForRetry(tenantId, jobId, this.config.JOB_MAX_ATTEMPTS);
    if (!before || !claimed) throw notDeadLettered(await this.get(auth, jobId));
    try {
      await handler(claimed);
    } catch (error) {
      await this.runs.restoreDeadLetter(before);
      throw error;
    }
    this.logger.log({ msg: "dead-lettered job sent back to its queue", event: "job.retried", kind: claimed.kind, jobId, tenantId: tenantId.toHexString(), userId: auth.user._id.toHexString(), manualRetries: claimed.manualRetries });
    return this.get(auth, jobId);
  }
}
