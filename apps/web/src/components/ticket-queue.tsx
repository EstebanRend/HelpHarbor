import type { TicketListResponse } from "@helpharbor/contracts";
import Link from "next/link";
import type { ApiRead } from "@/lib/ticket-api";
import { QueueSlaBadge } from "./sla-badge";
import { PRIORITY_LABELS, QUEUE_VIEWS, STATUS_LABELS, consoleHref, formatAge, type ConsoleState } from "@/lib/tickets";

interface Props {
  state: ConsoleState;
  queue: ApiRead<TicketListResponse>;
  workspaceName: string;
  timeZone: string;
  now: Date;
}

export function TicketQueue({ state, queue, workspaceName, timeZone, now }: Props) {
  const current = QUEUE_VIEWS.find((v) => v.view === state.view)?.label ?? "Active";

  return (
    <section className="pane pane--queue" aria-labelledby="queue-heading">
      <h2 id="queue-heading">Queue</h2>
      <p className="muted small">Tickets for {workspaceName}</p>
      <nav aria-label="Queue views">
        <ul className="views">
          {QUEUE_VIEWS.map(({ view, label }) => (
            <li key={view}>
              <Link href={consoleHref({ view })} aria-current={view === state.view ? "page" : undefined}>
                {label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      {queue.state === "ok" ? (
        queue.data.tickets.length === 0 ? (
          <p className="empty">
            {state.cursor ? "No more tickets in this view." : `No tickets in “${current}”.`}
          </p>
        ) : (
          <ol className="ticket-list" aria-label={`${current} tickets`}>
            {queue.data.tickets.map((ticket) => {
              const selected = ticket.id === state.ticket;
              return (
                <li key={ticket.id}>
                  <Link
                    href={consoleHref({ view: state.view, cursor: state.cursor, ticket: ticket.id })}
                    className={`ticket-row${selected ? " ticket-row--selected" : ""}`}
                    aria-current={selected ? "true" : undefined}
                  >
                    <span className="ticket-row__top">
                      <span className="ticket-row__number">#{ticket.number}</span>
                      <span className={`status status--${ticket.status}`}>{STATUS_LABELS[ticket.status]}</span>
                      {ticket.priority === "high" || ticket.priority === "urgent" ? (
                        <span className={`priority priority--${ticket.priority}`}>{PRIORITY_LABELS[ticket.priority]}</span>
                      ) : null}
                      <QueueSlaBadge sla={ticket.sla} now={now} />
                      <time className="ticket-row__age" dateTime={ticket.lastActivityAt}>
                        {formatAge(ticket.lastActivityAt, now, timeZone)}
                      </time>
                    </span>
                    <span className="ticket-row__subject">{ticket.subject}</span>
                    <span className="ticket-row__customer">
                      {ticket.customer.displayName} · {ticket.messageCount} {ticket.messageCount === 1 ? "message" : "messages"}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ol>
        )
      ) : (
        <p className="form-error" role="alert">
          {queue.state === "error" ? queue.reason : "The queue could not be loaded."}
        </p>
      )}

      <nav aria-label="Queue pages" className="pager">
        {state.cursor ? <Link href={consoleHref({ view: state.view, ticket: state.ticket })}>First page</Link> : null}
        {queue.state === "ok" && queue.data.nextCursor ? (
          <Link href={consoleHref({ view: state.view, cursor: queue.data.nextCursor, ticket: state.ticket })}>Next page</Link>
        ) : null}
      </nav>
    </section>
  );
}
