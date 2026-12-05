"use client";

import { SLA_WEEKDAYS, type SlaCalendar, type SlaPolicy } from "@helpharbor/contracts";
import { useRouter } from "next/navigation";
import { useMemo, useState, type FormEvent } from "react";
import {
  checkDraft,
  draftOf,
  formatZoned,
  previewDueTimes,
  saveCalendar,
  WEEKDAY_LABELS,
  type CalendarDraft,
  type DraftField,
} from "@/lib/sla";
import { PRIORITY_LABELS } from "@/lib/tickets";

interface Props {
  calendar: SlaCalendar | null;
  policies: SlaPolicy[];
  csrfToken: string;
  /** Starting value of the preview (`YYYY-MM-DDTHH:MM`), worked out on the server so hydration matches. */
  defaultReceived: string;
}

function Problems({ field, problems }: { field: DraftField; problems: Partial<Record<DraftField, string[]>> }) {
  const list = problems[field];
  if (!list?.length) return null;
  return (
    <ul className="field-problems" id={`problems-${field}`}>
      {list.map((message) => (
        <li key={message}>{message}</li>
      ))}
    </ul>
  );
}

/**
 * Business calendar editor. Every keystroke is checked with the SLA engine's
 * own rules, and the preview shows when each priority's targets would fall
 * for a ticket arriving at a chosen local time under the draft.
 */
export function SlaCalendarEditor({ calendar, policies, csrfToken, defaultReceived }: Props) {
  const router = useRouter();
  const [draft, setDraft] = useState<CalendarDraft>(() => draftOf(calendar));
  const [version, setVersion] = useState(calendar?.version ?? 0);
  const [received, setReceived] = useState(defaultReceived);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "error" | "info"; text: string; list?: string[] } | null>(null);

  const check = useMemo(() => checkDraft(draft), [draft]);
  const valid = check.calendar !== null && Object.keys(check.problems).length === 0;
  const preview = useMemo(
    () => (check.calendar ? previewDueTimes(check.calendar, received, policies) : { error: "Fix the business hours to see due times." }),
    [check.calendar, received, policies],
  );

  const setDay = (day: (typeof SLA_WEEKDAYS)[number], text: string) => setDraft((d) => ({ ...d, days: { ...d.days, [day]: text } }));

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!check.calendar || !valid) return;
    setBusy(true);
    setMessage(null);
    const result = await saveCalendar(version, check.calendar, csrfToken);
    setBusy(false);
    switch (result.state) {
      case "saved":
        setMessage({ kind: "info", text: result.created ? `Saved as version ${result.calendar.version}.` : "Nothing changed; no new version." });
        router.refresh();
        return;
      case "conflict":
        setVersion(result.latest?.version ?? version);
        setMessage({
          kind: "error",
          text: `Someone saved version ${result.latest?.version ?? "?"} while you were editing. Your changes are still here; saving again makes them the next version.`,
        });
        return;
      case "invalid":
        setMessage({ kind: "error", text: "The API refused the calendar:", list: result.messages });
        return;
      case "unauthenticated":
        window.location.assign(`/login?expired=1&returnTo=${encodeURIComponent(window.location.pathname)}`);
        return;
      case "failed":
        setMessage({ kind: "error", text: `Saving failed (${result.code}).` });
    }
  }

  return (
    <section aria-labelledby="calendar-heading" className="sla-editor">
      <h2 id="calendar-heading">Business hours {calendar ? <span className="muted small">(version {version})</span> : null}</h2>
      {!calendar ? <p className="muted">No calendar yet: new tickets get no SLA until one is saved.</p> : null}
      <form onSubmit={(e) => void onSubmit(e)} aria-label="Business calendar" noValidate>
        <label htmlFor="sla-tz">Time zone</label>
        <input
          id="sla-tz"
          value={draft.timeZone}
          onChange={(e) => setDraft((d) => ({ ...d, timeZone: e.target.value }))}
          placeholder="Europe/Madrid"
          aria-invalid={check.problems.timeZone ? true : undefined}
          aria-describedby={check.problems.timeZone ? "problems-timeZone" : undefined}
        />
        <Problems field="timeZone" problems={check.problems} />

        <fieldset>
          <legend>Open hours (local time, e.g. 09:00–13:00, 14:00–18:00; empty = closed)</legend>
          {SLA_WEEKDAYS.map((day) => (
            <div key={day} className="sla-editor__day">
              <label htmlFor={`sla-${day}`}>{WEEKDAY_LABELS[day]}</label>
              <input
                id={`sla-${day}`}
                value={draft.days[day]}
                onChange={(e) => setDay(day, e.target.value)}
                placeholder="Closed"
                aria-invalid={check.problems[day] ? true : undefined}
                aria-describedby={check.problems[day] ? `problems-${day}` : undefined}
              />
              <Problems field={day} problems={check.problems} />
            </div>
          ))}
          <Problems field="week" problems={check.problems} />
        </fieldset>

        <label htmlFor="sla-holidays">Holidays (YYYY-MM-DD, one per line)</label>
        <textarea
          id="sla-holidays"
          rows={5}
          value={draft.holidays}
          onChange={(e) => setDraft((d) => ({ ...d, holidays: e.target.value }))}
          aria-invalid={check.problems.holidays ? true : undefined}
          aria-describedby={check.problems.holidays ? "problems-holidays" : undefined}
        />
        <Problems field="holidays" problems={check.problems} />

        <button type="submit" disabled={busy || !valid}>
          {busy ? "Saving…" : "Save as new version"}
        </button>
        {message ? (
          <div className={message.kind === "error" ? "form-error" : "muted"} role={message.kind === "error" ? "alert" : "status"}>
            {message.text}
            {message.list ? (
              <ul>
                {message.list.map((m) => (
                  <li key={m}>{m}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </form>

      <section aria-labelledby="preview-heading" className="sla-preview">
        <h3 id="preview-heading">Due-time preview</h3>
        <label htmlFor="sla-received">A ticket arrives at (local time in {check.calendar?.timeZone || "the calendar's zone"})</label>
        <input id="sla-received" type="datetime-local" value={received} onChange={(e) => setReceived(e.target.value)} />
        {"error" in preview ? (
          <p className="muted">{preview.error}</p>
        ) : preview.rows.length === 0 ? (
          <p className="muted">No priority has a policy yet.</p>
        ) : (
          <div className="table-scroll">
          <table className="table" aria-describedby="preview-heading">
            <caption>Received {formatZoned(preview.receivedAt, check.calendar!.timeZone)}, with the draft above</caption>
            <thead>
              <tr>
                <th scope="col">Priority</th>
                <th scope="col">First response due</th>
                <th scope="col">Resolution due</th>
              </tr>
            </thead>
            <tbody>
              {preview.rows.map((row) => (
                <tr key={row.priority}>
                  <td>{PRIORITY_LABELS[row.priority]}</td>
                  <td>{formatZoned(row.firstResponseDue, check.calendar!.timeZone)}</td>
                  <td>{formatZoned(row.resolutionDue, check.calendar!.timeZone)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        )}
      </section>
    </section>
  );
}
