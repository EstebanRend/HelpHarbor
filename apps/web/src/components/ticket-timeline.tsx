import type { TicketTimelineResponse } from "@helpharbor/contracts";
import type { ApiRead } from "@/lib/ticket-api";
import { describeTimelineEntry } from "@/lib/ticket-commands";
import { formatDateTime } from "@/lib/tickets";

interface Props {
  timeline: ApiRead<TicketTimelineResponse> | null;
  names: ReadonlyMap<string, string>;
  currentUserId: string;
  timeZone: string;
}

/** The ticket's audit history, oldest first; nothing here can be edited. */
export function TicketTimeline({ timeline, names, currentUserId, timeZone }: Props) {
  if (!timeline) return null;
  if (timeline.state !== "ok") {
    return (
      <p className="form-error" role="alert">
        {timeline.state === "error" ? timeline.reason : "The history could not be loaded."}
      </p>
    );
  }
  const { events, nextCursor } = timeline.data;
  return (
    <>
      <ol className="timeline" aria-label="History, oldest first">
        {events.map((entry) => (
          <li key={entry.id} className={`timeline__entry timeline__entry--${entry.type.replace(".", "-")}`}>
            <span className="timeline__who">{entry.actor.type === "user" && entry.actor.id === currentUserId ? "You" : entry.actor.name}</span>{" "}
            {describeTimelineEntry(entry, names, currentUserId)}
            <br />
            <time className="muted small" dateTime={entry.at}>
              {formatDateTime(entry.at, timeZone)}
            </time>
          </li>
        ))}
      </ol>
      {nextCursor ? <p className="muted small">Only the first 200 entries are shown.</p> : null}
    </>
  );
}
