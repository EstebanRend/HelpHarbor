import { AiProviderError } from "./ai-provider";
import { OpenAiCompatibleProvider } from "./openai-compatible.provider";

const request = { task: "triage", promptVersion: "triage.v1", system: "rules", input: "<ticket>x</ticket>", timeoutMs: 1000 };

function provider(answer: (url: URL, init: RequestInit) => Promise<Response>, apiKey?: string) {
  let clock = 1000;
  return new OpenAiCompatibleProvider({
    name: apiKey ? "hosted" : "local",
    baseUrl: "http://127.0.0.1:11434/v1/",
    model: "small-model",
    ...(apiKey ? { apiKey } : {}),
    fetchImpl: ((url: URL, init: RequestInit) => answer(url, init)) as typeof fetch,
    now: () => (clock += 25),
  });
}

const completion = (content: unknown, usage?: object) =>
  Promise.resolve(new Response(JSON.stringify({ choices: [{ message: { content } }], usage }), { status: 200 }));

describe("OpenAiCompatibleProvider", () => {
  it("asks for JSON at temperature 0 and returns the parsed object with usage", async () => {
    let sent: { url?: string; headers?: Headers; body?: Record<string, unknown> } = {};
    const p = provider((url, init) => {
      sent = { url: url.toString(), headers: new Headers(init.headers), body: JSON.parse(String(init.body)) };
      return completion('{"categoryId":"billing"}', { prompt_tokens: 120, completion_tokens: 30 });
    }, "secret-key");
    const result = await p.generateObject(request);
    expect(sent.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(sent.headers?.get("authorization")).toBe("Bearer secret-key");
    expect(sent.body).toMatchObject({ model: "small-model", temperature: 0, response_format: { type: "json_object" } });
    expect(result).toEqual({ raw: { categoryId: "billing" }, provider: "hosted", modelId: "small-model", inputTokens: 120, outputTokens: 30, latencyMs: 25 });
  });

  it("sends no Authorization header to a local server and tolerates missing usage", async () => {
    let auth: string | null = "unset";
    const p = provider((_url, init) => {
      auth = new Headers(init.headers).get("authorization");
      return completion("{}");
    });
    const result = await p.generateObject(request);
    expect(auth).toBeNull();
    expect([result.inputTokens, result.outputTokens]).toEqual([null, null]);
  });

  it.each([
    ["HTTP errors", () => Promise.resolve(new Response("busy", { status: 503 })), "model_unavailable"],
    ["network failures", () => Promise.reject(new TypeError("fetch failed")), "model_unavailable"],
    ["timeouts", () => Promise.reject(Object.assign(new Error("t"), { name: "TimeoutError" })), "timeout"],
    ["non-JSON responses", () => Promise.resolve(new Response("<html>", { status: 200 })), "invalid_output"],
    ["missing content", () => Promise.resolve(new Response(JSON.stringify({ choices: [] }), { status: 200 })), "invalid_output"],
    ["prose instead of JSON", () => completion("Sure! The category is billing."), "invalid_output"],
  ])("maps %s to %s", async (_name, answer, code) => {
    const error = await provider(answer).generateObject(request).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AiProviderError);
    expect((error as AiProviderError).code).toBe(code);
    expect((error as AiProviderError).message).not.toContain("<ticket>");
  });
});
