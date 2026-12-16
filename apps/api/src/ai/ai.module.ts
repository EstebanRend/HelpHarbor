import { Module } from "@nestjs/common";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { JobsModule } from "../jobs/jobs.module";
import { KbModule } from "../kb/kb.module";
import { SlaModule } from "../sla/sla.module";
import { TicketsModule } from "../tickets/tickets.module";
import { AI_PROVIDER, type AiProvider } from "./ai-provider";
import { CircuitBreakingAiProvider } from "./circuit-breaker.provider";
import { MockAiProvider } from "./mock-ai.provider";
import { OpenAiCompatibleProvider } from "./openai-compatible.provider";
import { ReplyDraftsController } from "./reply-drafts.controller";
import { ReplyDraftsService } from "./reply-drafts.service";
import { TriageController } from "./triage.controller";
import { TriageJobs } from "./triage.job";
import { TriageService } from "./triage.service";

/**
 * The configured adapter, or null with `AI_PROVIDER=off`. Config validation
 * guarantees URL, model and key. Network adapters sit behind a circuit
 * breaker unless `AI_BREAKER_FAILURES=0`.
 */
export function createAiProvider(config: AppConfig): AiProvider | null {
  const adapter = createAdapter(config);
  if (!adapter || adapter instanceof MockAiProvider || config.AI_BREAKER_FAILURES === 0) return adapter;
  return new CircuitBreakingAiProvider(adapter, { failureThreshold: config.AI_BREAKER_FAILURES, cooldownMs: config.AI_BREAKER_COOLDOWN_MS });
}

function createAdapter(config: AppConfig): AiProvider | null {
  switch (config.AI_PROVIDER) {
    case "off":
      return null;
    case "mock":
      return new MockAiProvider();
    case "hosted":
    case "local":
      return new OpenAiCompatibleProvider({
        name: config.AI_PROVIDER,
        baseUrl: config.AI_BASE_URL!,
        model: config.AI_MODEL!,
        ...(config.AI_API_KEY ? { apiKey: config.AI_API_KEY } : {}),
      });
  }
}

@Module({
  imports: [TicketsModule, SlaModule, JobsModule, KbModule],
  controllers: [TriageController, ReplyDraftsController],
  providers: [
    { provide: AI_PROVIDER, inject: [APP_CONFIG], useFactory: createAiProvider },
    TriageService,
    TriageJobs,
    ReplyDraftsService,
  ],
  exports: [AI_PROVIDER, TriageService],
})
export class AiModule {}
