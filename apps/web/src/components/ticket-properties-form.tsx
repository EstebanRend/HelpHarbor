"use client";

import { TicketPrioritySchema, type AssigneeListResponse, type TicketDetail, type TicketPriority, type TicketStatus } from "@helpharbor/contracts";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { changedFields, commandErrorMessage, conflictMessage, updateTicket } from "@/lib/ticket-commands";
import { PRIORITY_LABELS, STATUS_LABELS } from "@/lib/tickets";

interface Props {
  ticket: TicketDetail;
  assignees: AssigneeListResponse["assignees"];
  currentUserId: string;
  canAssignOthers: boolean;
  csrfToken: string;
}

const UNASSIGNED = "";

/**
 * Status, priority and assignee. Only the fields that differ from the loaded
 * ticket are sent, with its version as `If-Match`.
 */
export function TicketPropertiesForm({ ticket, assignees, currentUserId, canAssignOthers, csrfToken }: Props) {
  const router = useRouter();
  const [status, setStatus] = useState<TicketStatus>(ticket.status);
  const [priority, setPriority] = useState<TicketPriority>(ticket.priority);
  const [assigneeId, setAssigneeId] = useState<string>(ticket.assigneeId ?? UNASSIGNED);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const closed = ticket.status === "closed";
  const assignedToOther = ticket.assigneeId !== null && ticket.assigneeId !== currentUserId;
  // Agents may take a ticket or let go of their own; anything else is a lead's or admin's call.
  const canChangeAssignee = canAssignOthers || !assignedToOther;
  const assigneeOptions = assignees.filter(
    (a) => canAssignOthers || a.userId === currentUserId || a.userId === ticket.assigneeId,
  );

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const update = changedFields(ticket, { status, priority, assigneeId: assigneeId === UNASSIGNED ? null : assigneeId });
    if (!update) return;
    setBusy(true);
    setProblem(null);
    setSaved(false);
    const result = await updateTicket(ticket.id, ticket.version, update, csrfToken);
    setBusy(false);
    switch (result.state) {
      case "ok":
        setSaved(true);
        router.refresh();
        return;
      case "conflict":
        if (result.latest) {
          setStatus(result.latest.ticket.status);
          setPriority(result.latest.ticket.priority);
          setAssigneeId(result.latest.ticket.assigneeId ?? UNASSIGNED);
        }
        setProblem(conflictMessage(result.latest, ticket.messageCount, "The form now shows the current values."));
        router.refresh();
        return;
      case "unauthenticated":
        window.location.assign(`/login?expired=1&returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`);
        return;
      case "failed":
        setProblem(commandErrorMessage(result.code));
    }
  }

  return (
    <form className="properties-form" onSubmit={(e) => void onSubmit(e)} aria-label="Ticket properties">
      <label htmlFor="prop-status">Status</label>
      <select id="prop-status" value={status} disabled={closed} onChange={(e) => setStatus(e.target.value as TicketStatus)}>
        <option value={ticket.status}>{STATUS_LABELS[ticket.status]}</option>
        {ticket.allowedStatuses.map((s) => (
          <option key={s} value={s}>
            {STATUS_LABELS[s]}
          </option>
        ))}
      </select>

      <label htmlFor="prop-priority">Priority</label>
      <select
        id="prop-priority"
        value={priority}
        disabled={closed}
        onChange={(e) => setPriority(e.target.value as TicketPriority)}
      >
        {TicketPrioritySchema.options.map((p) => (
          <option key={p} value={p}>
            {PRIORITY_LABELS[p]}
          </option>
        ))}
      </select>

      <label htmlFor="prop-assignee">Assignee</label>
      <select
        id="prop-assignee"
        value={assigneeId}
        disabled={closed || !canChangeAssignee}
        onChange={(e) => setAssigneeId(e.target.value)}
      >
        <option value={UNASSIGNED}>Unassigned</option>
        {assigneeOptions.map((a) => (
          <option key={a.userId} value={a.userId}>
            {a.userId === currentUserId ? `${a.displayName} (you)` : a.displayName}
          </option>
        ))}
      </select>
      {!canChangeAssignee && !closed ? (
        <p className="muted small">Assigned to a teammate; ask a lead to reassign it.</p>
      ) : null}

      {closed ? (
        <p className="muted small">Closed tickets can't be changed.</p>
      ) : (
        <button type="submit" disabled={busy}>
          {busy ? "Saving…" : "Save changes"}
        </button>
      )}
      {problem ? (
        <p className="form-error" role="alert">
          {problem}
        </p>
      ) : null}
      {saved ? (
        <p className="muted small" role="status">
          Saved.
        </p>
      ) : null}
    </form>
  );
}
