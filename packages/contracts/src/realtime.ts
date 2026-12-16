import { z } from "zod";
import { ObjectIdSchema } from "./common";

/**
 * Socket.IO endpoint of the API. It sits under `/api/` so the web app's
 * `/api/*` proxy and the API's CORS rules cover it like any other route.
 */
export const REALTIME_PATH = "/api/v1/realtime";

/** Events the browser sends. Every one takes an acknowledgement callback. */
export const REALTIME_CLIENT_EVENTS = {
  joinTicket: "ticket.join",
  leaveTicket: "ticket.leave",
  heartbeat: "presence.heartbeat",
} as const;

/** Events the API sends. */
export const REALTIME_SERVER_EVENTS = {
  presenceChanged: "presence.changed",
  /** Sent once before the API disconnects a socket whose session or membership ended. */
  sessionEnded: "session.ended",
  /** A ticket of the socket's workspace changed; sent to the whole workspace room. */
  ticketEvent: "ticket.event",
} as const;

/** A socket may watch at most this many tickets at once. */
export const REALTIME_MAX_TICKET_ROOMS = 20;

/** What a staff member is doing on a ticket; "replying" drives the collision banner. */
export const PresenceActivitySchema = z.enum(["viewing", "replying"]);
export type PresenceActivity = z.infer<typeof PresenceActivitySchema>;

export const TicketRoomRequestSchema = z.strictObject({ ticketId: ObjectIdSchema });
export type TicketRoomRequest = z.infer<typeof TicketRoomRequestSchema>;

export const PresenceHeartbeatSchema = z.strictObject({
  ticketId: ObjectIdSchema,
  activity: PresenceActivitySchema,
});
export type PresenceHeartbeat = z.infer<typeof PresenceHeartbeatSchema>;

/** One person on a ticket. Several tabs of the same person collapse into one viewer. */
export const PresenceViewerSchema = z.object({
  userId: ObjectIdSchema,
  displayName: z.string(),
  activity: PresenceActivitySchema,
  /** When the person started their current activity. */
  since: z.iso.datetime(),
});
export type PresenceViewer = z.infer<typeof PresenceViewerSchema>;

export const PresenceChangedSchema = z.object({
  ticketId: ObjectIdSchema,
  /** Ordered by display name; includes the receiving user when they are on the ticket. */
  viewers: z.array(PresenceViewerSchema),
});
export type PresenceChanged = z.infer<typeof PresenceChangedSchema>;

export const REALTIME_ERROR_CODES = [
  "invalid_payload",
  "not_found",
  "not_joined",
  "too_many_rooms",
  "session_expired",
  "unavailable",
  "rate_limited",
] as const;

/** A socket may send this many events per window; more are refused with `rate_limited` until the window ends. */
export const REALTIME_EVENTS_PER_WINDOW = 30;
export const REALTIME_EVENT_WINDOW_MS = 10_000;
export const RealtimeErrorCodeSchema = z.enum(REALTIME_ERROR_CODES);
export type RealtimeErrorCode = z.infer<typeof RealtimeErrorCodeSchema>;

export const RealtimeErrorSchema = z.object({ code: RealtimeErrorCodeSchema, message: z.string() });

export const RealtimeFailureAckSchema = z.object({ ok: z.literal(false), error: RealtimeErrorSchema });

/** Acknowledgement of `ticket.join`: the current presence and how often to send heartbeats. */
export const TicketJoinAckSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    presence: PresenceChangedSchema,
    heartbeatSeconds: z.number().int().positive(),
  }),
  RealtimeFailureAckSchema,
]);
export type TicketJoinAck = z.infer<typeof TicketJoinAckSchema>;

/** Acknowledgement of `ticket.leave` and `presence.heartbeat`. */
export const RealtimeAckSchema = z.discriminatedUnion("ok", [z.object({ ok: z.literal(true) }), RealtimeFailureAckSchema]);
export type RealtimeAck = z.infer<typeof RealtimeAckSchema>;

/**
 * Codes in the `connect_error` the API returns when it refuses a handshake
 * (`error.data.code`). The web app treats `unauthenticated` and
 * `session_expired` like a 401 and sends the user to sign in.
 */
export const REALTIME_CONNECT_ERROR_CODES = [
  "origin_not_allowed",
  "unauthenticated",
  "session_expired",
  "no_workspace",
  "forbidden",
  "unavailable",
] as const;
export type RealtimeConnectErrorCode = (typeof REALTIME_CONNECT_ERROR_CODES)[number];

export const SessionEndedSchema = z.object({ code: z.enum(["session_expired", "no_workspace", "forbidden"]) });
export type SessionEnded = z.infer<typeof SessionEndedSchema>;

/** Domain events the outbox relay publishes; one per committed change. */
export const LIVE_EVENT_TYPES = ["ticket.created", "ticket.updated", "message.created", "sla.breached"] as const;
export const LiveEventTypeSchema = z.enum(LIVE_EVENT_TYPES);
export type LiveEventType = z.infer<typeof LiveEventTypeSchema>;

/**
 * A change notice, not the change itself: it names the ticket and carries no
 * message text or customer data. Clients refetch the ticket (or their queue)
 * by ID through the HTTP API, which applies the usual permission checks.
 *
 * Delivery is at least once to sockets that are connected when the relay
 * publishes: after a crash an event can arrive twice with the same `eventId`,
 * and a socket that was offline gets nothing, so clients refetch after every
 * reconnect.
 */
export const TicketLiveEventSchema = z.object({
  /** The outbox entry's id; the same on every delivery of this event. */
  eventId: ObjectIdSchema,
  type: LiveEventTypeSchema,
  ticketId: ObjectIdSchema,
  /** The ticket version the change produced, when the event records it. */
  ticketVersion: z.number().int().positive().nullable(),
  occurredAt: z.iso.datetime(),
});
export type TicketLiveEvent = z.infer<typeof TicketLiveEventSchema>;
