import {
  TicketViewSchema,
  type MessageKind,
  type TicketMessage,
  type TicketPriority,
  type TicketStatus,
  type TicketView,
} from "@helpharbor/contracts";

/** Queue views in the order the console lists them. */
export const QUEUE_VIEWS: ReadonlyArray<{ view: TicketView; label: string }> = [
  { view: "active", label: "Active" },
  { view: "mine", label: "Mine" },
  { view: "unassigned", label: "Unassigned" },
  { view: "waiting", label: "Waiting" },
  { view: "done", label: "Done" },
  { view: "all", label: "All" },
];

export const STATUS_LABELS: Readonly<Record<TicketStatus, string>> = {
  new: "New",
  open: "Open",
  pending_customer: "Pending customer",
  on_hold: "On hold",
  solved: "Solved",
  closed: "Closed",
};

export const PRIORITY_LABELS: Readonly<Record<TicketPriority, string>> = {
  low: "Low",
  normal: "Normal",
  high: "High",
  urgent: "Urgent",
};

/** Which messages the conversation shows; public and internal can be read on their own. */
export type MessageFilter = "all" | MessageKind;

export interface ConsoleState {
  view: TicketView;
  /** Queue page cursor; absent on the first page. */
  cursor?: string;
  /** Selected ticket id. */
  ticket?: string;
  /** Conversation page cursor. */
  messages?: string;
  show: MessageFilter;
}

type SearchParams = Record<string, string | string[] | undefined>;

const OBJECT_ID = /^[a-f0-9]{24}$/;
const CURSOR = /^[A-Za-z0-9_-]{1,512}$/;

function single(params: SearchParams, key: string): string | undefined {
  const value = params[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * Reads the console state from the URL. Anything malformed falls back to the
 * default instead of being sent to the API, so a hand-edited link still opens.
 */
export function parseConsoleState(params: SearchParams): ConsoleState {
  const view = TicketViewSchema.safeParse(single(params, "view"));
  const cursor = single(params, "cursor");
  const ticket = single(params, "ticket");
  const messages = single(params, "messages");
  const show = single(params, "show");
  return {
    view: view.success ? view.data : "active",
    ...(cursor && CURSOR.test(cursor) ? { cursor } : {}),
    ...(ticket && OBJECT_ID.test(ticket) ? { ticket } : {}),
    ...(ticket && OBJECT_ID.test(ticket) && messages && CURSOR.test(messages) ? { messages } : {}),
    show: show === "public" || show === "internal" ? show : "all",
  };
}

/** Link to a console state; defaults are left out so URLs stay short. */
export function consoleHref(state: Partial<ConsoleState>): string {
  const query = new URLSearchParams();
  if (state.view && state.view !== "active") query.set("view", state.view);
  if (state.cursor) query.set("cursor", state.cursor);
  if (state.ticket) query.set("ticket", state.ticket);
  if (state.ticket && state.messages) query.set("messages", state.messages);
  if (state.ticket && state.show && state.show !== "all") query.set("show", state.show);
  const qs = query.toString();
  return qs ? `/console?${qs}` : "/console";
}

export function filterMessages(messages: readonly TicketMessage[], show: MessageFilter): TicketMessage[] {
  return show === "all" ? [...messages] : messages.filter((m) => m.kind === show);
}

export function countByKind(messages: readonly TicketMessage[]): Record<MessageKind, number> {
  const counts: Record<MessageKind, number> = { public: 0, internal: 0 };
  for (const message of messages) counts[message.kind] += 1;
  return counts;
}

/** Who can see a message, in the words the console shows above it. */
export function audienceLabel(message: Pick<TicketMessage, "kind" | "authorType">): string {
  if (message.kind === "internal") return "Internal note · only your team can see this";
  return message.authorType === "customer" ? "From the customer" : "Public reply · sent to the customer";
}

export function assigneeLabel(assigneeId: string | null, currentUserId: string): string {
  if (assigneeId === null) return "Unassigned";
  return assigneeId === currentUserId ? "You" : "Another teammate";
}

/** Date and time in the workspace's time zone, e.g. "28 Nov 2026, 09:15". */
export function formatDateTime(iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

/** Short age for the queue: "now", "12 min", "5 h", "3 d", then the date. */
export function formatAge(iso: string, now: Date, timeZone: string): string {
  const minutes = Math.floor((now.getTime() - new Date(iso).getTime()) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)} h`;
  if (minutes < 14 * 24 * 60) return `${Math.floor(minutes / (24 * 60))} d`;
  return new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short" }).format(new Date(iso));
}

/**
 * Document for the sandboxed iframe that shows a message's formatted version.
 * The API already sanitized the HTML; the iframe (no scripts, no same-origin)
 * and this CSP are a second line of defence, and block remote loads.
 */
export function formattedMessageDocument(sanitizedHtml: string): string {
  return [
    "<!doctype html><html><head><meta charset=\"utf-8\">",
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
    "<base target=\"_blank\">",
    "<style>body{font:14px/1.5 system-ui,sans-serif;margin:0.5rem;color:#1c2430}a{color:#1f5fbf}</style>",
    `</head><body>${sanitizedHtml}</body></html>`,
  ].join("");
}
