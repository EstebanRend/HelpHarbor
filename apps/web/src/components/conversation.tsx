import type { MessageListResponse, TicketDetail, TicketMessage } from "@helpharbor/contracts";
import Link from "next/link";
import type { ReactNode } from "react";
import type { ApiRead } from "@/lib/ticket-api";
import {
  audienceLabel,
  consoleHref,
  countByKind,
  filterMessages,
  formatDateTime,
  formattedMessageDocument,
  type ConsoleState,
  type MessageFilter,
} from "@/lib/tickets";

interface Props {
  state: ConsoleState;
  ticket: ApiRead<TicketDetail> | null;
  messages: ApiRead<MessageListResponse> | null;
  timeZone: string;
  /** Reply composer, shown under the conversation once the ticket has loaded. */
  composer?: ReactNode;
}

const FILTERS: ReadonlyArray<{ show: MessageFilter; label: string }> = [
  { show: "all", label: "Everything" },
  { show: "public", label: "Public" },
  { show: "internal", label: "Internal notes" },
];

function Message({ message, timeZone }: { message: TicketMessage; timeZone: string }) {
  const internal = message.kind === "internal";
  return (
    <li>
      <article
        className={`message message--${message.kind} message--${message.authorType}`}
        aria-label={`${internal ? "Internal note" : "Message"} from ${message.authorName}`}
      >
        <header className="message__header">
          <span className="message__audience">{audienceLabel(message)}</span>
          <span className="message__author">{message.authorName}</span>
          <time dateTime={message.occurredAt}>{formatDateTime(message.occurredAt, timeZone)}</time>
        </header>
        <div className="message__body">{message.bodyText}</div>
        {message.bodyHtml ? (
          <details className="message__formatted">
            <summary>Show formatted email</summary>
            {/* Sanitized by the API; the empty sandbox blocks scripts, forms and same-origin access as well. */}
            <iframe
              title={`Formatted email from ${message.authorName}`}
              sandbox=""
              srcDoc={formattedMessageDocument(message.bodyHtml)}
              referrerPolicy="no-referrer"
            />
          </details>
        ) : null}
      </article>
    </li>
  );
}

export function Conversation({ state, ticket, messages, timeZone, composer }: Props) {
  if (!state.ticket || !ticket) {
    return (
      <section className="pane pane--wide" aria-labelledby="conversation-heading">
        <h2 id="conversation-heading">Conversation</h2>
        <p className="empty">Select a ticket to read the conversation.</p>
      </section>
    );
  }
  if (ticket.state !== "ok") {
    return (
      <section className="pane pane--wide" aria-labelledby="conversation-heading">
        <h2 id="conversation-heading">Conversation</h2>
        <p className="form-error" role="alert">
          {ticket.state === "not_found"
            ? "This ticket does not exist in the current workspace."
            : ticket.state === "error"
              ? ticket.reason
              : "The ticket could not be loaded."}
        </p>
      </section>
    );
  }

  const loaded = messages?.state === "ok" ? messages.data.messages : [];
  const visible = filterMessages(loaded, state.show);
  const counts = countByKind(loaded);

  return (
    <section className="pane pane--wide" aria-labelledby="conversation-heading">
      <h2 id="conversation-heading">
        <span className="conversation__number">#{ticket.data.number}</span> {ticket.data.subject}
      </h2>
      <nav aria-label="Message filter" className="segmented">
        {FILTERS.map(({ show, label }) => (
          <Link
            key={show}
            href={consoleHref({ ...state, show, messages: undefined })}
            aria-current={state.show === show ? "true" : undefined}
          >
            {label}
            {show === "all" ? null : ` (${counts[show]})`}
          </Link>
        ))}
      </nav>

      {messages?.state === "ok" ? (
        visible.length === 0 ? (
          <p className="empty">{state.show === "internal" ? "No internal notes on this ticket." : "No public messages."}</p>
        ) : (
          <ol className="messages" aria-label="Messages, oldest first">
            {visible.map((message) => (
              <Message key={message.id} message={message} timeZone={timeZone} />
            ))}
          </ol>
        )
      ) : (
        <p className="form-error" role="alert">
          {messages?.state === "error" ? messages.reason : "The conversation could not be loaded."}
        </p>
      )}

      <nav aria-label="Conversation pages" className="pager">
        {state.messages ? <Link href={consoleHref({ ...state, messages: undefined })}>First messages</Link> : null}
        {messages?.state === "ok" && messages.data.nextCursor ? (
          <Link href={consoleHref({ ...state, messages: messages.data.nextCursor })}>Later messages</Link>
        ) : null}
      </nav>

      {composer}
    </section>
  );
}
