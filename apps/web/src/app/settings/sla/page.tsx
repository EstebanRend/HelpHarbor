import { SlaCalendarResponseSchema, SlaPolicyListResponseSchema, hasPermission } from "@helpharbor/contracts";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { AppHeader } from "@/components/app-header";
import { SlaCalendarEditor } from "@/components/sla-calendar-editor";
import { loginUrl } from "@/lib/return-to";
import { apiGet, requireSession } from "@/lib/server-session";
import { formatDuration, localWallTime } from "@/lib/sla";
import { PRIORITY_LABELS } from "@/lib/tickets";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "SLA policies",
};

const PATH = "/settings/sla";

export default async function SlaSettingsPage() {
  const session = await requireSession(PATH);
  const role = session.activeTenant?.role;
  const allowed = role !== undefined && hasPermission(role, "sla:manage");

  let content: ReactNode;
  if (!allowed) {
    content = <p className="empty">Only workspace admins can change business hours and SLA policies.</p>;
  } else {
    const [calendarRes, policiesRes] = await Promise.all([apiGet("/api/v1/sla/calendar"), apiGet("/api/v1/sla/policies")]);
    if (calendarRes.status === 401 || policiesRes.status === 401) redirect(loginUrl(PATH, true));
    const calendar = SlaCalendarResponseSchema.safeParse(await calendarRes.json().catch(() => null));
    const policies = SlaPolicyListResponseSchema.safeParse(await policiesRes.json().catch(() => null));
    if (!calendar.success || !policies.success) {
      content = (
        <p className="form-error" role="alert">
          SLA settings could not be loaded (HTTP {calendarRes.status} / {policiesRes.status}).
        </p>
      );
    } else {
      const current = policies.data.policies.flatMap((p) => (p.current ? [p.current] : []));
      content = (
        <>
          <section aria-labelledby="policies-heading">
            <h2 id="policies-heading">Targets per priority</h2>
            <div className="table-scroll">
            <table className="table">
              <caption>Business time allowed; only open business hours count.</caption>
              <thead>
                <tr>
                  <th scope="col">Priority</th>
                  <th scope="col">First response</th>
                  <th scope="col">Resolution</th>
                  <th scope="col">Version</th>
                </tr>
              </thead>
              <tbody>
                {policies.data.policies.map(({ priority, current: p }) => (
                  <tr key={priority}>
                    <td>{PRIORITY_LABELS[priority]}</td>
                    <td>{p ? formatDuration(p.firstResponseMins * 60_000, { days: false }) : "—"}</td>
                    <td>{p ? formatDuration(p.resolutionMins * 60_000, { days: false }) : "—"}</td>
                    <td>{p ? `v${p.version}` : "No policy: tickets of this priority get no SLA"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          </section>
          <SlaCalendarEditor
            key={calendar.data.calendar?.version ?? 0}
            calendar={calendar.data.calendar}
            policies={current}
            csrfToken={session.csrfToken}
            defaultReceived={localWallTime(new Date(), calendar.data.calendar?.timeZone ?? session.activeTenant!.tenant.timezone)}
          />
        </>
      );
    }
  }

  return (
    <div className="console">
      <AppHeader session={session} currentPath={PATH} />
      <main id="main" className="page">
        <h1>SLA policies</h1>
        <p className="muted">
          Changes create a new version. Tickets keep the calendar and policy versions they arrived with; a priority change
          moves a ticket to that priority&apos;s current policy.
        </p>
        {content}
      </main>
    </div>
  );
}
