// Socket benchmark: many authenticated staff sockets against a running API.
//
// Usage (API built and running with the demo seed, see docs/realtime/delivery-guarantees.md):
//   BENCH_PASSWORD=<SEED_DEMO_PASSWORD> node apps/api/scripts/socket-bench.mjs \
//     [--api http://localhost:4000] [--origin http://localhost:3000] [--sockets 500] \
//     [--tickets 50] [--batch 50] [--events 5] [--api-pid <pid>]
//
// Phases, each timed per socket:
//   1. connect  – WebSocket handshake incl. session/membership check, in batches of --batch
//   2. join     – `ticket.join` ack (session re-checked, ticket looked up in the tenant)
//   3. heartbeat – `presence.heartbeat` ack with "replying" on every socket at once
//   4. fan-out  – an internal note per round through HTTP; time from the 201 until every
//                 socket got the `ticket.event` (outbox relay → workspace room)
// Prints the machine, the settings and p50/p95/p99/max per phase as JSON. Writes nothing
// but the internal notes (marked "[socket-bench]") to the database.
import os from "node:os";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { io } from "socket.io-client";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((pairs, arg, i, all) => (arg.startsWith("--") ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []),
);
const API = args.api ?? "http://localhost:4000";
const ORIGIN = args.origin ?? "http://localhost:3000";
const SOCKETS = Number(args.sockets ?? 500);
const TICKETS = Number(args.tickets ?? 50);
const BATCH = Number(args.batch ?? 50);
const EVENTS = Number(args.events ?? 5);
const PASSWORD = process.env.BENCH_PASSWORD;
const TENANT = "acme-cloud";
const ACCOUNTS = ["marta.admin", "luis.lead", "ana.agent", "pedro.agent"].map((n) => `${n}@acme-cloud.example`);
const PHASE_TIMEOUT_MS = 30_000;

if (!PASSWORD) {
  console.error("Set BENCH_PASSWORD to the SEED_DEMO_PASSWORD the API was seeded with.");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const withTimeout = (promise, what) =>
  Promise.race([promise, sleep(PHASE_TIMEOUT_MS).then(() => Promise.reject(new Error(`${what} timed out`)))]);

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = (p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
  const round = (ms) => Math.round(ms * 10) / 10;
  return { n: sorted.length, p50: round(rank(50)), p95: round(rank(95)), p99: round(rank(99)), max: round(sorted.at(-1)) };
}

function rssMb(pid) {
  if (!pid) return null;
  const line = readFileSync(`/proc/${pid}/status`, "utf8").split("\n").find((l) => l.startsWith("VmRSS:"));
  return line ? Math.round(Number(line.split(/\s+/)[1]) / 1024) : null;
}

async function login(email) {
  const res = await fetch(`${API}/api/v1/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({ email, password: PASSWORD, tenantSlug: TENANT }),
  });
  if (!res.ok) throw new Error(`sign-in of ${email} failed with ${res.status}`);
  const cookie = res.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith("hh_session="));
  return { cookie, csrf: (await res.json()).csrfToken };
}

function connect(cookie) {
  const started = performance.now();
  const socket = io(API, {
    path: "/api/v1/realtime",
    addTrailingSlash: false,
    transports: ["websocket"],
    extraHeaders: { origin: ORIGIN, cookie },
    reconnection: false,
    forceNew: true,
  });
  return new Promise((resolve, reject) => {
    socket.once("connect", () => resolve({ socket, ms: performance.now() - started }));
    socket.once("connect_error", (error) => reject(new Error(`connect refused: ${error.message}`)));
  });
}

async function timedAck(socket, event, payload) {
  const started = performance.now();
  const ack = await socket.timeout(PHASE_TIMEOUT_MS).emitWithAck(event, payload);
  if (!ack.ok) throw new Error(`${event} refused: ${ack.error.code}`);
  return performance.now() - started;
}

async function main() {
  const rssBefore = rssMb(args["api-pid"]);
  const sessions = [];
  for (const email of ACCOUNTS) sessions.push(await login(email));

  const queue = await (await fetch(`${API}/api/v1/tickets?view=all&limit=${TICKETS}`, { headers: { cookie: sessions[0].cookie } })).json();
  const ticketIds = queue.tickets.map((t) => t.id);
  if (ticketIds.length === 0) throw new Error("no tickets; run the seed first");

  // 1. connect, in batches so the handshake load looks like a reconnect wave, not one burst
  const sockets = [];
  const connectMs = [];
  const wallStart = performance.now();
  for (let i = 0; i < SOCKETS; i += BATCH) {
    const batch = await withTimeout(
      Promise.all(Array.from({ length: Math.min(BATCH, SOCKETS - i) }, (_, k) => connect(sessions[(i + k) % sessions.length].cookie))),
      "connect batch",
    );
    for (const { socket, ms } of batch) {
      sockets.push(socket);
      connectMs.push(ms);
    }
  }
  const connectWallMs = performance.now() - wallStart;

  // 2. every socket joins one ticket; tickets are shared so presence rooms have ~SOCKETS/TICKETS members
  const ticketOf = (i) => ticketIds[i % ticketIds.length];
  const joinMs = await withTimeout(Promise.all(sockets.map((s, i) => timedAck(s, "ticket.join", { ticketId: ticketOf(i) }))), "join");

  // 3. one heartbeat each, all at once ("replying" changes presence, so each one is broadcast to its room)
  const heartbeatMs = await withTimeout(
    Promise.all(sockets.map((s, i) => timedAck(s, "presence.heartbeat", { ticketId: ticketOf(i), activity: "replying" }))),
    "heartbeat",
  );

  // 4. fan-out: a committed note becomes one `ticket.event` for the whole workspace room
  const fanoutMs = [];
  const lastArrivalMs = [];
  const writer = sessions[0];
  for (let round = 0; round < EVENTS; round++) {
    const ticketId = ticketIds[round % ticketIds.length];
    const detail = await fetch(`${API}/api/v1/tickets/${ticketId}`, { headers: { cookie: writer.cookie } });
    const etag = detail.headers.get("etag");
    const arrivals = sockets.map(
      (s) =>
        new Promise((resolve) => {
          const onEvent = (event) => {
            if (event.ticketId !== ticketId || event.type !== "message.created") return;
            s.off("ticket.event", onEvent);
            resolve(performance.now());
          };
          s.on("ticket.event", onEvent);
        }),
    );
    const res = await fetch(`${API}/api/v1/tickets/${ticketId}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: writer.cookie,
        "x-csrf-token": writer.csrf,
        "if-match": etag,
        "idempotency-key": `socket-bench-${randomUUID()}`,
      },
      body: JSON.stringify({ kind: "internal", bodyText: `[socket-bench] fan-out round ${round + 1}` }),
    });
    if (res.status !== 201) throw new Error(`note failed with ${res.status}`);
    const committed = performance.now();
    const times = await withTimeout(Promise.all(arrivals), "fan-out");
    for (const t of times) fanoutMs.push(t - committed);
    lastArrivalMs.push(Math.max(...times) - committed);
  }

  const connected = sockets.filter((s) => s.connected).length;
  const rssAfter = rssMb(args["api-pid"]);
  for (const s of sockets) s.disconnect();

  const cpus = os.cpus();
  console.log(
    JSON.stringify(
      {
        machine: {
          cpu: cpus[0]?.model ?? "unknown",
          cores: cpus.length,
          memoryGb: Math.round(os.totalmem() / 1024 ** 3),
          os: `${os.type()} ${os.release()}`,
          node: process.version,
        },
        settings: { api: API, sockets: SOCKETS, tickets: ticketIds.length, accounts: sessions.length, batch: BATCH, events: EVENTS },
        connectedAtEnd: connected,
        connectWallMs: Math.round(connectWallMs),
        connectMs: stats(connectMs),
        joinAckMs: stats(joinMs),
        heartbeatAckMs: stats(heartbeatMs),
        fanoutPerSocketMs: stats(fanoutMs),
        fanoutLastSocketMs: stats(lastArrivalMs),
        apiRssMb: { before: rssBefore, after: rssAfter },
      },
      null,
      2,
    ),
  );
  process.exit(connected === SOCKETS ? 0 : 1);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
