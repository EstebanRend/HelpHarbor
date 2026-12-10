"use client";

import type { MessageKind, TicketStatus } from "@helpharbor/contracts";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { composerActivity, draftBehind } from "@/lib/live-events";
import {
  applyMacro,
  commandErrorMessage,
  conflictMessage,
  newIdempotencyKey,
  renderMacro,
  sendReply,
} from "@/lib/ticket-commands";
import { STATUS_LABELS } from "@/lib/tickets";
import { insertDraft } from "@/lib/drafts";
import { DraftPanel } from "./draft-panel";
import { useLiveActivity } from "./live-console";

export interface MacroOption {
  id: string;
  name: string;
  kind: MessageKind;
}

interface Props {
  ticketId: string;
  version: number;
  messageCount: number;
  status: TicketStatus;
  allowedStatuses: readonly TicketStatus[];
  csrfToken: string;
  /** Shared macros of the workspace; the picker is hidden when there are none. */
  macros?: readonly MacroOption[];
  /** Shows the cited AI draft panel above the text. */
  aiDrafts?: boolean;
}

/**
 * Reply or internal note. The draft keeps one idempotency key until it is
 * sent, so pressing Send again after a timeout cannot post it twice; editing
 * the draft starts a new key.
 *
 * The draft is sent against the ticket version it was started on, even when
 * live updates refresh the page meanwhile: a teammate's reply in between
 * still answers 409 instead of being skipped over silently. While the draft
 * is not blank, the agent shows as "replying" to everyone else on the ticket.
 */
export function ReplyComposer({ ticketId, version, messageCount, status, allowedStatuses, csrfToken, macros = [], aiDrafts = true }: Props) {
  const router = useRouter();
  const [kind, setKind] = useState<MessageKind>("public");
  const [text, setText] = useState("");
  const [statusAfter, setStatusAfter] = useState<TicketStatus | "">("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [macroId, setMacroId] = useState("");
  const [macroNote, setMacroNote] = useState<string | null>(null);
  const key = useRef<string | null>(null);
  const [draftVersion, setDraftVersion] = useState<number | null>(null);
  const reportActivity = useLiveActivity();

  useEffect(() => reportActivity(composerActivity(text)), [text, reportActivity]);
  useEffect(() => () => reportActivity("viewing"), [reportActivity]);

  const closed = status === "closed";
  const draftChanged = (nextText: string = text) => {
    key.current = null;
    setSent(null);
    if (nextText.trim() === "") setDraftVersion(null);
    else setDraftVersion((started) => started ?? version);
  };

  /** The server fills the macro in for this ticket; the agent reviews and edits it before sending. */
  async function insertMacro() {
    if (busy || macroId === "") return;
    setBusy(true);
    setProblem(null);
    setMacroNote(null);
    const result = await renderMacro(ticketId, macroId);
    setBusy(false);
    switch (result.state) {
      case "ok": {
        const applied = applyMacro({ kind, text, statusAfter }, result.data);
        setKind(applied.draft.kind);
        setText(applied.draft.text);
        setStatusAfter(applied.draft.statusAfter);
        setMacroNote(applied.note);
        setMacroId("");
        draftChanged(applied.draft.text);
        return;
      }
      case "unauthenticated":
        window.location.assign(`/login?expired=1&returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`);
        return;
      case "conflict":
        return;
      case "failed":
        if (result.code === "not_found") {
          setProblem("That macro no longer exists. The list has been reloaded.");
          router.refresh();
          return;
        }
        setProblem(commandErrorMessage(result.code));
    }
  }

  /** A draft always becomes a public reply; the agent's own text stays above it. */
  function insertAiDraft(draftText: string) {
    const next = insertDraft(text, draftText);
    setKind("public");
    setText(next);
    setProblem(null);
    draftChanged(next);
  }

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
      draftVersion ?? version,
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
        setMacroNote(null);
        setDraftVersion(null);
        setSent(kind === "public" ? "Reply sent." : "Note added.");
        router.refresh();
        return;
      case "conflict":
        // The draft was not stored; once the page has the new version, the same key can be sent again.
        setProblem(conflictMessage(result.latest, messageCount));
        // The agent has been told what changed; the next send goes against the refreshed version.
        setDraftVersion(null);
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
      {aiDrafts ? <DraftPanel ticketId={ticketId} csrfToken={csrfToken} onInsert={insertAiDraft} /> : null}
      {macros.length > 0 ? (
        <div className="composer__macro">
          <label htmlFor="composer-macro">Macro</label>
          <select id="composer-macro" value={macroId} onChange={(e) => setMacroId(e.target.value)}>
            <option value="">Choose a macro…</option>
            {macros.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
                {m.kind === "internal" ? " (internal note)" : ""}
              </option>
            ))}
          </select>
          <button type="button" onClick={() => void insertMacro()} disabled={busy || macroId === ""}>
            Insert
          </button>
        </div>
      ) : null}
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
          draftChanged(e.target.value);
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
      {draftBehind(draftVersion, version) && !problem ? (
        <p className="notice small" role="status">
          This ticket changed after you started writing. Read the latest activity above before you send.
        </p>
      ) : null}
      {macroNote ? (
        <p className="notice small" role="status">
          {macroNote}
        </p>
      ) : null}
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
