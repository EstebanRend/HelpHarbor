"use client";

import {
  PresenceChangedSchema,
  REALTIME_CLIENT_EVENTS,
  REALTIME_PATH,
  REALTIME_SERVER_EVENTS,
  SessionEndedSchema,
  TicketJoinAckSchema,
  TicketLiveEventSchema,
  type PresenceActivity,
  type PresenceViewer,
} from "@helpharbor/contracts";
import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { io, type Socket } from "socket.io-client";
import { createRefreshScheduler, EventDeduper, presenceBanner } from "@/lib/live-events";

/** `ended`: the session now points at another workspace (or lost access); this page is out of date. */
type Connection = "connecting" | "live" | "offline" | "ended";

interface LiveContextValue {
  connection: Connection;
  viewers: readonly PresenceViewer[];
  selfUserId: string;
  /** The reply composer reports whether it holds a draft. */
  setActivity: (activity: PresenceActivity) => void;
}

const LiveContext = createContext<LiveContextValue | null>(null);

/** For the composer; outside a live console it does nothing. */
export function useLiveActivity(): (activity: PresenceActivity) => void {
  return useContext(LiveContext)?.setActivity ?? noop;
}
const noop = () => undefined;

function signInAgain() {
  window.location.assign(`/login?expired=1&returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`);
}

interface Props {
  /** The API binds a socket to one workspace; a switch opens a new one. */
  workspaceId: string;
  selfUserId: string;
  /** The open ticket, whose room the console joins for presence. */
  ticketId: string | null;
  children: ReactNode;
}

/**
 * Keeps the agent console live over one Socket.IO connection:
 * - change notices for the workspace refresh the server-rendered queue and
 *   open ticket (repeated event ids are dropped; bursts cause one refresh);
 * - after a reconnect the page refreshes, because notices sent while the
 *   socket was away are not replayed;
 * - on the open ticket it reports viewing/replying and shows who else is there.
 */
export function LiveConsole({ workspaceId, selfUserId, ticketId, children }: Props) {
  const router = useRouter();
  const socketRef = useRef<Socket | null>(null);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [viewers, setViewers] = useState<readonly PresenceViewer[]>([]);
  const activity = useRef<PresenceActivity>("viewing");
  const openTicket = useRef(ticketId);
  useEffect(() => {
    openTicket.current = ticketId;
  }, [ticketId]);

  useEffect(() => {
    // Same origin, through the `/api/*` rewrite; Next.js would 308 a trailing slash.
    const live = io({ path: REALTIME_PATH, addTrailingSlash: false, withCredentials: true });
    const dedupe = new EventDeduper();
    const refresher = createRefreshScheduler({ refresh: () => router.refresh(), isHidden: () => document.hidden });
    let connectedBefore = false;

    live.on("connect", () => {
      if (connectedBefore) refresher.request();
      connectedBefore = true;
      setConnection("live");
    });
    live.on("disconnect", () => setConnection((current) => (current === "ended" ? current : "offline")));
    live.on("connect_error", (error: Error & { data?: { code?: string } }) => {
      const code = error.data?.code ?? error.message;
      if (code === "unauthenticated" || code === "session_expired") {
        live.disconnect();
        signInAgain();
        return;
      }
      setConnection("offline");
    });
    live.on(REALTIME_SERVER_EVENTS.sessionEnded, (body: unknown) => {
      const ended = SessionEndedSchema.safeParse(body);
      if (!ended.success || ended.data.code === "session_expired") {
        signInAgain();
        return;
      }
      // The session moved to another workspace (in this tab, which is navigating already, or in
      // another one) or lost access. No navigation here: it would race the workspace switcher's.
      setConnection("ended");
    });
    live.on(REALTIME_SERVER_EVENTS.ticketEvent, (body: unknown) => {
      const event = TicketLiveEventSchema.safeParse(body);
      if (!event.success || dedupe.seen(event.data.eventId)) return;
      refresher.request();
    });
    live.on(REALTIME_SERVER_EVENTS.presenceChanged, (body: unknown) => {
      const presence = PresenceChangedSchema.safeParse(body);
      if (presence.success && presence.data.ticketId === openTicket.current) setViewers(presence.data.viewers);
    });

    const onVisible = () => {
      if (!document.hidden) refresher.visible();
    };
    document.addEventListener("visibilitychange", onVisible);
    socketRef.current = live;
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      refresher.cancel();
      live.disconnect();
      if (socketRef.current === live) socketRef.current = null;
    };
  }, [router, workspaceId]);

  // Joins the open ticket on every (re)connect; the server forgets rooms with the old socket.
  useEffect(() => {
    const socket = socketRef.current;
    if (!socket || connection !== "live" || !ticketId) return;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    let active = true;
    socket
      .timeout(5000)
      .emitWithAck(REALTIME_CLIENT_EVENTS.joinTicket, { ticketId })
      .then((body: unknown) => {
        const ack = TicketJoinAckSchema.safeParse(body);
        if (!active || !ack.success || !ack.data.ok) return;
        setViewers(ack.data.presence.viewers);
        const beat = () => socket.volatile.emit(REALTIME_CLIENT_EVENTS.heartbeat, { ticketId, activity: activity.current });
        if (activity.current !== "viewing") beat();
        heartbeat = setInterval(beat, ack.data.heartbeatSeconds * 1000);
      })
      .catch(() => undefined);
    return () => {
      active = false;
      if (heartbeat) clearInterval(heartbeat);
      setViewers([]);
      if (socket.connected) socket.emit(REALTIME_CLIENT_EVENTS.leaveTicket, { ticketId });
    };
  }, [connection, ticketId]);

  const setActivity = useCallback((next: PresenceActivity) => {
    if (activity.current === next) return;
    activity.current = next;
    const socket = socketRef.current;
    const current = openTicket.current;
    if (socket?.connected && current) socket.volatile.emit(REALTIME_CLIENT_EVENTS.heartbeat, { ticketId: current, activity: next });
  }, []);

  const value = useMemo(() => ({ connection, viewers, selfUserId, setActivity }), [connection, viewers, selfUserId, setActivity]);
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}

/** Header indicator: whether queue and ticket update by themselves right now. */
export function LiveStatus() {
  const live = useContext(LiveContext);
  if (!live) return null;
  if (live.connection === "ended") {
    return (
      <span className="live-status live-status--offline" role="status">
        Workspace changed. <a href="/console">Reload the queue</a>
      </span>
    );
  }
  const label =
    live.connection === "live" ? "Live updates on" : live.connection === "connecting" ? "Connecting…" : "Live updates paused, reconnecting…";
  return (
    <span className={`live-status live-status--${live.connection}`} role="status">
      {label}
    </span>
  );
}

/** Who else is on the open ticket; the "replying" line is the collision warning. */
export function PresenceBanner() {
  const live = useContext(LiveContext);
  if (!live) return null;
  const banner = presenceBanner(live.viewers, live.selfUserId);
  if (!banner.replying && !banner.viewing) return null;
  return (
    <div className="presence" aria-live="polite">
      {banner.replying ? <p className="presence__replying">{banner.replying}</p> : null}
      {banner.viewing ? <p className="presence__viewing muted small">{banner.viewing}</p> : null}
    </div>
  );
}
