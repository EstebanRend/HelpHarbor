import { describe, expect, it, vi } from "vitest";
import type { KbArticleDetail } from "@helpharbor/contracts";
import { kbListQuery, readKbListState, readVersionParam, sendKbCommand } from "./kb";

const article: KbArticleDetail = {
  id: "6741a00000000000000000aa",
  title: "Invoices",
  latestVersion: 2,
  latestStatus: "draft",
  publishedVersion: 1,
  version: 5,
  updatedAt: "2026-12-09T10:00:00.000Z",
  latest: null,
  published: null,
  allowedActions: ["edit", "submit"],
};

describe("list state", () => {
  it("keeps known filters and drops the rest", () => {
    expect(readKbListState({ status: "in_review", q: "  invoice " })).toEqual({ status: "in_review", q: "invoice" });
    expect(readKbListState({ status: "superseded" })).toEqual({ status: null, q: "" });
    expect(kbListQuery({ status: "draft", q: "pdf export" })).toBe("?status=draft&q=pdf+export");
    expect(kbListQuery({ status: null, q: "" })).toBe("");
  });

  it("reads only positive version numbers", () => {
    expect(readVersionParam("3")).toBe(3);
    expect([readVersionParam("0"), readVersionParam("2x"), readVersionParam(undefined)]).toEqual([null, null, null]);
  });
});

describe("sendKbCommand", () => {
  const ok = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it("sends If-Match and CSRF with workflow steps, and no body for submit", async () => {
    const fetchImpl = ok(article);
    const result = await sendKbCommand(article, { action: "submit" }, "csrf-1", fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ state: "ok", article });
    const [path, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe(`/api/v1/kb/articles/${article.id}/submit`);
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
    expect(init.headers).toMatchObject({ "if-match": `"${article.id}.5"`, "x-csrf-token": "csrf-1" });
  });

  it("creates without If-Match", async () => {
    const fetchImpl = ok(article, 201);
    await sendKbCommand(null, { action: "create", input: { title: "T", bodyMarkdown: "B" } }, "c", fetchImpl as unknown as typeof fetch);
    const [path, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect([path, init.method, init.body]).toEqual(["/api/v1/kb/articles", "POST", '{"title":"T","bodyMarkdown":"B"}']);
    expect(init.headers).not.toHaveProperty("if-match");
  });

  it("returns the latest article on a version conflict and the code on refusals", async () => {
    const conflict = ok({ error: { code: "version_conflict", message: "changed" }, latest: { ...article, version: 6 } }, 409);
    expect(await sendKbCommand(article, { action: "publish" }, "c", conflict as unknown as typeof fetch)).toEqual({
      state: "conflict",
      latest: { ...article, version: 6 },
    });
    const refused = ok({ error: { code: "reviewer_is_author", message: "Someone else must publish" } }, 409);
    expect(await sendKbCommand(article, { action: "publish" }, "c", refused as unknown as typeof fetch)).toEqual({
      state: "failed",
      status: 409,
      code: "reviewer_is_author",
      message: "Someone else must publish",
    });
  });
});
