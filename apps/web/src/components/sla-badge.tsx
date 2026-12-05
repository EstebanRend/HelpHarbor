import type { TicketSla } from "@helpharbor/contracts";
import { SLA_TARGET_LABELS, queueSlaBadge, slaTargetView, type SlaTargetView } from "@/lib/sla";
import { formatDateTime, PRIORITY_LABELS } from "@/lib/tickets";

export function SlaBadge({ view, prefix }: { view: SlaTargetView; prefix?: string }) {
  return (
    <span className={`sla sla--${view.tone}`}>
      {prefix ? `${prefix}: ` : null}
      {view.label}
    </span>
  );
}

/** The queue's one badge per ticket (see `queueSlaBadge`). */
export function QueueSlaBadge({ sla, now }: { sla: TicketSla | null; now: Date }) {
  const badge = queueSlaBadge(sla, now);
  if (!badge) return null;
  return <SlaBadge view={badge} prefix={badge.target === "firstResponse" ? "Reply" : "Resolve"} />;
}

/** Both targets of the open ticket, with due times in the workspace's zone and the versions they come from. */
export function SlaSummary({ sla, now, timeZone }: { sla: TicketSla | null; now: Date; timeZone: string }) {
  if (!sla) {
    return <p className="muted small">No SLA: the workspace had no business calendar or policy for this priority when the ticket arrived.</p>;
  }
  return (
    <section aria-labelledby="sla-heading" className="sla-summary">
      <h3 id="sla-heading" className="pane__subheading">
        SLA
      </h3>
      <dl className="properties">
        {(["firstResponse", "resolution"] as const).map((name) => {
          const target = sla[name];
          return (
            <div key={name} className="sla-summary__row">
              <dt>{SLA_TARGET_LABELS[name]}</dt>
              <dd>
                <SlaBadge view={slaTargetView(target, now)} />
                <br />
                <span className="muted small">
                  {target.dueAt && target.state === "running" ? `Due ${formatDateTime(target.dueAt, timeZone)} · ` : null}
                  {target.targetMins} business min target
                </span>
              </dd>
            </div>
          );
        })}
      </dl>
      <p className="muted small">
        {PRIORITY_LABELS[sla.priority]} policy v{sla.policyVersion} · business calendar v{sla.calendarVersion}. Paused while
        waiting on the customer or on hold.
      </p>
    </section>
  );
}
