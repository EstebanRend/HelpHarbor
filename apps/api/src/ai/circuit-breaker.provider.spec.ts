import type { AiObjectRequest, AiObjectResult, AiProvider } from "./ai-provider";
import { AiProviderError } from "./ai-provider";
import { CircuitBreakingAiProvider } from "./circuit-breaker.provider";

const request: AiObjectRequest = { task: "triage", promptVersion: "v1", system: "s", input: "i", timeoutMs: 1000 };
const ok: AiObjectResult = { raw: {}, provider: "local", modelId: "m", inputTokens: null, outputTokens: null, latencyMs: 1 };

function scripted(): { provider: AiProvider; calls: () => number; next: (outcome: "ok" | "down" | "timeout" | "invalid") => void } {
  let calls = 0;
  let outcome: "ok" | "down" | "timeout" | "invalid" = "ok";
  return {
    provider: {
      name: "local",
      modelId: "m",
      async generateObject() {
        calls += 1;
        if (outcome === "down") throw new AiProviderError("model_unavailable", "HTTP 503", 5);
        if (outcome === "timeout") throw new AiProviderError("timeout", "slow", 1000);
        if (outcome === "invalid") throw new AiProviderError("invalid_output", "not json", 5);
        return ok;
      },
    },
    calls: () => calls,
    next: (o) => {
      outcome = o;
    },
  };
}

describe("CircuitBreakingAiProvider", () => {
  let now = 0;
  const clock = () => now;

  beforeEach(() => {
    now = 1_000_000;
  });

  it("opens after the threshold of consecutive outages and stops calling the provider", async () => {
    const s = scripted();
    const breaker = new CircuitBreakingAiProvider(s.provider, { failureThreshold: 3, cooldownMs: 30_000, now: clock });
    s.next("down");
    for (let i = 0; i < 2; i += 1) await expect(breaker.generateObject(request)).rejects.toMatchObject({ code: "model_unavailable" });
    expect(breaker.state).toBe("closed");
    s.next("timeout");
    await expect(breaker.generateObject(request)).rejects.toMatchObject({ code: "timeout" });
    expect(breaker.state).toBe("open");

    await expect(breaker.generateObject(request)).rejects.toMatchObject({ code: "model_unavailable", latencyMs: 0 });
    expect(s.calls()).toBe(3);
  });

  it("a success in between resets the count", async () => {
    const s = scripted();
    const breaker = new CircuitBreakingAiProvider(s.provider, { failureThreshold: 2, cooldownMs: 30_000, now: clock });
    s.next("down");
    await expect(breaker.generateObject(request)).rejects.toThrow();
    s.next("ok");
    await expect(breaker.generateObject(request)).resolves.toBe(ok);
    s.next("down");
    await expect(breaker.generateObject(request)).rejects.toThrow();
    expect(breaker.state).toBe("closed");
  });

  it("invalid output never opens the circuit", async () => {
    const s = scripted();
    const breaker = new CircuitBreakingAiProvider(s.provider, { failureThreshold: 1, cooldownMs: 30_000, now: clock });
    s.next("invalid");
    for (let i = 0; i < 3; i += 1) await expect(breaker.generateObject(request)).rejects.toMatchObject({ code: "invalid_output" });
    expect(breaker.state).toBe("closed");
    expect(s.calls()).toBe(3);
  });

  it("after the cooldown lets one trial through: success closes, failure reopens", async () => {
    const s = scripted();
    const breaker = new CircuitBreakingAiProvider(s.provider, { failureThreshold: 1, cooldownMs: 30_000, now: clock });
    s.next("down");
    await expect(breaker.generateObject(request)).rejects.toThrow();
    now += 30_000;
    expect(breaker.state).toBe("half_open");
    await expect(breaker.generateObject(request)).rejects.toMatchObject({ code: "model_unavailable" });
    expect(s.calls()).toBe(2);
    expect(breaker.state).toBe("open");

    now += 30_000;
    s.next("ok");
    await expect(breaker.generateObject(request)).resolves.toBe(ok);
    expect(breaker.state).toBe("closed");
  });

  it("refuses concurrent calls while the trial is in flight", async () => {
    let release: (() => void) | undefined;
    let calls = 0;
    let fail = true;
    const provider: AiProvider = {
      name: "local",
      modelId: "m",
      generateObject: () => {
        calls += 1;
        if (fail) return Promise.reject(new AiProviderError("model_unavailable", "down", 1));
        return new Promise((resolve) => {
          release = () => resolve(ok);
        });
      },
    };
    const breaker = new CircuitBreakingAiProvider(provider, { failureThreshold: 1, cooldownMs: 1000, now: clock });
    await expect(breaker.generateObject(request)).rejects.toThrow();
    now += 1000;
    fail = false;
    const trial = breaker.generateObject(request);
    await expect(breaker.generateObject(request)).rejects.toMatchObject({ code: "model_unavailable" });
    release!();
    await expect(trial).resolves.toBe(ok);
    expect(calls).toBe(2);
  });
});
