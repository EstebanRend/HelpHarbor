import { Injectable } from "@nestjs/common";
import type { JobKind } from "@helpharbor/contracts";
import type { JobRunDoc } from "../database/documents";

/** Re-sends a job claimed back from the dead-letter list (state `queued`, attempts reset). */
export type JobRetryHandler = (run: JobRunDoc) => Promise<void>;

/** Each job kind registers how to send a dead-lettered job back to its queue. */
@Injectable()
export class JobRetryRegistry {
  private readonly handlers = new Map<JobKind, JobRetryHandler>();

  register(kind: JobKind, handler: JobRetryHandler): void {
    this.handlers.set(kind, handler);
  }

  get(kind: JobKind): JobRetryHandler | undefined {
    return this.handlers.get(kind);
  }
}
