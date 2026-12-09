"use client";

import { KB_BODY_MAX, KB_TITLE_MAX, type KbArticleDetail } from "@helpharbor/contracts";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { MarkdownView } from "@/components/markdown-view";
import { KB_STATUS_LABELS, sendKbCommand, type KbCommand } from "@/lib/kb";
import { loginUrl } from "@/lib/return-to";

interface Props {
  /** Null for a new article. */
  article: KbArticleDetail | null;
  csrfToken: string;
}

const PROBLEMS: Record<string, string> = {
  article_in_review: "This version is waiting for review; a reviewer must return it before it can change.",
  not_in_review: "This version is no longer waiting for review.",
  not_a_draft: "Only a draft can be submitted.",
  reviewer_is_author: "You edited this version last, so someone else has to publish it.",
  forbidden: "You do not have permission to do this.",
  network_error: "The API could not be reached; your text is still here.",
};

/**
 * Markdown editor with a live preview and the review workflow buttons. The
 * text stays in the form across failures; a version conflict shows what
 * changed and asks the person to reload instead of overwriting it.
 */
export function KbEditor({ article, csrfToken }: Props) {
  const router = useRouter();
  const latest = article?.latest ?? null;
  const [title, setTitle] = useState(latest?.title ?? "");
  const [body, setBody] = useState(latest?.bodyMarkdown ?? "");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "error" | "conflict" | "ok"; text: string } | null>(null);

  const actions = new Set(article?.allowedActions ?? ["edit"]);
  const editable = actions.has("edit");
  const dirty = !latest || title !== latest.title || body !== latest.bodyMarkdown;

  async function run(command: KbCommand, done: string) {
    setBusy(true);
    setMessage(null);
    const result = await sendKbCommand(article, command, csrfToken);
    setBusy(false);
    if (result.state === "ok") {
      setMessage({ kind: "ok", text: done });
      setNote("");
      if (!article) router.push(`/kb/${result.article.id}`);
      else router.refresh();
      return;
    }
    if (result.state === "unauthenticated") {
      router.push(loginUrl(article ? `/kb/${article.id}` : "/kb/new", true));
      return;
    }
    if (result.state === "conflict") {
      const who = result.latest?.latest?.editedBy?.name;
      setMessage({
        kind: "conflict",
        text: `Someone${who ? ` (last edit by ${who})` : ""} changed this article after you opened it. Copy your text if you need it, then reload to see the latest version.`,
      });
      return;
    }
    setMessage({ kind: "error", text: PROBLEMS[result.code] ?? result.message ?? `The change failed (HTTP ${result.status}).` });
  }

  const input = { title, bodyMarkdown: body };
  return (
    <section className="kb-editor" aria-labelledby="kb-editor-heading">
      <h2 id="kb-editor-heading">
        {article ? `Version ${article.latestVersion}` : "New article"}{" "}
        {latest ? <span className={`kb-status kb-status--${latest.status}`}>{KB_STATUS_LABELS[latest.status]}</span> : null}
      </h2>
      {latest?.reviewNote ? (
        <p className="notice" role="note">
          Returned by {latest.reviewedBy?.name ?? "a reviewer"}: {latest.reviewNote}
        </p>
      ) : null}
      {article && latest?.status === "published" && editable ? (
        <p className="muted small">Saving creates version {article.latestVersion + 1}; this one stays published until that one is.</p>
      ) : null}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void run(article ? { action: "save", input } : { action: "create", input }, "Saved.");
        }}
      >
        <label className="field">
          <span>Title</span>
          <input value={title} maxLength={KB_TITLE_MAX} required readOnly={!editable} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <div className="kb-editor__panes">
          <label className="field">
            <span>
              Text <span className="muted small">(Markdown: # headings, lists, **bold**, *italic*, `code`, [links](https://…))</span>
            </span>
            <textarea
              value={body}
              rows={18}
              maxLength={KB_BODY_MAX}
              required
              readOnly={!editable}
              onChange={(e) => setBody(e.target.value)}
            />
          </label>
          <div className="kb-editor__preview" aria-live="polite">
            <span className="muted small">Preview</span>
            {body.trim() ? <MarkdownView source={body} headingOffset={2} /> : <p className="muted">Nothing to preview yet.</p>}
          </div>
        </div>
        <div className="kb-editor__actions">
          {editable ? (
            <button type="submit" disabled={busy || !dirty || !title.trim() || !body.trim()}>
              {article ? "Save draft" : "Create draft"}
            </button>
          ) : null}
          {article && actions.has("submit") ? (
            <button type="button" disabled={busy || dirty} onClick={() => void run({ action: "submit" }, "Submitted for review.")}>
              Submit for review
            </button>
          ) : null}
          {article && actions.has("publish") ? (
            <button type="button" disabled={busy} onClick={() => void run({ action: "publish" }, "Published.")}>
              Publish version {article.latestVersion}
            </button>
          ) : null}
          {article && latest?.status === "in_review" && !actions.has("publish") && actions.has("return") ? (
            <span className="muted small">You edited this version last; another reviewer must publish it.</span>
          ) : null}
          {dirty && actions.has("submit") ? <span className="muted small">Save your changes before submitting.</span> : null}
        </div>
      </form>
      {article && actions.has("return") ? (
        <form
          className="kb-editor__return"
          onSubmit={(event) => {
            event.preventDefault();
            void run({ action: "return", note }, "Returned to draft.");
          }}
        >
          <label className="field">
            <span>What needs to change?</span>
            <textarea value={note} rows={2} maxLength={1000} onChange={(e) => setNote(e.target.value)} />
          </label>
          <button type="submit" disabled={busy || !note.trim()}>
            Return to draft
          </button>
        </form>
      ) : null}
      {message ? (
        <p className={message.kind === "ok" ? "notice" : "form-error"} role={message.kind === "ok" ? "status" : "alert"}>
          {message.text}{" "}
          {message.kind === "conflict" ? (
            <button type="button" className="link-button" onClick={() => router.refresh()}>
              Reload
            </button>
          ) : null}
        </p>
      ) : null}
    </section>
  );
}
