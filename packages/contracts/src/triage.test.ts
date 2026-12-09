import { describe, expect, it } from "vitest";
import { maskPii } from "./masking";
import { TRIAGE_CATEGORY_IDS, TRIAGE_DECISION_REASON_MAX, TRIAGE_RULES, TriageDecisionSchema, guessLanguage, matchTriageRules, parseTriageOutput } from "./triage";

describe("maskPii", () => {
  it("masks emails, Luhn-valid card numbers and phone numbers", () => {
    const text = "Mail dana.pike@northwind.example, card 4111 1111 1111 1111, call +1 (415) 555-0100 or 0034 600 123 456.";
    expect(maskPii(text)).toBe("Mail [email], card [card], call [phone] or [phone].");
  });

  it("leaves short numbers, amounts and long references that fail Luhn alone", () => {
    expect(maskPii("Order 4521 cost 129.99 EUR on plan 3")).toBe("Order 4521 cost 129.99 EUR on plan 3");
    expect(maskPii("ref 4111111111111112")).toBe("ref 4111111111111112");
  });
});

describe("matchTriageRules", () => {
  it("decides outages and sign-in problems by rule, first match wins", () => {
    expect(matchTriageRules("The dashboard is down for everyone since 9:00")).toMatchObject({ ruleId: "TRIAGE-URGENT-01", category: "outage", priority: "urgent" });
    expect(matchTriageRules("I CANNOT LOG IN after the update")).toMatchObject({ ruleId: "TRIAGE-URGENT-02", category: "account_access", priority: "high" });
    // Security comes before billing even when both match.
    expect(matchTriageRules("Someone hacked my account and asked for a refund")?.ruleId).toBe("TRIAGE-SEC-01");
  });

  it("returns null when no rule matches, leaving the ticket to the model", () => {
    expect(matchTriageRules("How do I export my contacts to CSV?")).toBeNull();
  });

  it("only names allowlisted categories", () => {
    for (const rule of TRIAGE_RULES) expect(TRIAGE_CATEGORY_IDS).toContain(rule.category);
  });
});

describe("parseTriageOutput", () => {
  const valid = { categoryId: "how_to", priority: "low", language: "en", confidence: 0.7, reasons: ["Asks how to export"] };

  it("accepts allowlisted output", () => {
    expect(parseTriageOutput(valid)).toEqual({ ok: true, output: valid });
  });

  it("tells broken output from an unknown category", () => {
    expect(parseTriageOutput({ ...valid, categoryId: "refunds_vip" })).toEqual({ ok: false, code: "unknown_category" });
    expect(parseTriageOutput({ ...valid, priority: "critical" })).toEqual({ ok: false, code: "invalid_output" });
    expect(parseTriageOutput({ ...valid, confidence: 1.5 })).toEqual({ ok: false, code: "invalid_output" });
    expect(parseTriageOutput({ ...valid, status: "solved" })).toEqual({ ok: false, code: "invalid_output" });
    expect(parseTriageOutput("billing")).toEqual({ ok: false, code: "invalid_output" });
  });
});

describe("guessLanguage", () => {
  it("recognises clear cases and gives up on short or mixed text", () => {
    expect(guessLanguage("Hola, no puedo entrar a mi cuenta, por favor ayuda con la factura")).toBe("es");
    expect(guessLanguage("Hello, I have a problem with my invoice and the export is not working")).toBe("en");
    expect(guessLanguage("Bonjour, je ne peux pas me connecter à mon compte, merci")).toBe("fr");
    expect(guessLanguage("Invoice?")).toBe("und");
  });
});

describe("TriageDecisionSchema", () => {
  it("accepts accept and reject with an optional trimmed reason", () => {
    expect(TriageDecisionSchema.parse({ decision: "accept" })).toEqual({ decision: "accept" });
    expect(TriageDecisionSchema.parse({ decision: "reject" })).toEqual({ decision: "reject" });
    expect(TriageDecisionSchema.parse({ decision: "reject", reason: "  Not billing  " })).toEqual({ decision: "reject", reason: "Not billing" });
  });

  it("refuses smuggled fields, reasons on accept and over-long reasons", () => {
    expect(TriageDecisionSchema.safeParse({ decision: "accept", priority: "low" }).success).toBe(false);
    expect(TriageDecisionSchema.safeParse({ decision: "accept", reason: "because" }).success).toBe(false);
    expect(TriageDecisionSchema.safeParse({ decision: "reject", reason: "x".repeat(TRIAGE_DECISION_REASON_MAX + 1) }).success).toBe(false);
    expect(TriageDecisionSchema.safeParse({ decision: "maybe" }).success).toBe(false);
  });
});
