"use client";

import type { MessageKind, TicketStatus } from "@helpharbor/contracts";
import { useRouter } from "next/navigation";
import { useRef, useState, type FormEvent } from "react";
import { commandErrorMessage, conflictMessage, newIdempotencyKey, sendReply } from "@/lib/ticket-commands";
import { STATUS_LABELS } from "@/lib/tickets";

interface Props {
  ticketId: string;
  version: number;
  messageCount: number;
  status: TicketStatus;
  allowedStatuses: readonly TicketStatus[];
  csrfToken: string;
}

/**
 * Reply or internal note. The draft keeps one idempotency key until it is
 * sent, so pressing Send again after a timeout cannot post it twice; editing
 * the draft starts a new key.
 */
export function ReplyComposer({ ticketId, version, messageCount, status, allowedStatuses, csrfToken }: Props) {
  const router = useRouter();
  const [kind, setKind] = useState<MessageKind>("public");
  const [text, setText] = useState("");
  const [statusAfter, setStatusAfter] = useState<TicketStatus | "">("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const key = useRef<string | null>(null);

  const closed = status === "closed";
  const draftChanged = () => {
    key.current = null;
    setSent(null);
  };

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (text.trim() === "") {
      setProblem(commandErrorMessage("validation_failed"));
      return;
    }
    key.current ??= newIdempotencyKey();
    setBusy(true);
    setProblem(null);
    const result = await sendReply(
      ticketId,
      version,
      key.current,
      { kind, bodyText: text, ...(statusAfter ? { statusAfter } : {}) },
      csrfToken,
    );
    setBusy(false);

    switch (result.state) {
      case "ok":
        key.current = null;
        setText("");
        setStatusAfter("");
        setSent(kind === "public" ? "Reply sent." : "Note added.");
        router.refresh();
        return;
      case "conflict":
        // The draft was not stored; once the page has the new version, the same key can be sent again.
        setProblem(conflictMessage(result.latest, messageCount));
        router.refresh();
        return;
      case "unauthenticated":
        window.location.assign(`/login?expired=1&returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`);
        return;
      case "failed":
        setProblem(commandErrorMessage(result.code));
    }
  }

  if (closed) {
    return (
      <p className="notice composer__closed">
        This ticket is closed. Replies and notes are no longer possible; a customer reply opens a follow-up ticket.
      </p>
    );
  }

  const internal = kind === "internal";
  return (
    <form className={`composer${internal ? " composer--internal" : ""}`} onSubmit={(e) => void onSubmit(e)} noValidate>
      <fieldset className="composer__kind">
        <legend className="visually-hidden">Message type</legend>
        {(["public", "internal"] as const).map((value) => (
          <label key={value}>
            <input
              type="radio"
              name="kind"
              value={value}
              checked={kind === value}
              onChange={() => {
                setKind(value);
                draftChanged();
              }}
            />
            {value === "public" ? "Public reply" : "Internal note"}
          </label>
        ))}
      </fieldset>
      <label htmlFor="composer-text" className="visually-hidden">
        {internal ? "Internal note" : "Reply to the customer"}
      </label>
      <textarea
        id="composer-text"
        rows={5}
        value={text}
        placeholder={internal ? "Only your team will see this note" : "Write to the customer"}
        onChange={(e) => {
          setText(e.target.value);
          draftChanged();
        }}
      />
      <p className="muted small" id="composer-audience">
        {internal ? "Internal note · the customer will not see it." : "Public reply · emailed to the customer."}
      </p>
      <div className="composer__actions">
        <label htmlFor="composer-status">Then set status</label>
        <select
          id="composer-status"
          value={statusAfter}
          onChange={(e) => {
            setStatusAfter(e.target.value as TicketStatus | "");
            draftChanged();
          }}
        >
          <option value="">
            {status === "new" && !internal ? "Open (first reply)" : `Keep ${STATUS_LABELS[status]}`}
          </option>
          {allowedStatuses.map((s) => (
            <option key={s} value={s}>
              {STATUS_LABELS[s]}
            </option>
          ))}
        </select>
        <button type="submit" disabled={busy} aria-describedby="composer-audience">
          {busy ? "Sending…" : internal ? "Add note" : "Send reply"}
        </button>
      </div>
      {problem ? (
        <p className="form-error" role="alert">
          {problem}
        </p>
      ) : null}
      {sent ? (
        <p className="muted small" role="status">
          {sent}
        </p>
      ) : null}
    </form>
  );
}
