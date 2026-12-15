import { hasPermission, type SlaReportResponse } from "@helpharbor/contracts";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { AppHeader } from "@/components/app-header";
import {
  chartBars,
  chartSummary,
  describeDuration,
  formatMinutes,
  loadKbGaps,
  loadReconciliation,
  loadSlaReport,
  rangeQuery,
  readReportRange,
  type ReportRead,
} from "@/lib/reports";
import { loginUrl } from "@/lib/return-to";
import { apiGet, requireSession } from "@/lib/server-session";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Reports" };

const PATH = "/reports";

function failure(result: Exclude<ReportRead<unknown>, { state: "ok" }>, what: string): ReactNode {
  const reason = result.state === "error" ? result.reason : "Not allowed.";
  return (
    <p className="form-error" role="alert">
      {what} could not be loaded. {reason}
    </p>
  );
}

function DailyChart({ report }: { report: SlaReportResponse }) {
  const bars = chartBars(report);
  const max = Math.max(1, ...bars.map((b) => b.created));
  const width = Math.max(bars.length * 14, 140);
  const height = 120;
  const slot = width / bars.length;
  const summaryId = "daily-chart-summary";
  return (
    <figure className="report-chart">
      <svg
        viewBox={`0 0 ${width} ${height + 4}`}
        role="img"
        aria-labelledby={summaryId}
        preserveAspectRatio="none"
        className="report-chart-svg"
      >
        {bars.map((bar, i) => {
          const h = (bar.created / max) * height;
          return (
            <g key={bar.date}>
              <title>{`${bar.date}: ${bar.created} received, ${bar.breaches} missed targets`}</title>
              <rect x={i * slot + slot * 0.15} y={height - h} width={slot * 0.7} height={h} className="bar-created" />
              {bar.breaches > 0 ? <rect x={i * slot + slot * 0.15} y={height + 1} width={slot * 0.7} height={3} className="bar-breach" /> : null}
            </g>
          );
        })}
      </svg>
      <figcaption id={summaryId}>{chartSummary(report)}</figcaption>
      <p className="muted report-legend">
        Bars: tickets received per day. A red mark under a bar: at least one SLA target missed that day.
      </p>
    </figure>
  );
}

function SlaSection({ report }: { report: SlaReportResponse }) {
  const { totals } = report;
  const live = report.days.filter((d) => d.source === "live").length;
  return (
    <section aria-labelledby="sla-heading">
      <h2 id="sla-heading">SLA performance</h2>
      <dl className="report-tiles">
        <div>
          <dt>Tickets received</dt>
          <dd>{totals.ticketsCreated}</dd>
        </div>
        <div>
          <dt>First response</dt>
          <dd>{formatMinutes(totals.firstResponse.medianMins)}</dd>
          <dd className="muted">{describeDuration(totals.firstResponse)}</dd>
        </div>
        <div>
          <dt>Resolution</dt>
          <dd>{formatMinutes(totals.resolution.medianMins)}</dd>
          <dd className="muted">{describeDuration(totals.resolution)}</dd>
        </div>
        <div>
          <dt>Missed targets</dt>
          <dd>{totals.breaches.firstResponse + totals.breaches.resolution}</dd>
          <dd className="muted">
            {totals.breaches.firstResponse} first response, {totals.breaches.resolution} resolution
          </dd>
        </div>
      </dl>
      <DailyChart report={report} />
      <details>
        <summary>Daily figures ({report.days.length} days, {live} computed live)</summary>
        <div className="table-scroll">
          <table className="table">
            <caption>Medians and 90th percentiles are wall-clock time from when the ticket was received.</caption>
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Received</th>
                <th scope="col">First response (median / p90)</th>
                <th scope="col">Resolution (median / p90)</th>
                <th scope="col">Missed first response</th>
                <th scope="col">Missed resolution</th>
                <th scope="col">Source</th>
              </tr>
            </thead>
            <tbody>
              {report.days.map((day) => (
                <tr key={day.date}>
                  <th scope="row">{day.date}</th>
                  <td>{day.ticketsCreated}</td>
                  <td>
                    {formatMinutes(day.firstResponse.medianMins)} / {formatMinutes(day.firstResponse.p90Mins)}
                  </td>
                  <td>
                    {formatMinutes(day.resolution.medianMins)} / {formatMinutes(day.resolution.p90Mins)}
                  </td>
                  <td>{day.breaches.firstResponse}</td>
                  <td>{day.breaches.resolution}</td>
                  <td>{day.source === "rollup" ? "Daily rollup" : "Live"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}

export default async function ReportsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const session = await requireSession(PATH);
  const role = session.activeTenant?.role;
  const timeZone = session.activeTenant?.tenant.timezone ?? "UTC";
  const allowed = role !== undefined && hasPermission(role, "reports:read");
  const { range, notice } = readReportRange(await searchParams, new Date(), timeZone);

  let content: ReactNode;
  if (!allowed) {
    content = <p className="empty">Reports are for leads and admins of this workspace.</p>;
  } else {
    const [sla, reconciliation, gaps] = await Promise.all([
      loadSlaReport(apiGet, range),
      loadReconciliation(apiGet, range),
      loadKbGaps(apiGet, range),
    ]);
    if ([sla, reconciliation, gaps].some((r) => r.state === "unauthenticated")) redirect(loginUrl(PATH, true));
    const query = rangeQuery(range);
    content = (
      <>
        <p className="report-exports">
          <a className="button-link" href={`/reports/export?kind=sla&${query}`} download>
            Download SLA figures (CSV)
          </a>{" "}
          <a className="button-link" href={`/reports/export?kind=kb-gaps&${query}`} download>
            Download knowledge-base gaps (CSV)
          </a>
        </p>
        {sla.state === "ok" ? <SlaSection report={sla.data} /> : failure(sla, "SLA figures")}
        <section aria-labelledby="reconciliation-heading">
          <h2 id="reconciliation-heading">Rollup check</h2>
          {reconciliation.state === "ok" ? (
            <>
              <p>
                {reconciliation.data.summary.match} days match the event log, {reconciliation.data.summary.mismatch} differ and{" "}
                {reconciliation.data.summary.missing} have no stored rollup yet.
              </p>
              {reconciliation.data.summary.mismatch > 0 ? (
                <ul>
                  {reconciliation.data.days
                    .filter((d) => d.status === "mismatch")
                    .map((d) => (
                      <li key={d.date}>
                        {d.date}: {d.differences.join(", ")}
                      </li>
                    ))}
                </ul>
              ) : null}
            </>
          ) : (
            failure(reconciliation, "The rollup check")
          )}
        </section>
        <section aria-labelledby="gaps-heading">
          <h2 id="gaps-heading">Knowledge-base gaps</h2>
          {gaps.state !== "ok" ? (
            failure(gaps, "Knowledge-base gaps")
          ) : gaps.data.groups.length === 0 ? (
            <p className="empty">
              No gaps: every reply draft in this period found relevant articles and answered its questions ({gaps.data.totals.drafts}{" "}
              drafts).
            </p>
          ) : (
            <>
              <p className="muted">
                {gaps.data.totals.drafts} drafts requested: {gaps.data.totals.noCoverage} found no relevant article,{" "}
                {gaps.data.totals.unanswered} questions were left unanswered
                {gaps.data.totals.ungrouped > 0 ? `, ${gaps.data.totals.ungrouped} signals had no usable words` : ""}.
                {gaps.data.truncated ? " Only the newest 5,000 drafts were read." : ""}
              </p>
              <div className="table-scroll">
                <table className="table">
                  <caption>Topics the knowledge base couldn&apos;t answer, most tickets first.</caption>
                  <thead>
                    <tr>
                      <th scope="col">Topic</th>
                      <th scope="col">Tickets</th>
                      <th scope="col">No article</th>
                      <th scope="col">Unanswered</th>
                      <th scope="col">Last seen</th>
                      <th scope="col">Examples</th>
                    </tr>
                  </thead>
                  <tbody>
                    {gaps.data.groups.map((g) => (
                      <tr key={`${g.terms.join(" ")}-${g.firstSeenAt}`}>
                        <th scope="row">{g.terms.join(", ")}</th>
                        <td>{g.tickets}</td>
                        <td>{g.noCoverage}</td>
                        <td>{g.unanswered}</td>
                        <td>{g.lastSeenAt.slice(0, 10)}</td>
                        <td>{g.ticketNumbers.map((n) => `#${n}`).join(", ")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </section>
      </>
    );
  }

  return (
    <div className="console">
      <AppHeader session={session} currentPath={PATH} />
      <main id="main" className="page">
        <h1>Reports</h1>
        <p className="muted">
          Days are calendar days in the workspace time zone ({timeZone}). Figures come from the ticket event log; see the metric
          definitions in the documentation.
        </p>
        {allowed ? (
          <form className="kb-toolbar" method="get" action={PATH} aria-label="Report period">
            <label className="field">
              <span>From</span>
              <input type="date" name="from" defaultValue={range.from} required />
            </label>
            <label className="field">
              <span>To</span>
              <input type="date" name="to" defaultValue={range.to} required />
            </label>
            <button type="submit">Show</button>
          </form>
        ) : null}
        {notice ? (
          <p className="form-error" role="status">
            {notice}
          </p>
        ) : null}
        {content}
      </main>
    </div>
  );
}
