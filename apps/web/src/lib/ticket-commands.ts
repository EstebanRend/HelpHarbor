import {
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  IDEMPOTENCY_KEY_HEADER,
  MacroRenderSchema,
  TicketDetailSchema,
  TicketPrioritySchema,
  TicketReplyResultSchema,
  VersionConflictLatestSchema,
  type MacroRender,
  type MessageKind,
  type TicketDetail,
  type TicketPriority,
  type TicketReplyInput,
  type TicketReplyResult,
  type TicketStatus,
  type TicketTimelineEntry,
  type TicketUpdate,
  type VersionConflictLatest,
} from "@helpharbor/contracts";
import { PRIORITY_LABELS, STATUS_LABELS } from "./tickets";

/** Outcome of a ticket command sent from the browser. */
export type CommandResult<T> =
  | { state: "ok"; data: T }
  /** Someone changed the ticket first; `latest` shows what changed. */
  | { state: "conflict"; latest: VersionConflictLatest | null }
  | { state: "unauthenticated" }
  | { state: "failed"; status: number; code: string };

/** The `ETag` the API sends for one ticket version; commands send it back as `If-Match`. */
export function ticketEtag(ticketId: string, version: number): string {
  return `"${ticketId}.${version}"`;
}

/** One key per draft: kept across retries of the same text, replaced when the draft changes. */
export function newIdempotencyKey(random: () => string = () => crypto.randomUUID()): string {
  return `reply-${random()}`;
}

interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

async function send<T>(
  method: "POST" | "PATCH",
  path: string,
  body: unknown,
  headers: Record<string, string>,
  csrfToken: string,
  schema: Parser<T>,
  fetchImpl: typeof fetch,
): Promise<CommandResult<T>> {
  let response: Response;
  try {
    response = await fetchImpl(path, {
      method,
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        [CSRF_HEADER_NAME]: csrfToken,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  } catch {
    return { state: "failed", status: 0, code: "network_error" };
  }
  const json: unknown = await response.json().catch(() => null);
  if (response.ok) {
    const parsed = schema.safeParse(json);
    return parsed.success ? { state: "ok", data: parsed.data } : { state: "failed", status: response.status, code: "unexpected_payload" };
  }
  if (response.status === 401) return { state: "unauthenticated" };
  const code = ErrorEnvelopeSchema.safeParse(json).data?.error.code ?? "request_failed";
  if (code === "version_conflict") {
    const latest = VersionConflictLatestSchema.safeParse((json as { latest?: unknown } | null)?.latest);
    return { state: "conflict", latest: latest.success ? latest.data : null };
  }
  return { state: "failed", status: response.status, code };
}

export function sendReply(
  ticketId: string,
  version: number,
  idempotencyKey: string,
  reply: TicketReplyInput,
  csrfToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CommandResult<TicketReplyResult>> {
  return send(
    "POST",
    `/api/v1/tickets/${encodeURIComponent(ticketId)}/messages`,
    reply,
    { "if-match": ticketEtag(ticketId, version), [IDEMPOTENCY_KEY_HEADER]: idempotencyKey },
    csrfToken,
    TicketReplyResultSchema,
    fetchImpl,
  );
}

/** Fills a macro in for this ticket on the server; nothing is sent. */
export async function renderMacro(
  ticketId: string,
  macroId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CommandResult<MacroRender>> {
  let response: Response;
  try {
    response = await fetchImpl(
      `/api/v1/tickets/${encodeURIComponent(ticketId)}/macros/${encodeURIComponent(macroId)}/render`,
      { credentials: "same-origin", headers: { accept: "application/json" }, cache: "no-store" },
    );
  } catch {
    return { state: "failed", status: 0, code: "network_error" };
  }
  const json: unknown = await response.json().catch(() => null);
  if (response.ok) {
    const parsed = MacroRenderSchema.safeParse(json);
    return parsed.success ? { state: "ok", data: parsed.data } : { state: "failed", status: response.status, code: "unexpected_payload" };
  }
  if (response.status === 401) return { state: "unauthenticated" };
  return { state: "failed", status: response.status, code: ErrorEnvelopeSchema.safeParse(json).data?.error.code ?? "request_failed" };
}

export interface ComposerDraft {
  kind: MessageKind;
  text: string;
  statusAfter: TicketStatus | "";
}

/**
 * Puts a rendered macro into the draft: an empty draft takes the macro text,
 * otherwise it is added below what the agent already wrote. The macro's kind
 * and status are taken only when the ticket can move there now.
 */
export function applyMacro(draft: ComposerDraft, macro: MacroRender): { draft: ComposerDraft; note: string | null } {
  const text = draft.text.trim() === "" ? macro.bodyText : `${draft.text.replace(/\s+$/u, "")}\n\n${macro.bodyText}`;
  const statusAfter = macro.statusAfter !== null && macro.statusAfterAllowed ? macro.statusAfter : draft.statusAfter;
  const note =
    macro.statusAfter !== null && !macro.statusAfterAllowed
      ? `The macro would set the status to ${STATUS_LABELS[macro.statusAfter]}, which this ticket can't move to now; the status was left as it was.`
      : null;
  return { draft: { kind: macro.kind, text, statusAfter }, note };
}

export function updateTicket(
  ticketId: string,
  version: number,
  update: TicketUpdate,
  csrfToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CommandResult<TicketDetail>> {
  return send(
    "PATCH",
    `/api/v1/tickets/${encodeURIComponent(ticketId)}`,
    update,
    { "if-match": ticketEtag(ticketId, version) },
    csrfToken,
    TicketDetailSchema,
    fetchImpl,
  );
}

/** Only the fields the agent actually changed, so a save never overwrites what it did not touch. */
export function changedFields(
  current: Pick<TicketDetail, "status" | "priority" | "assigneeId">,
  form: { status: TicketStatus; priority: TicketPriority; assigneeId: string | null },
): TicketUpdate | null {
  const update: TicketUpdate = {};
  if (form.status !== current.status) update.status = form.status;
  if (form.priority !== current.priority) update.priority = form.priority;
  if (form.assigneeId !== current.assigneeId) update.assigneeId = form.assigneeId;
  return Object.keys(update).length === 0 ? null : update;
}

/** What the console says when a command is refused. */
export function commandErrorMessage(code: string): string {
  switch (code) {
    case "ticket_closed":
      return "This ticket is closed and can no longer change. If the customer writes back, a follow-up ticket opens.";
    case "invalid_transition":
      return "The ticket can't move to that status from where it is now.";
    case "reopen_window_expired":
      return "This ticket was solved too long ago to reopen. Close it, or wait for the customer to write back.";
    case "forbidden":
      return "Only leads and admins can assign tickets to someone else.";
    case "invalid_assignee":
      return "That person is no longer a member of this workspace.";
    case "idempotency_key_reused":
      return "This draft was already sent with different text. Reload the ticket before sending again.";
    case "validation_failed":
      return "Write a message before sending.";
    case "not_found":
      return "This ticket no longer exists in the current workspace.";
    case "rendered_macro_too_long":
      return "Filled in for this ticket the macro is too long to send. Shorten the macro or write the reply yourself.";
    case "network_error":
      return "Can't reach HelpHarbor. Your text is kept; try again.";
    default:
      return "That didn't work. Your text is kept; try again in a moment.";
  }
}

/** Explains a version conflict in terms of what the agent missed. */
export function conflictMessage(
  latest: VersionConflictLatest | null,
  seenMessageCount: number,
  afterword = "Your text is kept.",
): string {
  if (!latest) return `Someone else changed this ticket. It has been reloaded; review it and try again. ${afterword}`;
  const newMessages = latest.ticket.messageCount - seenMessageCount;
  const what =
    newMessages > 0
      ? `${newMessages} new message${newMessages === 1 ? "" : "s"} arrived`
      : "someone changed the ticket's properties";
  return `While you were working, ${what}. The ticket has been reloaded; review it and try again. ${afterword}`;
}

/** Timeline row text, e.g. "changed status from Open to Solved". */
export function describeTimelineEntry(
  entry: TicketTimelineEntry,
  names: ReadonlyMap<string, string>,
  currentUserId: string,
): string {
  const person = (id: string | null) =>
    id === null ? "nobody" : id === currentUserId ? "you" : (names.get(id) ?? "a former member");
  const status = (s: string | null) => (s && s in STATUS_LABELS ? STATUS_LABELS[s as TicketStatus] : "unknown");
  const priority = (p: string | null) =>
    p && (TicketPrioritySchema.options as readonly string[]).includes(p) ? PRIORITY_LABELS[p as TicketPriority] : "unknown";

  switch (entry.type) {
    case "ticket.created":
      return "opened the ticket by email";
    case "message.received":
      return "wrote in by email";
    case "message.sent":
      return "sent a public reply";
    case "note.added":
      return "added an internal note";
    case "ticket.status_changed":
      return `changed status from ${status(entry.from)} to ${status(entry.to)}`;
    case "ticket.priority_changed":
      return `changed priority from ${priority(entry.from)} to ${priority(entry.to)}`;
    case "ticket.assigned":
      if (entry.to === null) return `unassigned ${person(entry.from)}`;
      return entry.from === null ? `assigned ${person(entry.to)}` : `reassigned from ${person(entry.from)} to ${person(entry.to)}`;
    case "sla.retargeted":
      return `moved the SLA targets from the ${priority(entry.from)} to the ${priority(entry.to)} policy`;
    case "sla.breached":
      return entry.to === "firstResponse" ? "recorded a missed first-response target" : "recorded a missed resolution target";
  }
}
