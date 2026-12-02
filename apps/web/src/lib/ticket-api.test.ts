import { describe, expect, it } from "vitest";
import { loadMessages, loadQueue, loadTicket, type ApiGet } from "./ticket-api";

const ID = "6741a0000000000000000abc";

function recorder(response: Response | Error) {
  const paths: string[] = [];
  const get: ApiGet = async (path) => {
    paths.push(path);
    if (response instanceof Error) throw response;
    return response;
  };
  return { get, paths };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("ticket API loaders", () => {
  it("builds the queue, ticket and message URLs", async () => {
    const { get, paths } = recorder(json({ view: "mine", tickets: [], nextCursor: null }));
    await loadQueue(get, "mine");
    await loadQueue(get, "all", "abc");
    await loadTicket(get, ID);
    await loadMessages(get, ID);
    await loadMessages(get, ID, "m1");
    expect(paths).toEqual([
      "/api/v1/tickets?view=mine",
      "/api/v1/tickets?view=all&cursor=abc",
      `/api/v1/tickets/${ID}`,
      `/api/v1/tickets/${ID}/messages`,
      `/api/v1/tickets/${ID}/messages?cursor=m1`,
    ]);
  });

  it("parses a queue page", async () => {
    const result = await loadQueue(recorder(json({ view: "mine", tickets: [], nextCursor: null })).get, "mine");
    expect(result).toEqual({ state: "ok", data: { view: "mine", tickets: [], nextCursor: null } });
  });

  it("maps 401, 404, other errors, bad payloads and network failures", async () => {
    expect(await loadTicket(recorder(json({}, 401)).get, ID)).toEqual({ state: "unauthenticated" });
    expect(await loadTicket(recorder(json({}, 404)).get, ID)).toEqual({ state: "not_found" });
    expect(await loadTicket(recorder(json({}, 500)).get, ID)).toEqual({ state: "error", reason: "The API answered HTTP 500." });
    expect(await loadTicket(recorder(json({ id: ID })).get, ID)).toEqual({
      state: "error",
      reason: "The API returned an unexpected payload.",
    });
    expect(await loadQueue(recorder(new Error("ECONNREFUSED")).get, "all")).toEqual({
      state: "error",
      reason: "The API is unreachable.",
    });
  });
});
