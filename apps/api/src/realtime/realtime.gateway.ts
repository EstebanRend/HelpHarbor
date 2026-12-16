import type { IncomingMessage } from "node:http";
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from "@nestjs/common";
import { HttpAdapterHost } from "@nestjs/core";
import {
  PresenceHeartbeatSchema,
  REALTIME_CLIENT_EVENTS,
  REALTIME_EVENT_WINDOW_MS,
  REALTIME_EVENTS_PER_WINDOW,
  REALTIME_MAX_TICKET_ROOMS,
  REALTIME_PATH,
  REALTIME_SERVER_EVENTS,
  type PresenceChanged,
  type RealtimeAck,
  type RealtimeErrorCode,
  type SessionEnded,
  type TicketJoinAck,
  type TicketLiveEvent,
  TicketRoomRequestSchema,
} from "@helpharbor/contracts";
import { createAdapter } from "@socket.io/redis-adapter";
import { Redis } from "ioredis";
import { ObjectId } from "mongodb";
import { Server, type Socket } from "socket.io";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { redisConnectionOptions } from "../sla/sla-breach.job";
import { TicketsRepository } from "../tickets/tickets.repository";
import { MemoryPresenceStore, type PresenceStore } from "./presence";
import { RedisPresenceStore } from "./redis-presence.store";
import { type SocketAuthFailure, SocketAuthenticator, type SocketIdentity } from "./socket-auth";

/** Membership and session are checked again at most this often while a socket only sends heartbeats. */
export const REVALIDATE_INTERVAL_MS = 60_000;

/** Largest message a client may send; commands are a ticket id and an activity. */
const MAX_CLIENT_MESSAGE_BYTES = 4096;

interface SocketState {
  identity: SocketIdentity;
  validatedAt: number;
  /** Ticket ids this socket joined, in its tenant. */
  tickets: Set<string>;
}

/** Client commands: a payload and an acknowledgement callback (checked at runtime, never trusted). */
type ClientEvents = Record<string, (payload: unknown, ack?: unknown) => void>;

interface ServerEvents {
  "presence.changed": (presence: PresenceChanged) => void;
  "session.ended": (body: SessionEnded) => void;
  "ticket.event": (event: TicketLiveEvent) => void;
}

type HhServer = Server<ClientEvents, ServerEvents, Record<string, never>, SocketState>;
type HhSocket = Socket<ClientEvents, ServerEvents, Record<string, never>, SocketState>;

export function tenantRoom(tenantId: string): string {
  return `tenant:${tenantId}`;
}

export function ticketRoom(tenantId: string, ticketId: string): string {
  return `ticket:${tenantId}:${ticketId}`;
}

class RealtimeFailure extends Error {
  constructor(
    readonly code: RealtimeErrorCode,
    message: string,
  ) {
    super(message);
  }
}

const fail = (code: RealtimeErrorCode, message: string) => ({ ok: false as const, error: { code, message } });

/**
 * Socket.IO on the API's own HTTP server at `REALTIME_PATH`.
 *
 * - Handshake: browser `Origin` must be the web origin; the session cookie,
 *   membership and `tickets:read` are checked like an HTTP request. The tenant
 *   comes from the session, never from the client.
 * - Rooms: each socket joins its tenant room; `ticket.join` adds a ticket room
 *   after the ticket is found in that tenant (other tenants' tickets look
 *   missing). Every join re-checks the session.
 * - Presence: one entry per socket and ticket with a TTL renewed by
 *   `presence.heartbeat`; changes go to the ticket room as `presence.changed`.
 *   With `REALTIME_REDIS` the entries live in Redis and the Redis adapter
 *   carries room broadcasts between API instances.
 */
@Injectable()
export class RealtimeGateway implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly logger = new Logger("Realtime");
  private io: HhServer | null = null;
  private store: PresenceStore = new MemoryPresenceStore();
  private readonly redisClients: Redis[] = [];
  /** Presence cleanups of closed sockets, awaited at shutdown before Redis is closed. */
  private readonly pending = new Set<Promise<void>>();
  private readonly eventWindows = new WeakMap<HhSocket, { startedAt: number; count: number }>();
  /** Run before sockets close at shutdown, so publishers stop first (the outbox relay). */
  private readonly beforeClose: Array<() => Promise<void>> = [];

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly adapterHost: HttpAdapterHost,
    private readonly auth: SocketAuthenticator,
    private readonly tickets: TicketsRepository,
  ) {}

  private get ttlMs(): number {
    return this.config.REALTIME_PRESENCE_TTL_SECONDS * 1000;
  }

  /** The Socket.IO server, for tests and for later event publishers. */
  get server(): HhServer {
    if (!this.io) throw new Error("Realtime gateway is not started");
    return this.io;
  }

  onApplicationBootstrap(): void {
    const httpServer = this.adapterHost.httpAdapter.getHttpServer();
    const io: HhServer = new Server(httpServer, {
      path: REALTIME_PATH,
      // Accepts `/api/v1/realtime?…` as well as `/api/v1/realtime/?…`: Next.js redirects
      // the trailing-slash form, so the web app's client connects without it.
      addTrailingSlash: false,
      serveClient: false,
      maxHttpBufferSize: MAX_CLIENT_MESSAGE_BYTES,
      cors: { origin: this.config.WEB_ORIGIN, credentials: true },
      // Cross-site WebSocket hijacking: browsers always send Origin on sockets, so a foreign one is refused.
      allowRequest: (req: IncomingMessage, callback) => {
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== this.config.WEB_ORIGIN) callback("origin_not_allowed", false);
        else callback(null, true);
      },
    });

    if (this.config.REALTIME_REDIS) this.useRedis(io);

    io.use((socket, next) => {
      this.auth
        .authenticate(socket.handshake.headers.cookie)
        .then((result) => {
          if (!result.ok) return next(connectError(result.code));
          socket.data = { identity: result.identity, validatedAt: Date.now(), tickets: new Set() };
          next();
        })
        .catch((error: Error) => {
          this.logger.error(`handshake check failed: ${error.name}`);
          next(connectError("unavailable"));
        });
    });
    io.on("connection", (socket: HhSocket) => this.onConnection(socket));
    this.io = io;
    this.logger.log(`Socket.IO at ${REALTIME_PATH} (presence ${this.config.REALTIME_REDIS ? "in Redis" : "in memory"})`);
  }

  /** Registers work to finish before the gateway closes its sockets at shutdown. */
  onBeforeClose(hook: () => Promise<void>): void {
    this.beforeClose.push(hook);
  }

  /**
   * Sends a committed domain event to every socket of the event's workspace,
   * on every API instance when the Redis adapter is on. Fire and forget:
   * sockets that are not connected right now never see it.
   */
  publish(tenantId: string, event: TicketLiveEvent): void {
    this.server.to(tenantRoom(tenantId)).emit(REALTIME_SERVER_EVENTS.ticketEvent, event);
  }

  async beforeApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.beforeClose.map((hook) => hook()));
    if (!this.io) return;
    // `local`: with the Redis adapter, a plain disconnectSockets would close every instance's sockets.
    this.io.local.disconnectSockets(true);
    await Promise.allSettled([...this.pending]);
    await this.io.of("/").adapter.close();
    // Not `io.close()`: that also closes the HTTP server, which Nest closes itself.
    this.io.engine.close();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.store.close();
    await Promise.all(this.redisClients.map((client) => client.quit().catch(() => client.disconnect())));
  }

  private useRedis(io: HhServer): void {
    // Commands fail after two retries instead of queueing forever while Redis is down.
    const options = { ...redisConnectionOptions(this.config.REDIS_URL), maxRetriesPerRequest: 2 };
    const presence = new Redis(options);
    const pub = new Redis(options);
    const sub = pub.duplicate();
    for (const [name, client] of [["presence", presence], ["adapter pub", pub], ["adapter sub", sub]] as const) {
      client.on("error", (error: Error) => this.logger.warn(`redis ${name}: ${error.message}`));
      this.redisClients.push(client);
    }
    io.adapter(createAdapter(pub, sub, { key: "helpharbor:socket.io" }));
    this.store = new RedisPresenceStore(presence, this.ttlMs);
  }

  private onConnection(socket: HhSocket): void {
    const { identity } = socket.data;
    void socket.join(tenantRoom(identity.tenantId.toHexString()));

    this.handle(socket, REALTIME_CLIENT_EVENTS.joinTicket, (payload) => this.joinTicket(socket, payload));
    this.handle(socket, REALTIME_CLIENT_EVENTS.leaveTicket, (payload) => this.leaveTicket(socket, payload));
    this.handle(socket, REALTIME_CLIENT_EVENTS.heartbeat, (payload) => this.heartbeat(socket, payload));

    socket.on("disconnect", () => {
      const tenantId = identity.tenantId.toHexString();
      for (const ticketId of socket.data.tickets) {
        const cleanup = this.removePresence(tenantId, ticketId, socket.id)
          .catch((error: Error) => this.logger.warn(`presence cleanup failed: ${error.name}`))
          .finally(() => this.pending.delete(cleanup));
        this.pending.add(cleanup);
      }
      socket.data.tickets.clear();
    });
  }

  /**
   * Fixed window of client events per socket. A misbehaving tab cannot turn
   * joins or heartbeats into a stream of database and Redis calls; refused
   * events are answered with `rate_limited` and run nothing.
   */
  private allowEvent(socket: HhSocket): boolean {
    const now = Date.now();
    let window = this.eventWindows.get(socket);
    if (!window || now - window.startedAt >= REALTIME_EVENT_WINDOW_MS) {
      window = { startedAt: now, count: 0 };
      this.eventWindows.set(socket, window);
    }
    window.count += 1;
    return window.count <= REALTIME_EVENTS_PER_WINDOW;
  }

  /** Runs a command and answers its acknowledgement; failures never leak details. */
  private handle(socket: HhSocket, event: string, run: (payload: unknown) => Promise<TicketJoinAck | RealtimeAck>): void {
    socket.on(event, (payload: unknown, ack?: unknown) => {
      const reply = typeof ack === "function" ? (ack as (body: unknown) => void) : () => undefined;
      if (!this.allowEvent(socket)) {
        reply(fail("rate_limited", "Too many realtime events; slow down"));
        return;
      }
      run(payload)
        .then(reply)
        .catch((error: unknown) => {
          if (error instanceof RealtimeFailure) return reply(fail(error.code, error.message));
          this.logger.error(`${event} failed: ${(error as Error).name}`);
          reply(fail("unavailable", "Realtime is temporarily unavailable"));
        });
    });
  }

  private async joinTicket(socket: HhSocket, payload: unknown): Promise<TicketJoinAck> {
    const parsed = TicketRoomRequestSchema.safeParse(payload);
    if (!parsed.success) return fail("invalid_payload", "Send { ticketId }");
    const identity = await this.ensureValid(socket, true);
    const tenantId = identity.tenantId.toHexString();
    const { ticketId } = parsed.data;

    if (!socket.data.tickets.has(ticketId)) {
      if (socket.data.tickets.size >= REALTIME_MAX_TICKET_ROOMS) {
        return fail("too_many_rooms", `Leave a ticket first; at most ${REALTIME_MAX_TICKET_ROOMS} at once`);
      }
      // Missing, malformed and other tenants' tickets all answer the same.
      const ticket = await this.tickets.findTicket(identity.tenantId, new ObjectId(ticketId));
      if (!ticket) return fail("not_found", "Ticket not found");
      socket.data.tickets.add(ticketId);
      await socket.join(ticketRoom(tenantId, ticketId));
    }

    const now = Date.now();
    const changed = await this.store.upsert(tenantId, ticketId, socket.id, this.entryFor(identity, "viewing", now), now);
    const presence = await this.presenceOf(tenantId, ticketId, now);
    if (changed) socket.to(ticketRoom(tenantId, ticketId)).emit(REALTIME_SERVER_EVENTS.presenceChanged, presence);
    return { ok: true, presence, heartbeatSeconds: Math.floor(this.config.REALTIME_PRESENCE_TTL_SECONDS / 3) };
  }

  private async leaveTicket(socket: HhSocket, payload: unknown): Promise<RealtimeAck> {
    const parsed = TicketRoomRequestSchema.safeParse(payload);
    if (!parsed.success) return fail("invalid_payload", "Send { ticketId }");
    const { ticketId } = parsed.data;
    if (!socket.data.tickets.delete(ticketId)) return { ok: true };
    const tenantId = socket.data.identity.tenantId.toHexString();
    await socket.leave(ticketRoom(tenantId, ticketId));
    await this.removePresence(tenantId, ticketId, socket.id);
    return { ok: true };
  }

  private async heartbeat(socket: HhSocket, payload: unknown): Promise<RealtimeAck> {
    const parsed = PresenceHeartbeatSchema.safeParse(payload);
    if (!parsed.success) return fail("invalid_payload", "Send { ticketId, activity }");
    const { ticketId, activity } = parsed.data;
    if (!socket.data.tickets.has(ticketId)) return fail("not_joined", "Join the ticket first");
    const identity = await this.ensureValid(socket, false);
    const tenantId = identity.tenantId.toHexString();

    const now = Date.now();
    const changed = await this.store.upsert(tenantId, ticketId, socket.id, this.entryFor(identity, activity, now), now);
    if (changed) await this.broadcast(tenantId, ticketId, now);
    return { ok: true };
  }

  /**
   * Re-checks the session (always when `force`, otherwise once a minute).
   * A socket whose session or membership ended is told why and disconnected.
   */
  private async ensureValid(socket: HhSocket, force: boolean): Promise<SocketIdentity> {
    const now = Date.now();
    if (!force && now - socket.data.validatedAt < REVALIDATE_INTERVAL_MS) return socket.data.identity;
    const result = await this.auth.revalidate(socket.data.identity);
    if (!result.ok) {
      const code = endedCode(result.code);
      socket.emit(REALTIME_SERVER_EVENTS.sessionEnded, { code });
      // Let the acknowledgement go out before the socket closes.
      setImmediate(() => socket.disconnect(true));
      throw new RealtimeFailure("session_expired", "Your session ended; sign in again");
    }
    socket.data.identity = result.identity;
    socket.data.validatedAt = now;
    return result.identity;
  }

  private entryFor(identity: SocketIdentity, activity: "viewing" | "replying", now: number) {
    return { userId: identity.userId.toHexString(), displayName: identity.displayName, activity, expiresAt: now + this.ttlMs };
  }

  private async removePresence(tenantId: string, ticketId: string, socketId: string): Promise<void> {
    if (await this.store.remove(tenantId, ticketId, socketId)) await this.broadcast(tenantId, ticketId, Date.now());
  }

  private async presenceOf(tenantId: string, ticketId: string, now: number): Promise<PresenceChanged> {
    return { ticketId, viewers: await this.store.viewers(tenantId, ticketId, now) };
  }

  private async broadcast(tenantId: string, ticketId: string, now: number): Promise<void> {
    const presence = await this.presenceOf(tenantId, ticketId, now);
    this.server.to(ticketRoom(tenantId, ticketId)).emit(REALTIME_SERVER_EVENTS.presenceChanged, presence);
  }
}

function connectError(code: SocketAuthFailure | "unavailable"): Error {
  const error = new Error(code) as Error & { data: { code: string } };
  error.data = { code };
  return error;
}

function endedCode(code: SocketAuthFailure): SessionEnded["code"] {
  return code === "unauthenticated" ? "session_expired" : code;
}
