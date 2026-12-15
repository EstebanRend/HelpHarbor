"use client";

import type { ReplyDraft } from "@helpharbor/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  DRAFT_FAILURE_MESSAGES,
  draftErrorMessage,
  draftForComposer,
  draftSegments,
  loadDrafts,
  requestDraft,
  type DraftCall,
} from "@/lib/drafts";

interface Props {
  ticketId: string;
  csrfToken: string;
  /** Puts the draft text (markers removed) into the composer for the agent to edit. */
  onInsert: (text: string) => void;
}

/**
 * Cited AI reply draft for the open ticket. The draft is written only from
 * published knowledge-base articles; every marker opens the excerpt it cites.
 * Nothing is sent: "Insert into reply" copies the text into the composer,
 * where the agent edits and sends it like any reply.
 */
export function DraftPanel({ ticketId, csrfToken, onInsert }: Props) {
  const [draft, setDraft] = useState<ReplyDraft | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [open, setOpen] = useState<number | null>(null);
  const [inserted, setInserted] = useState(false);
  const alive = useRef(true);

  const handle = useCallback(<T,>(result: DraftCall<T>): T | null => {
    if (result.state === "ok") return result.data;
    if (result.state === "unauthenticated") {
      window.location.assign(`/login?expired=1&returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`);
    } else {
      setProblem(draftErrorMessage(result.code));
    }
    return null;
  }, []);

  useEffect(() => {
    alive.current = true;
    void loadDrafts(ticketId).then((result) => {
      if (!alive.current || result.state !== "ok") return;
      setDraft(result.data.drafts[0] ?? null);
    });
    return () => {
      alive.current = false;
    };
  }, [ticketId]);

  async function ask() {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    setInserted(false);
    setOpen(null);
    const next = handle(await requestDraft(ticketId, csrfToken));
    if (!alive.current) return;
    setBusy(false);
    if (next) setDraft(next);
  }

  return (
    <section className="draft-panel" aria-labelledby="draft-heading">
      <div className="draft-panel__header">
        <h3 id="draft-heading">Reply draft</h3>
        <button type="button" className="button-secondary" onClick={() => void ask()} disabled={busy}>
          {busy ? "Drafting…" : draft ? "Draft again" : "Draft a reply"}
        </button>
      </div>
      {problem ? (
        <p className="form-error small" role="alert">
          {problem}
        </p>
      ) : null}
      {draft ? <DraftView draft={draft} open={open} setOpen={setOpen} /> : null}
      {draft?.status === "ready" && draft.body ? (
        <div className="draft-panel__actions">
          <button
            type="button"
            onClick={() => {
              onInsert(draftForComposer(draft.body!));
              setInserted(true);
            }}
          >
            Insert into reply
          </button>
          {inserted ? (
            <span className="muted small" role="status">
              Added to the reply below. Review and edit it before sending.
            </span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function DraftView({ draft, open, setOpen }: { draft: ReplyDraft; open: number | null; setOpen: (marker: number | null) => void }) {
  if (draft.status === "no_coverage") {
    return (
      <p className="notice small" role="status">
        No knowledge-base coverage: no published article answers this question, so no draft was written. Reply yourself; the gap is
        recorded for the knowledge-base report.
      </p>
    );
  }
  if (draft.status === "failed") {
    return (
      <p className="notice small" role="status">
        {draft.failureCode ? DRAFT_FAILURE_MESSAGES[draft.failureCode] : "The draft could not be written."}
      </p>
    );
  }
  return (
    <div className="draft">
      <p className="draft__label">{draft.label}</p>
      <p className="draft__body">
        {draftSegments(draft).map((segment, i) =>
          segment.kind === "text" ? (
            <span key={i}>{segment.text}</span>
          ) : (
            <button
              key={i}
              type="button"
              className="draft__marker"
              aria-expanded={open === segment.marker}
              aria-controls={`draft-source-${segment.marker}`}
              aria-label={`Source ${segment.marker}${segment.citation ? `: ${segment.citation.heading}` : ""}`}
              onClick={() => setOpen(open === segment.marker ? null : segment.marker)}
            >
              [{segment.marker}]
            </button>
          ),
        )}
      </p>
      {draft.uncitedSentences.length > 0 ? (
        <div className="notice small">
          <p>Not backed by a source — check or remove before sending:</p>
          <ul>
            {draft.uncitedSentences.map((sentence) => (
              <li key={sentence}>{sentence}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {draft.unsupportedQuestions.length > 0 ? (
        <div className="small">
          <p>The knowledge base doesn&apos;t answer:</p>
          <ul>
            {draft.unsupportedQuestions.map((question) => (
              <li key={question}>{question}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <h4 className="pane__subheading">Sources</h4>
      <ol className="draft__sources">
        {draft.citations.map((citation) => (
          <li key={citation.marker} id={`draft-source-${citation.marker}`}>
            <details open={open === citation.marker} onToggle={(e) => {
                const isOpen = e.currentTarget.open;
                if (isOpen && open !== citation.marker) setOpen(citation.marker);
                if (!isOpen && open === citation.marker) setOpen(null);
              }}>
              <summary>
                [{citation.marker}] {citation.heading} · version {citation.articleVersion}
              </summary>
              <blockquote className="draft__excerpt">{citation.excerpt}</blockquote>
              <a href={`/kb/${citation.articleId}`}>Open article</a>
            </details>
          </li>
        ))}
      </ol>
      {draft.model ? (
        <p className="muted small">
          {draft.model.modelId} · prompt {draft.model.promptVersion} · retrieval {draft.retrieval.mode}
        </p>
      ) : null}
    </div>
  );
}
