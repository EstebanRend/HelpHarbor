import type { AddressInfo } from "node:net";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  CSRF_HEADER_NAME,
  INBOUND_SIGNATURE_HEADER,
  InboundEmailResultSchema,
  PresenceChangedSchema,
  REALTIME_CLIENT_EVENTS,
  REALTIME_MAX_TICKET_ROOMS,
  REALTIME_PATH,
  REALTIME_SERVER_EVENTS,
  RealtimeAckSchema,
  SESSION_COOKIE_NAME,
  SessionEndedSchema,
  SessionResponseSchema,
  TicketJoinAckSchema,
  type PresenceChanged,
  type RealtimeAck,
  type SessionEnded,
  type TicketJoinAck,
} from "@helpharbor/contracts";
import { type Db, MongoClient, ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { type Socket, io } from "socket.io-client";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { PasswordService } from "../src/auth/password.service";
import { APP_CONFIG, loadConfig } from "../src/config/env";
import { configureApp } from "../src/configure-app";
import { Collections } from "../src/database/documents";
import { ensureCollections } from "../src/database/schema";
import { signInboundRequest } from "../src/inbound/signature";
import { RealtimeGateway, tenantRoom } from "../src/realtime/realtime.gateway";
import { DEMO_TENANTS, DEMO_USERS, seedDemoIdentities } from "../src/seed/demo-identities";

const PASSWORD = "sockets need sessions too";
const SECRET = "test-inbound-secret-0123456789abcdef";
const WEB_ORIGIN = "http://localhost:3000";
const ACME_ID = DEMO_TENANTS[0]._id;

const demo = (prefix: string) => {
  const user = DEMO_USERS.find((u) => u.email.startsWith(`${prefix}.`));
  if (!user) throw new Error(`no demo user ${prefix}`);
  return user;
};

interface Staff {
  cookie: string;
  csrf: string;
}

let seq = 0;

async function startApp(uri: string, extra: Record<string, string> = {}): Promise<{ app: INestApplication; url: string }> {
  const config = loadConfig({
    NODE_ENV: "test",
    MONGODB_URI: uri,
    REDIS_URL: "redis://localhost:6379",
    WEB_ORIGIN,
    INBOUND_WEBHOOK_SECRET: SECRET,
    ...extra,
  });
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).compile();
  const app = configureApp(moduleRef.createNestApplication({ rawBody: true }), config);
  await app.listen(0, "127.0.0.1");
  const { port } = app.getHttpServer().address() as AddressInfo;
  return { app, url: `http://127.0.0.1:${port}` };
}

async function signIn(app: INestApplication, prefix: string, tenantSlug = "acme-cloud"): Promise<Staff> {
  const res = await request(app.getHttpServer())
    .post("/api/v1/auth/login")
    .set("Origin", WEB_ORIGIN)
    .send({ email: demo(prefix).email, password: PASSWORD, tenantSlug })
    .expect(200);
  const setCookie = ([] as string[]).concat(res.headers["set-cookie"] ?? []);
  const cookie = setCookie.map((c) => c.split(";")[0]).find((c) => c?.startsWith(`${SESSION_COOKIE_NAME}=`));
  if (!cookie) throw new Error("no session cookie");
  return { cookie, csrf: SessionResponseSchema.parse(res.body).csrfToken };
}

async function mail(app: INestApplication, to = "acme-cloud@inbound.helpharbor.example"): Promise<string> {
  seq += 1;
  const raw = JSON.stringify({
    messageId: `<rt${seq}.${Date.now()}@mail.northwind.example>`,
    from: { email: "noor.haddad@northwind.example", name: "Noor Haddad" },
    to,
    subject: `Dashboard is slow (${seq})`,
    text: "The dashboard takes a minute to load.",
    sentAt: new Date(Date.now() - 1000).toISOString(),
  });
  const res = await request(app.getHttpServer())
    .post("/api/v1/inbound/email")
    .set("Content-Type", "application/json")
    .set(INBOUND_SIGNATURE_HEADER, signInboundRequest(SECRET, raw))
    .send(raw);
  expect([200, 201]).toContain(res.status);
  return InboundEmailResultSchema.parse(res.body).ticketId;
}

const sockets: Socket[] = [];

function socketFor(url: string, headers: Record<string, string>): Socket {
  const socket = io(url, {
    path: REALTIME_PATH,
    transports: ["websocket"],
    extraHeaders: { origin: WEB_ORIGIN, ...headers },
    reconnection: false,
    forceNew: true,
    autoConnect: false,
  });
  sockets.push(socket);
  return socket;
}

/** Connects and resolves once the API accepted the handshake. */
function connect(url: string, staff: Staff | null, headers: Record<string, string> = {}): Promise<Socket> {
  const socket = socketFor(url, { ...(staff ? { cookie: staff.cookie } : {}), ...headers });
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve(socket));
    socket.once("connect_error", reject);
    socket.connect();
  });
}

/** Resolves with the `connect_error` the API answered with. */
function refused(url: string, headers: Record<string, string>): Promise<Error & { data?: { code?: string } }> {
  const socket = socketFor(url, headers);
  return new Promise((resolve, reject) => {
    socket.once("connect", () => reject(new Error("connected")));
    socket.once("connect_error", resolve);
    socket.connect();
  });
}

async function join(socket: Socket, payload: unknown): Promise<TicketJoinAck> {
  return TicketJoinAckSchema.parse(await socket.timeout(5000).emitWithAck(REALTIME_CLIENT_EVENTS.joinTicket, payload));
}

async function command(socket: Socket, event: string, payload: unknown): Promise<RealtimeAck> {
  return RealtimeAckSchema.parse(await socket.timeout(5000).emitWithAck(event, payload));
}

/** Waits for the next `presence.changed` for a ticket that matches `until`. */
function nextPresence(socket: Socket, ticketId: string, until: (p: PresenceChanged) => boolean): Promise<PresenceChanged> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(REALTIME_SERVER_EVENTS.presenceChanged, listener);
      reject(new Error("no matching presence.changed"));
    }, 5000);
    const listener = (body: unknown) => {
      const presence = PresenceChangedSchema.parse(body);
      if (presence.ticketId !== ticketId || !until(presence)) return;
      clearTimeout(timer);
      socket.off(REALTIME_SERVER_EVENTS.presenceChanged, listener);
      resolve(presence);
    };
    socket.on(REALTIME_SERVER_EVENTS.presenceChanged, listener);
  });
}

const summary = (p: PresenceChanged) => p.viewers.map((v) => `${v.displayName}:${v.activity}`);

function ended(socket: Socket): Promise<{ body: SessionEnded; reason: string }> {
  return new Promise((resolve) => {
    let body: SessionEnded | null = null;
    socket.once(REALTIME_SERVER_EVENTS.sessionEnded, (raw: unknown) => {
      body = SessionEndedSchema.parse(raw);
    });
    socket.once("disconnect", (reason) => resolve({ body: body ?? { code: "session_expired" }, reason }));
  });
}

afterEach(() => {
  for (const socket of sockets.splice(0)) socket.disconnect();
});

describe("Realtime gateway (MongoDB replica set, presence in memory)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let app: INestApplication;
  let url: string;
  let ticketId: string;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    const uri = replSet.getUri("helpharbor_realtime_test");
    client = await new MongoClient(uri).connect();
    db = client.db();
    await ensureCollections(db);
    await seedDemoIdentities(db, PASSWORD, new PasswordService());
    ({ app, url } = await startApp(uri));
    ticketId = await mail(app);
  });

  afterAll(async () => {
    for (const socket of sockets.splice(0)) socket.disconnect();
    await app?.close();
    await client?.close();
    await replSet?.stop();
  });

  describe("handshake", () => {
    it("refuses a socket without a session cookie", async () => {
      const error = await refused(url, {});
      expect(error.message).toBe("unauthenticated");
      expect(error.data?.code).toBe("unauthenticated");
    });

    it("refuses an unknown or signed-out session", async () => {
      expect((await refused(url, { cookie: `${SESSION_COOKIE_NAME}=forged-token` })).data?.code).toBe("session_expired");
      const pedro = await signIn(app, "pedro");
      await request(app.getHttpServer())
        .post("/api/v1/auth/logout")
        .set("Origin", WEB_ORIGIN)
        .set("Cookie", pedro.cookie)
        .set(CSRF_HEADER_NAME, pedro.csrf)
        .expect(204);
      expect((await refused(url, { cookie: pedro.cookie })).data?.code).toBe("session_expired");
    });

    it("refuses a browser on another origin even with a valid cookie", async () => {
      const marta = await signIn(app, "marta");
      const error = await refused(url, { cookie: marta.cookie, origin: "https://evil.example" });
      expect(error.message).not.toBe("connected");
      expect(app.get(RealtimeGateway).server.engine.clientsCount).toBe(0);
    });

    it("places an accepted socket in its workspace room only", async () => {
      const marta = await signIn(app, "marta");
      await connect(url, marta);
      const server = app.get(RealtimeGateway).server;
      expect(await server.in(tenantRoom(ACME_ID)).fetchSockets()).toHaveLength(1);
      expect(await server.in(tenantRoom(DEMO_TENANTS[1]._id)).fetchSockets()).toHaveLength(0);
    });
  });

  describe("ticket rooms", () => {
    it("joins a ticket of the workspace and returns presence with the heartbeat interval", async () => {
      const marta = await signIn(app, "marta");
      const socket = await connect(url, marta);
      const ack = await join(socket, { ticketId });
      expect(ack).toMatchObject({ ok: true, heartbeatSeconds: 10 });
      if (!ack.ok) throw new Error("join failed");
      expect(ack.presence.ticketId).toBe(ticketId);
      expect(summary(ack.presence)).toEqual(["Marta Ruiz:viewing"]);
    });

    it("answers not_found for another workspace's ticket and for unknown ids alike", async () => {
      const globexTicket = await mail(app, "globex-hosting@inbound.helpharbor.example");
      const ana = await signIn(app, "ana"); // member of both, signed in to Acme
      const socket = await connect(url, ana);
      const foreign = await join(socket, { ticketId: globexTicket });
      const unknown = await join(socket, { ticketId: new ObjectId().toHexString() });
      expect(foreign).toEqual({ ok: false, error: { code: "not_found", message: "Ticket not found" } });
      expect(unknown).toEqual(foreign);
      const rooms = await app.get(RealtimeGateway).server.in(`ticket:${DEMO_TENANTS[1]._id}:${globexTicket}`).fetchSockets();
      expect(rooms).toHaveLength(0);
    });

    it("refuses malformed payloads and a client-chosen tenant", async () => {
      const socket = await connect(url, await signIn(app, "pedro"));
      for (const payload of [undefined, "x", { ticketId: "nope" }, { ticketId, tenantId: DEMO_TENANTS[1]._id }]) {
        const ack = await join(socket, payload);
        expect(ack.ok ? null : ack.error.code).toBe("invalid_payload");
      }
      const heartbeat = await command(socket, REALTIME_CLIENT_EVENTS.heartbeat, { ticketId, activity: "typing" });
      expect(heartbeat.ok ? null : heartbeat.error.code).toBe("invalid_payload");
    });

    it("refuses heartbeats for tickets the socket has not joined", async () => {
      const socket = await connect(url, await signIn(app, "pedro"));
      const ack = await command(socket, REALTIME_CLIENT_EVENTS.heartbeat, { ticketId, activity: "viewing" });
      expect(ack).toMatchObject({ ok: false, error: { code: "not_joined" } });
    });

    it(`limits a socket to ${REALTIME_MAX_TICKET_ROOMS} tickets at once`, async () => {
      const ids: string[] = [];
      for (let i = 0; i <= REALTIME_MAX_TICKET_ROOMS; i += 1) ids.push(await mail(app));
      const socket = await connect(url, await signIn(app, "luis"));
      for (const id of ids.slice(0, REALTIME_MAX_TICKET_ROOMS)) expect((await join(socket, { ticketId: id })).ok).toBe(true);
      const over = await join(socket, { ticketId: ids[REALTIME_MAX_TICKET_ROOMS] });
      expect(over.ok ? null : over.error.code).toBe("too_many_rooms");
      // Joining again one already watched is fine, and leaving frees a slot.
      expect((await join(socket, { ticketId: ids[0] })).ok).toBe(true);
      expect(await command(socket, REALTIME_CLIENT_EVENTS.leaveTicket, { ticketId: ids[0] })).toEqual({ ok: true });
      expect((await join(socket, { ticketId: ids[REALTIME_MAX_TICKET_ROOMS] })).ok).toBe(true);
    });
  });

  describe("presence", () => {
    it("tells everyone on the ticket who joins, who is replying and who leaves", async () => {
      const id = await mail(app);
      const ana = await connect(url, await signIn(app, "ana"));
      await join(ana, { ticketId: id });

      const marta = await connect(url, await signIn(app, "marta"));
      const joined = nextPresence(ana, id, (p) => p.viewers.length === 2);
      await join(marta, { ticketId: id });
      expect(summary(await joined)).toEqual(["Ana Gómez:viewing", "Marta Ruiz:viewing"]);

      const replying = nextPresence(ana, id, (p) => p.viewers.some((v) => v.activity === "replying"));
      expect(await command(marta, REALTIME_CLIENT_EVENTS.heartbeat, { ticketId: id, activity: "replying" })).toEqual({ ok: true });
      expect(summary(await replying)).toEqual(["Ana Gómez:viewing", "Marta Ruiz:replying"]);

      const left = nextPresence(ana, id, (p) => p.viewers.length === 1);
      marta.disconnect();
      expect(summary(await left)).toEqual(["Ana Gómez:viewing"]);
    });

    it("stays quiet on heartbeats that change nothing and shows two tabs as one person", async () => {
      const id = await mail(app);
      const pedroStaff = await signIn(app, "pedro");
      const watcher = await connect(url, await signIn(app, "luis"));
      await join(watcher, { ticketId: id });

      const events: PresenceChanged[] = [];
      watcher.on(REALTIME_SERVER_EVENTS.presenceChanged, (body: unknown) => events.push(PresenceChangedSchema.parse(body)));

      const tab1 = await connect(url, pedroStaff);
      const tab2 = await connect(url, pedroStaff);
      await join(tab1, { ticketId: id });
      await join(tab2, { ticketId: id });
      await command(tab1, REALTIME_CLIENT_EVENTS.heartbeat, { ticketId: id, activity: "viewing" });
      await command(tab2, REALTIME_CLIENT_EVENTS.heartbeat, { ticketId: id, activity: "viewing" });
      const replying = nextPresence(watcher, id, (p) => p.viewers.some((v) => v.activity === "replying"));
      await command(tab2, REALTIME_CLIENT_EVENTS.heartbeat, { ticketId: id, activity: "replying" });
      expect(summary(await replying)).toEqual(["Luis Ortega:viewing", "Pedro Lara:replying"]);

      // One event per tab joining and one for replying; the renewals sent nothing.
      expect(events.map(summary)).toEqual([
        ["Luis Ortega:viewing", "Pedro Lara:viewing"],
        ["Luis Ortega:viewing", "Pedro Lara:viewing"],
        ["Luis Ortega:viewing", "Pedro Lara:replying"],
      ]);

      // Closing the replying tab leaves Pedro viewing in the other one.
      const back = nextPresence(watcher, id, (p) => p.viewers.every((v) => v.activity === "viewing"));
      tab2.disconnect();
      expect(summary(await back)).toEqual(["Luis Ortega:viewing", "Pedro Lara:viewing"]);
    });

    it("does not send presence to sockets of another workspace", async () => {
      const id = await mail(app);
      const grace = await connect(url, await signIn(app, "grace", "globex-hosting"));
      const seen: unknown[] = [];
      grace.on(REALTIME_SERVER_EVENTS.presenceChanged, (body: unknown) => seen.push(body));
      const watcher = await connect(url, await signIn(app, "luis"));
      await join(watcher, { ticketId: id });
      const marta = await connect(url, await signIn(app, "marta"));
      const joined = nextPresence(watcher, id, (p) => p.viewers.length === 2);
      await join(marta, { ticketId: id });
      await joined;
      expect(seen).toEqual([]);
    });
  });

  describe("session changes while connected", () => {
    it("ends the socket after sign-out on the next join", async () => {
      const staff = await signIn(app, "marta");
      const socket = await connect(url, staff);
      const done = ended(socket);
      await request(app.getHttpServer())
        .post("/api/v1/auth/logout")
        .set("Origin", WEB_ORIGIN)
        .set("Cookie", staff.cookie)
        .set(CSRF_HEADER_NAME, staff.csrf)
        .expect(204);
      const ack = await join(socket, { ticketId });
      expect(ack.ok ? null : ack.error.code).toBe("session_expired");
      expect(await done).toEqual({ body: { code: "session_expired" }, reason: "io server disconnect" });
    });

    it("ends the socket when the session switches to another workspace", async () => {
      const staff = await signIn(app, "ana");
      const socket = await connect(url, staff);
      const done = ended(socket);
      await request(app.getHttpServer())
        .post("/api/v1/auth/switch-tenant")
        .set("Origin", WEB_ORIGIN)
        .set("Cookie", staff.cookie)
        .set(CSRF_HEADER_NAME, staff.csrf)
        .send({ tenantSlug: "globex-hosting" })
        .expect(200);
      await join(socket, { ticketId });
      expect((await done).body).toEqual({ code: "no_workspace" });
    });

    it("ends the socket of a user disabled since connecting", async () => {
      const user = demo("pedro");
      const socket = await connect(url, await signIn(app, "pedro"));
      const done = ended(socket);
      const users = db.collection(Collections.users);
      await users.updateOne({ _id: new ObjectId(user._id) }, { $set: { disabledAt: new Date() } });
      try {
        await join(socket, { ticketId });
        expect((await done).body).toEqual({ code: "session_expired" });
      } finally {
        await users.updateOne({ _id: new ObjectId(user._id) }, { $set: { disabledAt: null } });
      }
    });
  });
});

// Needs a Redis server, e.g. HELPHARBOR_TEST_REDIS_URL=redis://localhost:6379/15 (the database is flushed).
const redisUrl = process.env.HELPHARBOR_TEST_REDIS_URL;
(redisUrl ? describe : describe.skip)("Realtime across two API instances (Redis adapter and presence)", () => {
  let replSet: MongoMemoryReplSet;
  let one: { app: INestApplication; url: string };
  let two: { app: INestApplication; url: string };

  beforeAll(async () => {
    const { Redis } = await import("ioredis");
    const redis = new Redis(redisUrl as string);
    await redis.flushdb();
    await redis.quit();

    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    const uri = replSet.getUri("helpharbor_realtime_redis_test");
    const client = await new MongoClient(uri).connect();
    await ensureCollections(client.db());
    await seedDemoIdentities(client.db(), PASSWORD, new PasswordService());
    await client.close();
    const env = { REALTIME_REDIS: "true", REDIS_URL: redisUrl as string, REALTIME_PRESENCE_TTL_SECONDS: "15" };
    one = await startApp(uri, env);
    two = await startApp(uri, env);
  });

  afterAll(async () => {
    for (const socket of sockets.splice(0)) socket.disconnect();
    await one?.app.close();
    await two?.app.close();
    await replSet?.stop();
  });

  it("shares presence and room broadcasts between instances", async () => {
    const id = await mail(one.app);
    const ana = await connect(one.url, await signIn(one.app, "ana"));
    const first = await join(ana, { ticketId: id });
    expect(first).toMatchObject({ ok: true, heartbeatSeconds: 5 });

    const marta = await connect(two.url, await signIn(two.app, "marta"));
    const joined = nextPresence(ana, id, (p) => p.viewers.length === 2);
    const ack = await join(marta, { ticketId: id });
    // Instance two sees Ana's entry, written by instance one.
    expect(ack.ok ? summary(ack.presence) : ack).toEqual(["Ana Gómez:viewing", "Marta Ruiz:viewing"]);
    expect(summary(await joined)).toEqual(["Ana Gómez:viewing", "Marta Ruiz:viewing"]);

    const replying = nextPresence(ana, id, (p) => p.viewers.some((v) => v.activity === "replying"));
    await command(marta, REALTIME_CLIENT_EVENTS.heartbeat, { ticketId: id, activity: "replying" });
    expect(summary(await replying)).toEqual(["Ana Gómez:viewing", "Marta Ruiz:replying"]);

    const left = nextPresence(ana, id, (p) => p.viewers.length === 1);
    marta.disconnect();
    expect(summary(await left)).toEqual(["Ana Gómez:viewing"]);
  });
});
