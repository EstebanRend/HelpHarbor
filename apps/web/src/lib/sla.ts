import {
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  SLA_WEEKDAYS,
  SlaCalendarResponseSchema,
  slaCalendarEtag,
  type SlaCalendar,
  type BusinessWindow,
  type SlaCalendarInputBody,
  type SlaPolicy,
  type SlaTarget,
  type SlaTargetName,
  type SlaWeekday,
  type TicketPriority,
  type TicketSla,
} from "@helpharbor/contracts";
import { addBusinessMinutes, calendarIssues, instantOfWallTime, isValidTimeZone, type CalendarIssue } from "@helpharbor/sla-engine";

const MINUTE = 60_000;

export const SLA_TARGET_LABELS: Readonly<Record<SlaTargetName, string>> = {
  firstResponse: "First response",
  resolution: "Resolution",
};

export const WEEKDAY_LABELS: Readonly<Record<SlaWeekday, string>> = {
  mon: "Monday",
  tue: "Tuesday",
  wed: "Wednesday",
  thu: "Thursday",
  fri: "Friday",
  sat: "Saturday",
  sun: "Sunday",
};

/** "45 min", "2 h 5 min", "3 d 4 h" (days only from 48 h, and only for wall-clock spans). */
export function formatDuration(ms: number, { days = true } = {}): string {
  const minutes = Math.max(0, Math.round(ms / MINUTE));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (days && hours >= 48) {
    const rest = hours % 24;
    return rest ? `${Math.floor(hours / 24)} d ${rest} h` : `${Math.floor(hours / 24)} d`;
  }
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** ok: on track · soon: due within an hour (or a quarter of the target) · breached: running past due · paused · met · missed */
export type SlaTone = "ok" | "soon" | "breached" | "paused" | "met" | "missed";

export interface SlaTargetView {
  tone: SlaTone;
  /** Short text for a badge, e.g. "Due in 40 min". */
  label: string;
}

/**
 * How one target stands at `now`. Running targets count wall-clock time to
 * their due time; paused and stopped ones show business time, which is what
 * the clock froze.
 */
export function slaTargetView(target: SlaTarget, now: Date): SlaTargetView {
  const targetMs = target.targetMins * MINUTE;
  switch (target.state) {
    case "stopped":
      return target.consumedMs <= targetMs
        ? { tone: "met", label: "Met" }
        : { tone: "missed", label: `Missed by ${formatDuration(target.consumedMs - targetMs, { days: false })}` };
    case "paused": {
      const left = targetMs - target.consumedMs;
      return left < 0
        ? { tone: "missed", label: "Overdue · paused" }
        : { tone: "paused", label: `Paused · ${formatDuration(left, { days: false })} left` };
    }
    case "running": {
      if (target.dueAt === null) return { tone: "breached", label: "Overdue" };
      const left = Date.parse(target.dueAt) - now.getTime();
      if (left < 0) return { tone: "breached", label: `Overdue by ${formatDuration(-left)}` };
      const soon = left <= Math.max(60 * MINUTE, targetMs / 4);
      return { tone: soon ? "soon" : "ok", label: `Due in ${formatDuration(left)}` };
    }
  }
}

/**
 * The one target the queue shows: first response until it stops, then
 * resolution. A ticket whose clocks have both stopped shows only a miss.
 */
export function queueSlaBadge(sla: TicketSla | null, now: Date): (SlaTargetView & { target: SlaTargetName }) | null {
  if (!sla) return null;
  for (const target of ["firstResponse", "resolution"] as const) {
    if (sla[target].state !== "stopped") return { target, ...slaTargetView(sla[target], now) };
  }
  for (const target of ["firstResponse", "resolution"] as const) {
    const view = slaTargetView(sla[target], now);
    if (view.tone === "missed") return { target, ...view };
  }
  return null;
}

// ── Calendar editor ────────────────────────────────────────────────────────

/** "09:00–12:00, 13:00–18:00"; empty for a closed day. */
export function windowsToText(windows: readonly BusinessWindow[]): string {
  return windows.map((w) => `${w.start}–${w.end}`).join(", ");
}

/**
 * Reads a day's windows as typed: `09:00-12:00, 13:00-18:00` (hyphen or en
 * dash, commas or semicolons between windows). Only the shape is checked
 * here; times and overlaps are checked by `calendarIssues`.
 */
export function parseWindowsText(text: string): { windows: BusinessWindow[] } | { error: string } {
  const parts = text
    .split(/[,;\n]/)
    .map((p) => p.trim())
    .filter(Boolean);
  const windows: BusinessWindow[] = [];
  for (const part of parts) {
    const match = /^(\d{1,2}:\d{2})\s*[-–—]\s*(\d{1,2}:\d{2})$/.exec(part);
    if (!match) return { error: `“${part}” is not a window like 09:00–17:00` };
    windows.push({ start: match[1]!.padStart(5, "0"), end: match[2]!.padStart(5, "0") });
  }
  return { windows };
}

/** One date per line or separated by commas/spaces; duplicates dropped, sorted. */
export function parseHolidaysText(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).filter(Boolean))].sort();
}

export interface CalendarDraft {
  timeZone: string;
  days: Record<SlaWeekday, string>;
  holidays: string;
}

export function draftOf(calendar: SlaCalendarInputBody | null): CalendarDraft {
  const days = Object.fromEntries(
    SLA_WEEKDAYS.map((d) => [d, windowsToText(calendar?.weekly[d] ?? [])]),
  ) as Record<SlaWeekday, string>;
  return { timeZone: calendar?.timeZone ?? "", days, holidays: (calendar?.holidays ?? []).join("\n") };
}

export type DraftField = "timeZone" | "holidays" | "week" | SlaWeekday;

export interface DraftCheck {
  /** The body to send, when the draft can be read at all. */
  calendar: { timeZone: string; weekly: Record<SlaWeekday, BusinessWindow[]>; holidays: string[] } | null;
  /** Problems by field: `timeZone`, a weekday, `holidays`, or `week` (the week as a whole). */
  problems: Partial<Record<DraftField, string[]>>;
}

function fieldOf(issue: CalendarIssue): DraftField {
  const [head, day] = issue.path.split(".");
  if (head === "weekly" && day && (SLA_WEEKDAYS as readonly string[]).includes(day)) return day as SlaWeekday;
  if (head === "timeZone" || head === "holidays") return head;
  return "week";
}

/** Reads and checks the editor's draft with the same rules the API applies. */
export function checkDraft(draft: CalendarDraft): DraftCheck {
  const problems: DraftCheck["problems"] = {};
  const add = (field: DraftField, message: string) => (problems[field] ??= []).push(message);
  const weekly = {} as Record<SlaWeekday, BusinessWindow[]>;
  for (const day of SLA_WEEKDAYS) {
    const parsed = parseWindowsText(draft.days[day]);
    if ("error" in parsed) add(day, parsed.error);
    else weekly[day] = parsed.windows;
  }
  if (Object.keys(problems).length > 0) return { calendar: null, problems };
  const calendar = { timeZone: draft.timeZone.trim(), weekly, holidays: parseHolidaysText(draft.holidays) };
  for (const issue of calendarIssues(calendar)) {
    const where = issue.path.split(".").slice(2);
    const prefix = where.length > 0 && /^\d+$/.test(where[0]!) ? `Window ${Number(where[0]) + 1}: ` : "";
    const holiday = issue.path.startsWith("holidays.") ? `${calendar.holidays[Number(issue.path.split(".")[1])] ?? ""}: ` : "";
    add(fieldOf(issue), `${prefix}${holiday}${issue.message}`);
  }
  return { calendar, problems };
}

export interface DuePreviewRow {
  priority: TicketPriority;
  firstResponseDue: Date;
  resolutionDue: Date;
}

/**
 * Due times for a ticket received at a local wall time (`YYYY-MM-DDTHH:MM`,
 * as an `<input type="datetime-local">` gives it) in the calendar's zone,
 * for each priority that has a policy.
 */
export function previewDueTimes(
  calendar: NonNullable<DraftCheck["calendar"]>,
  receivedLocal: string,
  policies: readonly SlaPolicy[],
): { receivedAt: Date; rows: DuePreviewRow[] } | { error: string } {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(receivedLocal);
  if (!match) return { error: "Pick the date and time the ticket arrives." };
  if (!isValidTimeZone(calendar.timeZone)) return { error: "Fix the time zone to see due times." };
  const [, y, mo, d, h, mi] = match.map(Number) as [number, number, number, number, number, number];
  const receivedAt = new Date(instantOfWallTime(calendar.timeZone, { year: y, month: mo, day: d }, h * 60 + mi));
  try {
    return {
      receivedAt,
      rows: policies.map((p) => ({
        priority: p.priority,
        firstResponseDue: addBusinessMinutes(calendar, receivedAt, p.firstResponseMins),
        resolutionDue: addBusinessMinutes(calendar, receivedAt, p.resolutionMins),
      })),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "The due times could not be worked out." };
  }
}

/** Wall time of `now` in a zone as `YYYY-MM-DDTHH:MM` (the format of `<input type="datetime-local">`); empty for an unknown zone. */
export function localWallTime(now: Date, timeZone: string): string {
  if (!isValidTimeZone(timeZone)) return "";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/** Wall time in a zone with its UTC offset, e.g. "Mon 29 Mar 2027, 10:00 GMT+2". */
export function formatZoned(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(at);
}

// ── Saving ─────────────────────────────────────────────────────────────────

export type SaveCalendarResult =
  | { state: "saved"; calendar: SlaCalendar; created: boolean }
  /** Someone saved another version first; `latest` is the current one. */
  | { state: "conflict"; latest: SlaCalendar | null }
  | { state: "invalid"; messages: string[] }
  | { state: "unauthenticated" }
  | { state: "failed"; status: number; code: string };

/** `PUT /api/v1/sla/calendar` from the browser, with the version the admin opened as `If-Match`. */
export async function saveCalendar(
  version: number,
  calendar: NonNullable<DraftCheck["calendar"]>,
  csrfToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SaveCalendarResult> {
  let response: Response;
  try {
    response = await fetchImpl("/api/v1/sla/calendar", {
      method: "PUT",
      credentials: "same-origin",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "if-match": slaCalendarEtag(version),
        [CSRF_HEADER_NAME]: csrfToken,
      },
      body: JSON.stringify(calendar),
    });
  } catch {
    return { state: "failed", status: 0, code: "network_error" };
  }
  const json: unknown = await response.json().catch(() => null);
  if (response.ok) {
    const parsed = SlaCalendarResponseSchema.safeParse(json);
    return parsed.success && parsed.data.calendar
      ? { state: "saved", calendar: parsed.data.calendar, created: response.status === 201 }
      : { state: "failed", status: response.status, code: "unexpected_payload" };
  }
  if (response.status === 401) return { state: "unauthenticated" };
  const envelope = ErrorEnvelopeSchema.safeParse(json).data;
  const code = envelope?.error.code ?? "request_failed";
  if (code === "version_conflict") {
    const latest = SlaCalendarResponseSchema.safeParse((json as { latest?: unknown } | null)?.latest);
    return { state: "conflict", latest: latest.success ? latest.data.calendar : null };
  }
  if (code === "invalid_calendar" || code === "validation_failed") {
    const details = envelope?.error.details ?? [];
    return { state: "invalid", messages: details.length ? details.map((d) => `${d.path}: ${d.message}`) : [envelope!.error.message] };
  }
  return { state: "failed", status: response.status, code };
}
