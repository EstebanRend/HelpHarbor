import { describe, expect, it } from "vitest";
import { KbArticleInputSchema, KbReturnInputSchema, kbAllowedActions } from "./kb";

describe("KbArticleInputSchema", () => {
  it("normalises spacing in the title and line endings in the body", () => {
    expect(KbArticleInputSchema.parse({ title: "  Reset   your\tpassword ", bodyMarkdown: "\r\n# Steps\r\n\r\n1. Open\r\n" })).toEqual({
      title: "Reset your password",
      bodyMarkdown: "# Steps\n\n1. Open",
    });
  });

  it("refuses blank text, long titles and unknown fields", () => {
    expect(KbArticleInputSchema.safeParse({ title: " ", bodyMarkdown: "x" }).success).toBe(false);
    expect(KbArticleInputSchema.safeParse({ title: "x", bodyMarkdown: "  \n " }).success).toBe(false);
    expect(KbArticleInputSchema.safeParse({ title: "x".repeat(161), bodyMarkdown: "x" }).success).toBe(false);
    expect(KbArticleInputSchema.safeParse({ title: "x", bodyMarkdown: "x", status: "published" }).success).toBe(false);
  });

  it("requires a note when returning a version", () => {
    expect(KbReturnInputSchema.safeParse({ note: "   " }).success).toBe(false);
    expect(KbReturnInputSchema.parse({ note: " Add the 2FA step " })).toEqual({ note: "Add the 2FA step" });
  });
});

describe("kbAllowedActions", () => {
  const editor = { id: "a", canDraft: true, canPublish: false };
  const lead = { id: "b", canDraft: true, canPublish: true };
  const agent = { id: "c", canDraft: false, canPublish: false };

  it("lets editors edit and submit drafts, and edit published articles (as a new draft)", () => {
    expect(kbAllowedActions({ status: "draft", editedById: "a" }, editor)).toEqual(["edit", "submit"]);
    expect(kbAllowedActions({ status: "published", editedById: "a" }, editor)).toEqual(["edit"]);
    expect(kbAllowedActions({ status: "in_review", editedById: "a" }, editor)).toEqual([]);
  });

  it("lets a reviewer publish only versions someone else wrote; they may always return them", () => {
    expect(kbAllowedActions({ status: "in_review", editedById: "a" }, lead)).toEqual(["return", "publish"]);
    expect(kbAllowedActions({ status: "in_review", editedById: "b" }, lead)).toEqual(["return"]);
  });

  it("gives agents nothing", () => {
    for (const status of ["draft", "in_review", "published"] as const) {
      expect(kbAllowedActions({ status, editedById: "a" }, agent)).toEqual([]);
    }
  });
});
