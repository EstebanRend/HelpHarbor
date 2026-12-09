import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MockAiProvider } from "./mock-ai.provider";
import { baselineOf, evaluateTriage, LabelledSetSchema, renderBaselineTables, type TriageBaseline } from "./triage-eval";

const FIXTURES = join(__dirname, "../../fixtures/triage");
const BASELINE_FILE = join(FIXTURES, "baseline.json");
const DOC_FILE = join(__dirname, "../../../../docs/ai/triage-and-knowledge-base.md");
const START = "<!-- triage-baseline:start -->";
const END = "<!-- triage-baseline:end -->";

/**
 * The recorded baseline must be what the current rules, prompt and mock
 * produce on the labelled set, and the doc must show it. After an intended
 * change, rewrite both with `TRIAGE_BASELINE_WRITE=1 pnpm --filter @helpharbor/api test triage-eval`.
 */
describe("triage baseline on the labelled synthetic set", () => {
  const set = LabelledSetSchema.parse(JSON.parse(readFileSync(join(FIXTURES, "labelled-tickets.json"), "utf8")));
  const write = process.env.TRIAGE_BASELINE_WRITE === "1";

  it("has 150 distinct, labelled tickets covering every category and several languages", () => {
    expect(set.cases).toHaveLength(150);
    expect(new Set(set.cases.map((c) => c.id)).size).toBe(150);
    expect(new Set(set.cases.map((c) => `${c.subject}\n${c.body}`)).size).toBe(150);
    expect(new Set(set.cases.map((c) => c.label.category)).size).toBe(8);
    expect(new Set(set.cases.map((c) => c.label.language)).size).toBeGreaterThanOrEqual(4);
  });

  it("matches the recorded baseline and the table in the docs", async () => {
    const provider = new MockAiProvider();
    const baseline = baselineOf(set.labelVersion, provider, await evaluateTriage(set.cases, provider, 1_000));
    const tables = renderBaselineTables(baseline);
    const doc = readFileSync(DOC_FILE, "utf8");
    const [before, rest] = doc.split(START);
    const after = rest?.split(END)[1];
    expect(before !== undefined && after !== undefined).toBe(true);

    if (write) {
      writeFileSync(BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`);
      writeFileSync(DOC_FILE, `${before}${START}\n${tables}\n${END}${after}`);
    }
    const recorded = JSON.parse(readFileSync(BASELINE_FILE, "utf8")) as TriageBaseline;
    expect(baseline).toEqual(recorded);
    expect(readFileSync(DOC_FILE, "utf8")).toContain(`${START}\n${tables}\n${END}`);
  });

  it("is deterministic and never fails with the mock", async () => {
    const provider = new MockAiProvider();
    const [a, b] = [await evaluateTriage(set.cases, provider, 1_000), await evaluateTriage(set.cases, provider, 1_000)];
    expect(a).toEqual(b);
    expect(a.decided.failed).toBe(0);
    expect(a.decided.rules + a.decided.model).toBe(150);
  });

  it("counts every ticket as failed without a provider when no rule matches", async () => {
    const metrics = await evaluateTriage(set.cases, null, 1_000);
    expect(metrics.decided.model).toBe(0);
    expect(metrics.decided.failed).toBe(150 - metrics.decided.rules);
    expect(metrics.categoryMistakes.filter((m) => m.source === "failed").every((m) => m.got === "ai_disabled")).toBe(true);
  });
});
