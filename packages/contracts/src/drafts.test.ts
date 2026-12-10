import { describe, expect, it } from "vitest";
import {
  KB_CHUNK_MAX_CHARS,
  ReplyDraftSchema,
  checkDraftCitations,
  chunkKbArticle,
  parseDraftOutput,
  searchTerms,
} from "./drafts";

describe("chunkKbArticle", () => {
  it("keeps one chunk per heading section, headed by the nearest heading", () => {
    const chunks = chunkKbArticle(
      "Refunds",
      "Annual plans are refunded pro rata.\n\n## Monthly plans\nMonthly plans are not refunded.\n\n### Exceptions\nOutages count.",
    );
    expect(chunks).toEqual([
      { index: 0, heading: "Refunds", text: "Annual plans are refunded pro rata." },
      { index: 1, heading: "Monthly plans", text: "Monthly plans are not refunded." },
      { index: 2, heading: "Exceptions", text: "Outages count." },
    ]);
  });

  it("treats headings inside fenced code as text and skips empty sections", () => {
    const chunks = chunkKbArticle("Config", "## Empty\n\n## Example\n```\n# not a heading\n```");
    expect(chunks).toEqual([{ index: 0, heading: "Example", text: "```\n# not a heading\n```" }]);
  });

  it("packs paragraphs up to the limit and splits long ones at sentences", () => {
    const sentence = "This sentence is exactly about forty chars. ";
    const long = sentence.repeat(60).trim();
    const chunks = chunkKbArticle("Long", `${long}\n\nShort tail.`);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) expect(chunk.text.length).toBeLessThanOrEqual(KB_CHUNK_MAX_CHARS);
    expect(chunks.map((c) => c.index)).toEqual(chunks.map((_c, i) => i));
    expect(chunks.at(-1)!.text.endsWith("Short tail.")).toBe(true);
    // Same input, same chunks.
    expect(chunkKbArticle("Long", `${long}\n\nShort tail.`)).toEqual(chunks);
  });

  it("hard-cuts a single sentence longer than the limit", () => {
    const chunks = chunkKbArticle("x", "a".repeat(25), 10);
    expect(chunks.map((c) => c.text.length)).toEqual([10, 10, 5]);
  });
});

describe("searchTerms", () => {
  it("folds case and accents, drops stop words and trims plurals", () => {
    expect(searchTerms("How do I download my Invoices? ¿Cómo descargo la factura?")).toEqual([
      "download", "invoice", "descargo", "factura",
    ]);
  });
});

describe("checkDraftCitations", () => {
  it("accepts markers before or after the full stop and flags uncited statements", () => {
    const check = checkDraftCitations(
      "Hi Dana,\n\nAnnual plans are refunded pro rata [1]. Invoices are under Billing. [2]\nWe also offer a free month for everyone.\nCould you send the invoice number?",
      2,
    );
    expect(check).toEqual({
      markers: [1, 2],
      forged: [],
      uncitedSentences: ["We also offer a free month for everyone."],
    });
  });

  it("reports markers outside the supplied sources", () => {
    expect(checkDraftCitations("Refunds take five days [3]. Billing [0] works [1].", 2)).toMatchObject({ markers: [1], forged: [0, 3] });
  });
});

describe("parseDraftOutput", () => {
  it("returns the draft with its citation check", () => {
    const parsed = parseDraftOutput({ body: "Refunds are pro rata [1].", unsupportedQuestions: [] }, 1);
    expect(parsed).toMatchObject({ ok: true, markers: [1], uncitedSentences: [] });
  });

  it("refuses broken shapes, extra fields, forged and missing citations", () => {
    expect(parseDraftOutput({ body: "x [1]" }, 1)).toEqual({ ok: false, code: "invalid_output" });
    expect(parseDraftOutput({ body: "x [1]", unsupportedQuestions: [], status: "sent" }, 1)).toEqual({ ok: false, code: "invalid_output" });
    expect(parseDraftOutput({ body: "Refunds are instant [4].", unsupportedQuestions: [] }, 2)).toEqual({ ok: false, code: "invalid_citation", forged: [4] });
    expect(parseDraftOutput({ body: "Refunds are instant for every plan.", unsupportedQuestions: [] }, 2)).toEqual({ ok: false, code: "invalid_citation", forged: [] });
  });
});

describe("ReplyDraftSchema", () => {
  it("only carries the review label", () => {
    const draft = {
      id: "65f000000000000000000001",
      ticketId: "65f000000000000000000002",
      ticketVersion: 1,
      status: "no_coverage",
      label: "AI draft – review before sending",
      body: null,
      citations: [],
      uncitedSentences: [],
      unsupportedQuestions: [],
      failureCode: null,
      retrieval: { mode: "local", embeddingModel: "mock-embed-1", sources: 0 },
      model: null,
      createdAt: new Date(0).toISOString(),
    };
    expect(ReplyDraftSchema.parse(draft)).toEqual(draft);
    expect(ReplyDraftSchema.safeParse({ ...draft, label: "Ready to send" }).success).toBe(false);
  });
});
