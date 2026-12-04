import {
  AssigneeListResponseSchema,
  MacroListResponseSchema,
  MessageListResponseSchema,
  TicketDetailSchema,
  TicketListResponseSchema,
  TicketTimelineResponseSchema,
  type AssigneeListResponse,
  type MacroListResponse,
  type MessageListResponse,
  type TicketDetail,
  type TicketListResponse,
  type TicketTimelineResponse,
  type TicketView,
} from "@helpharbor/contracts";

/** Outcome of one API read. Never throws: the console shows each failure in place. */
export type ApiRead<T> =
  | { state: "ok"; data: T }
  | { state: "unauthenticated" }
  | { state: "not_found" }
  | { state: "error"; reason: string };

export type ApiGet = (path: string) => Promise<Response>;

/** The part of a Zod schema used here; keeps the web app off a direct zod dependency. */
interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

async function read<T>(get: ApiGet, path: string, schema: Parser<T>): Promise<ApiRead<T>> {
  let response: Response;
  try {
    response = await get(path);
  } catch {
    return { state: "error", reason: "The API is unreachable." };
  }
  if (response.status === 401) return { state: "unauthenticated" };
  if (response.status === 404) return { state: "not_found" };
  if (!response.ok) return { state: "error", reason: `The API answered HTTP ${response.status}.` };
  const parsed = schema.safeParse(await response.json().catch(() => null));
  return parsed.success ? { state: "ok", data: parsed.data } : { state: "error", reason: "The API returned an unexpected payload." };
}

export function loadQueue(get: ApiGet, view: TicketView, cursor?: string): Promise<ApiRead<TicketListResponse>> {
  const query = new URLSearchParams({ view });
  if (cursor) query.set("cursor", cursor);
  return read(get, `/api/v1/tickets?${query.toString()}`, TicketListResponseSchema);
}

export function loadTicket(get: ApiGet, id: string): Promise<ApiRead<TicketDetail>> {
  return read(get, `/api/v1/tickets/${encodeURIComponent(id)}`, TicketDetailSchema);
}

export function loadMessages(get: ApiGet, id: string, cursor?: string): Promise<ApiRead<MessageListResponse>> {
  const query = cursor ? `?${new URLSearchParams({ cursor }).toString()}` : "";
  return read(get, `/api/v1/tickets/${encodeURIComponent(id)}/messages${query}`, MessageListResponseSchema);
}

/** First page of the ticket's history (up to 200 entries, oldest first). */
export function loadTimeline(get: ApiGet, id: string): Promise<ApiRead<TicketTimelineResponse>> {
  return read(get, `/api/v1/tickets/${encodeURIComponent(id)}/events?limit=200`, TicketTimelineResponseSchema);
}

export function loadAssignees(get: ApiGet): Promise<ApiRead<AssigneeListResponse>> {
  return read(get, "/api/v1/tenant/assignees", AssigneeListResponseSchema);
}

/** The workspace's shared macros, for the composer's picker. */
export function loadMacros(get: ApiGet): Promise<ApiRead<MacroListResponse>> {
  return read(get, "/api/v1/macros", MacroListResponseSchema);
}
