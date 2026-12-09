"use client";

import {
  TRIAGE_DECISION_REASON_MAX,
  type TicketStatus,
  type TriagePreview,
  type TriageSuggestion,
  type TriageSuggestionListResponse,
} from "@helpharbor/contracts";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { PRIORITY_LABELS } from "@/lib/tickets";
import {
  CATEGORY_LABELS,
  FAILURE_MESSAGES,
  categoryDescription,
  confidenceLabel,
  currentSuggestion,
  decideSuggestion,
  languageLabel,
  loadPreview,
  loadSuggestions,
  requestTriage,
  slaConsequence,
  sourceLabel,
  triageErrorMessage,
  type TriageCall,
} from "@/lib/triage";

interface Props {
  ticketId: string;
  /** Ticket version the page shows; accepting sends it as `If-Match`. */
  version: number;
  status: TicketStatus;
  canDecide: boolean;
  csrfToken: string;
  timeZone: string;
}

const POLL_MS = 1_500;
const POLL_LIMIT = 40;

/**
 * Triage suggestion of one ticket: ask for one, see why it was made and what
 * accepting would do to the SLA, then accept (applies the priority) or
 * reject. Nothing changes on the ticket until the agent accepts.
 */
export function TriagePanel({ ticketId, version, status, canDecide, csrfToken, timeZone }: Props) {
  const router = useRouter();
  const [suggestion, setSuggestion] = useState<TriageSuggestion | null>(null);
  const [preview, setPreview] = useState<TriagePreview | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const polls = useRef(0);
  const alive = useRef(true);

  const handle = useCallback(<T,>(result: TriageCall<T>): T | null => {
    if (result.state === "ok") return result.data;
    if (result.state === "unauthenticated") {
      window.location.assign(`/login?expired=1&returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`);
    } else if (result.state === "failed") {
      setProblem(triageErrorMessage(result.code));
    }
    return null;
  }, []);

  const show = useCallback(
    async (result: TriageCall<TriageSuggestionListResponse>) => {
      const list = handle(result);
      if (!alive.current) return;
      const latest = list ? currentSuggestion(list.suggestions) : null;
      setSuggestion(latest);
      setPreview(null);
      setLoading(false);
      if (latest?.status === "pending") {
        const next = handle(await loadPreview(ticketId, latest.id));
        if (alive.current) setPreview(next);
      }
    },
    [handle, ticketId],
  );

  const refresh = useCallback(async () => show(await loadSuggestions(ticketId)), [show, ticketId]);

  useEffect(() => {
    alive.current = true;
    void loadSuggestions(ticketId).then(show);
    return () => {
      alive.current = false;
    };
  }, [show, ticketId]);

  // A queued job finishes in the background; look again until it has a result.
  useEffect(() => {
    if (suggestion?.status !== "queued") return;
    const timer = setTimeout(() => {
      if (polls.current >= POLL_LIMIT) {
        setProblem("The suggestion is taking longer than usual. Reload the ticket later.");
        return;
      }
      polls.current += 1;
      void refresh();
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [suggestion, refresh]);

  async function onSuggest() {
    setBusy(true);
    setProblem(null);
    setNotice(null);
    polls.current = 0;
    const result = handle(await requestTriage(ticketId, csrfToken));
    setBusy(false);
    if (result) await refresh();
  }

  async function onDecide(decision: "accept" | "reject") {
    if (!suggestion) return;
    setBusy(true);
    setProblem(null);
    setNotice(null);
    const body = decision === "accept" ? { decision } : { decision, ...(reason.trim() ? { reason: reason.trim() } : {}) };
    const result = await decideSuggestion(ticketId, version, suggestion.id, body, csrfToken);
    setBusy(false);
    if (result.state === "conflict") {
      setProblem(
        result.code === "version_conflict"
          ? "The ticket changed since you opened it. The page now shows the current ticket; check the suggestion again."
          : "Someone already decided this suggestion. Showing it as it is now.",
      );
      await refresh();
      router.refresh();
      return;
    }
    const data = handle(result);
    if (!data) return;
    setRejecting(false);
    setReason("");
    setSuggestion(data.suggestion);
    setPreview(null);
    setNotice(
      decision === "reject"
        ? "Suggestion rejected. The ticket was not changed."
        : data.suggestion.decision?.appliedPriority
          ? `Priority set to ${PRIORITY_LABELS[data.ticket.priority]}.`
          : "Suggestion accepted. The ticket already had this priority.",
    );
    if (decision === "accept") router.refresh();
  }

  const closed = status === "closed";
  const rows = preview ? slaConsequence(preview, timeZone) : null;

  return (
    <section className="triage" aria-labelledby="triage-heading">
      <h3 id="triage-heading" className="pane__subheading">
        Triage suggestion
      </h3>
      {loading ? <p className="muted small">Loading…</p> : null}

      {!loading && !suggestion ? <p className="muted small">No suggestion yet.</p> : null}

      {suggestion?.status === "queued" ? (
        <p className="muted small" role="status">
          Working on a suggestion…
        </p>
      ) : null}

      {suggestion?.status === "failed" && suggestion.failureCode ? (
        <p className="triage__failure" role="status">
          No suggestion: {FAILURE_MESSAGES[suggestion.failureCode]}
        </p>
      ) : null}

      {suggestion && suggestion.categoryId && suggestion.priority && suggestion.status !== "failed" ? (
        <div className={`triage__card triage__card--${suggestion.status}`}>
          <ul className="triage__chips" aria-label="Suggested values">
            <li className="chip" title={categoryDescription(suggestion.categoryId)}>
              {CATEGORY_LABELS[suggestion.categoryId]}
            </li>
            <li className={`chip chip--priority-${suggestion.priority}`}>Priority: {PRIORITY_LABELS[suggestion.priority]}</li>
            <li className="chip">{languageLabel(suggestion.language)}</li>
            <li className="chip chip--muted">{confidenceLabel(suggestion)}</li>
          </ul>
          <p className="muted small">{sourceLabel(suggestion)}</p>
          <ul className="triage__reasons">
            {suggestion.reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>

          {suggestion.status === "pending" && preview ? (
            <div className="triage__preview" aria-label="If you accept">
              <p className="small">
                <strong>If you accept:</strong>{" "}
                {preview.priorityChange
                  ? `priority ${PRIORITY_LABELS[preview.ticket.priority]} → ${PRIORITY_LABELS[suggestion.priority]}.`
                  : "the priority stays the same; nothing on the ticket changes."}
              </p>
              {preview.ticketChanged ? (
                <p className="muted small">The ticket changed after this suggestion was made; check it still fits.</p>
              ) : null}
              {rows && preview.priorityChange ? (
                <table className="triage__sla">
                  <caption className="visually-hidden">SLA before and after accepting</caption>
                  <thead>
                    <tr>
                      <th scope="col">Target</th>
                      <th scope="col">Now</th>
                      <th scope="col">After accepting</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.target}>
                        <th scope="row">{row.label}</th>
                        <td>{row.now}</td>
                        <td className={row.breachNow ? "triage__breach" : undefined}>
                          {row.after}
                          {row.breachNow ? <strong> · breached as soon as you accept</strong> : null}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : null}
              {!rows && preview.priorityChange ? <p className="muted small">This ticket has no SLA, so no due times change.</p> : null}
            </div>
          ) : null}

          {suggestion.status === "accepted" ? <p className="small">Accepted.</p> : null}
          {suggestion.status === "rejected" ? (
            <p className="small">Rejected{suggestion.decision?.reason ? `: ${suggestion.decision.reason}` : "."}</p>
          ) : null}
          {suggestion.status === "superseded" ? <p className="muted small">Replaced by a newer suggestion.</p> : null}

          {suggestion.status === "pending" && canDecide && !closed ? (
            rejecting ? (
              <form
                className="triage__reject"
                onSubmit={(e) => {
                  e.preventDefault();
                  void onDecide("reject");
                }}
              >
                <label htmlFor="triage-reason">Why not? (optional)</label>
                <input
                  id="triage-reason"
                  value={reason}
                  maxLength={TRIAGE_DECISION_REASON_MAX}
                  onChange={(e) => setReason(e.target.value)}
                />
                <div className="triage__actions">
                  <button type="submit" disabled={busy}>
                    {busy ? "Rejecting…" : "Reject suggestion"}
                  </button>
                  <button type="button" className="button-secondary" disabled={busy} onClick={() => setRejecting(false)}>
                    Cancel
                  </button>
                </div>
              </form>
            ) : (
              <div className="triage__actions">
                <button type="button" disabled={busy || !preview} onClick={() => void onDecide("accept")}>
                  {busy ? "Saving…" : "Accept"}
                </button>
                <button type="button" className="button-secondary" disabled={busy} onClick={() => setRejecting(true)}>
                  Reject…
                </button>
              </div>
            )
          ) : null}
        </div>
      ) : null}

      {canDecide && !closed && suggestion?.status !== "queued" && suggestion?.status !== "pending" ? (
        <button type="button" className="button-secondary" disabled={busy || loading} onClick={() => void onSuggest()}>
          {suggestion ? "Suggest again" : "Suggest category and priority"}
        </button>
      ) : null}

      {problem ? (
        <p className="form-error" role="alert">
          {problem}
        </p>
      ) : null}
      {notice ? (
        <p className="muted small" role="status">
          {notice}
        </p>
      ) : null}
    </section>
  );
}
