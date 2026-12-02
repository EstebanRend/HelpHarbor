import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AppHeader } from "@/components/app-header";
import { Conversation } from "@/components/conversation";
import { TicketQueue } from "@/components/ticket-queue";
import { fetchApiStatus } from "@/lib/api-status";
import { loginUrl } from "@/lib/return-to";
import { apiBaseUrl, apiGet, requireSession } from "@/lib/server-session";
import { loadMessages, loadQueue, loadTicket } from "@/lib/ticket-api";
import { PRIORITY_LABELS, STATUS_LABELS, assigneeLabel, consoleHref, formatDateTime, parseConsoleState } from "@/lib/tickets";

// Session, queue and API status are read on every request, never at build time.
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Agent console",
};

interface Props {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function ConsolePage({ searchParams }: Props) {
  const state = parseConsoleState(await searchParams);
  const here = consoleHref(state);
  const session = await requireSession(here);
  const active = session.activeTenant;

  if (!active) {
    return (
      <div className="console">
        <AppHeader session={session} currentPath="/console" />
        <main id="main" className="page">
          <h1>No workspace yet</h1>
          <p className="empty">You are not a member of any workspace. Ask a workspace admin to invite you.</p>
        </main>
      </div>
    );
  }

  const [api, queue, ticket, messages] = await Promise.all([
    fetchApiStatus(apiBaseUrl()),
    loadQueue(apiGet, state.view, state.cursor),
    state.ticket ? loadTicket(apiGet, state.ticket) : Promise.resolve(null),
    state.ticket ? loadMessages(apiGet, state.ticket, state.messages) : Promise.resolve(null),
  ]);
  if ([queue, ticket, messages].some((read) => read?.state === "unauthenticated")) redirect(loginUrl(here, true));

  const timeZone = active.tenant.timezone;
  const detail = ticket?.state === "ok" ? ticket.data : null;

  return (
    <div className="console">
      <AppHeader session={session} currentPath="/console">
        <span className={`api-status api-status--${api.state}`} role="status">
          {api.state === "up" ? `API ${api.health.version} online` : api.reason}
        </span>
      </AppHeader>

      <main id="main" className="console__panes">
        <TicketQueue state={state} queue={queue} workspaceName={active.tenant.name} timeZone={timeZone} now={new Date()} />
        <Conversation state={state} ticket={ticket} messages={messages} timeZone={timeZone} />

        <aside className="pane" aria-labelledby="properties-heading">
          <h2 id="properties-heading">Properties</h2>
          {detail ? (
            <dl className="properties">
              <dt>Status</dt>
              <dd>
                <span className={`status status--${detail.status}`}>{STATUS_LABELS[detail.status]}</span>
              </dd>
              <dt>Priority</dt>
              <dd>{PRIORITY_LABELS[detail.priority]}</dd>
              <dt>Assignee</dt>
              <dd>{assigneeLabel(detail.assigneeId, session.user.id)}</dd>
              <dt>Customer</dt>
              <dd>
                {detail.customer.displayName}
                <br />
                <span className="muted">{detail.customer.email}</span>
              </dd>
              <dt>Channel</dt>
              <dd>Email</dd>
              <dt>Created</dt>
              <dd>{formatDateTime(detail.createdAt, timeZone)}</dd>
              <dt>Last activity</dt>
              <dd>{formatDateTime(detail.lastActivityAt, timeZone)}</dd>
              {detail.followUpOfTicketId ? (
                <>
                  <dt>Follow-up of</dt>
                  <dd>
                    <a href={consoleHref({ view: "all", ticket: detail.followUpOfTicketId })}>Earlier closed ticket</a>
                  </dd>
                </>
              ) : null}
              <dt>First response due</dt>
              <dd className="muted">SLA policies arrive in a later week</dd>
            </dl>
          ) : (
            <p className="empty">Ticket details appear here.</p>
          )}
          <p className="muted small">Times in {timeZone}.</p>
        </aside>
      </main>
    </div>
  );
}
