import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AppHeader } from "@/components/app-header";
import { Conversation } from "@/components/conversation";
import { LiveConsole, LiveStatus, PresenceBanner } from "@/components/live-console";
import { ReplyComposer } from "@/components/reply-composer";
import { SlaSummary } from "@/components/sla-badge";
import { TicketPropertiesForm } from "@/components/ticket-properties-form";
import { TicketQueue } from "@/components/ticket-queue";
import { TicketTimeline } from "@/components/ticket-timeline";
import { TriagePanel } from "@/components/triage-panel";
import { fetchApiStatus } from "@/lib/api-status";
import { loginUrl } from "@/lib/return-to";
import { apiBaseUrl, apiGet, requireSession } from "@/lib/server-session";
import { hasPermission } from "@helpharbor/contracts";
import { loadAssignees, loadMacros, loadMessages, loadQueue, loadTicket, loadTimeline } from "@/lib/ticket-api";
import { consoleHref, formatDateTime, parseConsoleState } from "@/lib/tickets";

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

  const canReply = hasPermission(active.role, "tickets:reply");
  const [api, queue, ticket, messages, timeline, assignees, macros] = await Promise.all([
    fetchApiStatus(apiBaseUrl()),
    loadQueue(apiGet, state.view, state.cursor),
    state.ticket ? loadTicket(apiGet, state.ticket) : Promise.resolve(null),
    state.ticket ? loadMessages(apiGet, state.ticket, state.messages) : Promise.resolve(null),
    state.ticket ? loadTimeline(apiGet, state.ticket) : Promise.resolve(null),
    state.ticket ? loadAssignees(apiGet) : Promise.resolve(null),
    state.ticket && canReply ? loadMacros(apiGet) : Promise.resolve(null),
  ]);
  if ([queue, ticket, messages, timeline, assignees, macros].some((read) => read?.state === "unauthenticated")) {
    redirect(loginUrl(here, true));
  }

  const timeZone = active.tenant.timezone;
  const now = new Date();
  const detail = ticket?.state === "ok" ? ticket.data : null;
  const team = assignees?.state === "ok" ? assignees.data.assignees : [];
  const names = new Map(team.map((a) => [a.userId, a.displayName]));
  const macroOptions =
    macros?.state === "ok" ? macros.data.macros.map((m) => ({ id: m.id, name: m.name, kind: m.kind })) : [];

  return (
    <LiveConsole workspaceId={active.tenant.id} selfUserId={session.user.id} ticketId={detail?.id ?? null}>
    <div className="console">
      <AppHeader session={session} currentPath="/console">
        <span className={`api-status api-status--${api.state}`} role="status">
          {api.state === "up" ? `API ${api.health.version} online` : api.reason}
        </span>
        <LiveStatus />
      </AppHeader>

      <main id="main" className="console__panes">
        <TicketQueue state={state} queue={queue} workspaceName={active.tenant.name} timeZone={timeZone} now={now} />
        <Conversation
          state={state}
          ticket={ticket}
          messages={messages}
          timeZone={timeZone}
          composer={
            detail ? (
              <>
              <PresenceBanner />
              {canReply ? (
              // Keyed by ticket only: a reload after sending, a conflict or a live update keeps the draft.
              <ReplyComposer
                key={detail.id}
                ticketId={detail.id}
                version={detail.version}
                messageCount={detail.messageCount}
                status={detail.status}
                allowedStatuses={detail.allowedStatuses}
                csrfToken={session.csrfToken}
                macros={macroOptions}
              />
              ) : null}
              </>
            ) : null
          }
        />

        <aside className="pane" aria-labelledby="properties-heading">
          <h2 id="properties-heading">Properties</h2>
          {detail ? (
            <>
            {canReply ? (
              // Keyed by version: after a save or a conflict the form shows the ticket as it is now.
              <TicketPropertiesForm
                key={`${detail.id}.${detail.version}`}
                ticket={detail}
                assignees={team}
                currentUserId={session.user.id}
                canAssignOthers={hasPermission(active.role, "tickets:assign_others")}
                csrfToken={session.csrfToken}
              />
            ) : null}
            <dl className="properties">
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
              <dt>First response</dt>
              <dd>{detail.firstRespondedAt ? formatDateTime(detail.firstRespondedAt, timeZone) : <span className="muted">Not yet</span>}</dd>
            </dl>
            <SlaSummary sla={detail.sla} now={now} timeZone={timeZone} />
            {/* Keyed by version: after accepting or any other change it reads the suggestion and preview again. */}
            <TriagePanel
              key={`triage.${detail.id}.${detail.version}`}
              ticketId={detail.id}
              version={detail.version}
              status={detail.status}
              canDecide={canReply}
              csrfToken={session.csrfToken}
              timeZone={timeZone}
            />
            <h3 className="pane__subheading">History</h3>
            <TicketTimeline timeline={timeline} names={names} currentUserId={session.user.id} timeZone={timeZone} />
            </>
          ) : (
            <p className="empty">Ticket details appear here.</p>
          )}
          <p className="muted small">Times in {timeZone}.</p>
        </aside>
      </main>
    </div>
    </LiveConsole>
  );
}
