import { Logger } from "@nestjs/common";
import type { AiProviderName } from "@helpharbor/contracts";
import { type AiObjectRequest, type AiObjectResult, type AiProvider, AiProviderError } from "./ai-provider";

export interface CircuitBreakerOptions {
  /** Consecutive outages or timeouts that open the circuit. */
  failureThreshold: number;
  /** How long an open circuit refuses calls before one trial call is let through. */
  cooldownMs: number;
  now?: () => number;
}

export type CircuitState = "closed" | "open" | "half_open";

/**
 * Wraps the model adapter so a provider outage costs one timeout per
 * cooldown instead of one per request. After `failureThreshold` consecutive
 * `model_unavailable`/`timeout` failures the circuit opens: calls fail at
 * once with `model_unavailable` (the same manual fallback agents already
 * get) without reaching the provider. After `cooldownMs` one trial call goes
 * through; success closes the circuit, failure opens it again.
 *
 * `invalid_output` means the provider answered, so it never opens the circuit.
 * State is per API process.
 */
export class CircuitBreakingAiProvider implements AiProvider {
  readonly name: AiProviderName;
  readonly modelId: string;
  private readonly logger = new Logger("AiCircuit");
  private readonly now: () => number;
  private failures = 0;
  private openedAt: number | null = null;
  private trialInFlight = false;

  constructor(
    private readonly inner: AiProvider,
    private readonly options: CircuitBreakerOptions,
  ) {
    this.name = inner.name;
    this.modelId = inner.modelId;
    this.now = options.now ?? Date.now;
  }

  get state(): CircuitState {
    if (this.openedAt === null) return "closed";
    return this.now() - this.openedAt >= this.options.cooldownMs ? "half_open" : "open";
  }

  async generateObject(request: AiObjectRequest): Promise<AiObjectResult> {
    const state = this.state;
    if (state === "open" || (state === "half_open" && this.trialInFlight)) {
      throw new AiProviderError("model_unavailable", "provider circuit open after repeated failures", 0);
    }
    const trial = state === "half_open";
    if (trial) this.trialInFlight = true;
    try {
      const result = await this.inner.generateObject(request);
      this.onSuccess();
      return result;
    } catch (error) {
      if (error instanceof AiProviderError && (error.code === "model_unavailable" || error.code === "timeout")) this.onFailure(trial);
      else if (trial) this.onSuccess();
      throw error;
    } finally {
      if (trial) this.trialInFlight = false;
    }
  }

  private onSuccess(): void {
    if (this.openedAt !== null) this.logger.log({ msg: "AI provider circuit closed", event: "ai.circuit_closed", provider: this.name });
    this.failures = 0;
    this.openedAt = null;
  }

  private onFailure(trial: boolean): void {
    this.failures += 1;
    if (trial || this.failures >= this.options.failureThreshold) {
      this.openedAt = this.now();
      this.logger.warn({ msg: "AI provider circuit opened", event: "ai.circuit_opened", provider: this.name, failures: this.failures, cooldownMs: this.options.cooldownMs });
    }
  }
}
