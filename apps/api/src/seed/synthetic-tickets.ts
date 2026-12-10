import { createHash } from "node:crypto";
import type { Role, TicketPriority, TicketStatus } from "@helpharbor/contracts";
import { type AnyBulkWriteOperation, type Db, type Document, ObjectId } from "mongodb";
import {
  Collections,
  type CounterDoc,
  type CustomerDoc,
  type MessageDoc,
  type TicketDoc,
  type TicketEventDoc,
} from "../database/documents";
import { htmlToText, sanitizeEmailHtml } from "../inbound/email-body";
import { encodeReplyToken } from "../tickets/reply-token";
import { DEMO_TENANTS, DEMO_USERS } from "./demo-identities";

/**
 * Deterministic synthetic tickets for local development and demos.
 *
 * Every id, date, name and sentence is derived from a SHA-256 of fixed inputs
 * (never from `Math.random()` or the clock), so two runs produce byte-identical
 * documents and a reseed changes nothing. Customers, companies and addresses
 * are fictional and use the reserved `.example` domain.
 */

/** All synthetic activity happens before this instant; it is fixed so the data never drifts. */
export const SYNTHETIC_ANCHOR = new Date("2026-11-30T17:00:00.000Z");
/** Tickets are spread over this many days before the anchor, oldest first. */
const SPAN_DAYS = 60;
const MINUTE = 60_000;

/** 400 tickets across the three demo workspaces. */
export const SYNTHETIC_TICKET_COUNTS: Readonly<Record<string, number>> = Object.freeze({
  "acme-cloud": 180,
  "globex-hosting": 140,
  "tidewater-telecom": 80,
});

export interface SyntheticTenant {
  id: ObjectId;
  slug: string;
  staff: ReadonlyArray<{ id: ObjectId; displayName: string; role: Role }>;
}

export interface SyntheticDataset {
  customers: CustomerDoc[];
  tickets: TicketDoc[];
  messages: MessageDoc[];
  events: TicketEventDoc[];
  /** Highest synthetic ticket number per workspace; the counter is raised to at least this. */
  counters: Array<{ tenantId: ObjectId; slug: string; seq: number }>;
}

// ---------------------------------------------------------------------------
// Deterministic primitives

function digest(...parts: Array<string | number>): Buffer {
  return createHash("sha256").update(["helpharbor-synthetic", ...parts].join("\u0000")).digest();
}

/** A stable ObjectId for a seed document; the same parts always give the same id. */
export function syntheticId(...parts: Array<string | number>): ObjectId {
  return new ObjectId(digest("id", ...parts).subarray(0, 12));
}

type Rng = () => number;

/** mulberry32: small, fast and identical on every platform for a given 32-bit seed. */
function rngFor(...parts: Array<string | number>): Rng {
  let state = digest("rng", ...parts).readUInt32BE(0);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: Rng, items: readonly T[]): T {
  const item = items[Math.floor(rng() * items.length)];
  if (item === undefined) throw new Error("pick from an empty list");
  return item;
}

function weighted<T extends string>(rng: Rng, weights: Partial<Record<T, number>>): T {
  const entries = Object.entries(weights) as Array<[T, number]>;
  const total = entries.reduce((sum, [, w]) => sum + w, 0);
  let roll = rng() * total;
  for (const [value, w] of entries) {
    roll -= w;
    if (roll < 0) return value;
  }
  return entries[entries.length - 1]![0];
}

const between = (rng: Rng, min: number, max: number) => min + Math.floor(rng() * (max - min + 1));
const ascii = (name: string) => name.normalize("NFD").replace(/[^A-Za-z]/g, "").toLowerCase();
const wholeSecond = (ms: number) => new Date(Math.floor(ms / 1000) * 1000);

// ---------------------------------------------------------------------------
// Vocabulary

const FIRST_NAMES = [
  "Dana", "Ravi", "Sofía", "Malik", "Ingrid", "Kwame", "Lucía", "Theo", "Amara", "Jonas", "Mei", "Andrés",
  "Fatima", "Oskar", "Priya", "Mateo", "Hannah", "Yusuf", "Elif", "Bruno", "Noor", "Camille", "Diego", "Aiko",
] as const;
const LAST_NAMES = [
  "Pike", "Okoro", "Lindqvist", "Ferreira", "Nakamura", "Duarte", "Brennan", "Haddad", "Kowalski", "Moreau",
  "Achebe", "Varga", "Sato", "Quintero", "Holm", "Bianchi", "Mensah", "Novak", "Castillo", "Weber", "Rossi",
  "Ibarra", "Larsen", "Torres",
] as const;
const COMPANIES = [
  "northwind", "bluefjord", "copperleaf", "harborview", "quietpine", "lanternworks", "saltmarsh", "brightkiln",
  "fernhollow", "ironbridge", "mossgate", "tallowmill",
] as const;

interface Vocabulary {
  product: string;
  region: string;
  plan: string;
}

const VOCABULARY: Readonly<Record<string, Vocabulary>> = {
  "acme-cloud": { product: "virtual machine", region: "Madrid", plan: "Scale" },
  "globex-hosting": { product: "website", region: "Bogotá", plan: "Business" },
  "tidewater-telecom": { product: "fibre line", region: "Harbor District", plan: "Gigabit" },
};

interface Topic {
  subject: string;
  opening: string;
  followUp: string;
  reply: string;
  closing: string;
  note: string;
}

const TOPICS: ReadonlyArray<(v: Vocabulary) => Topic> = [
  (v) => ({
    subject: `Our ${v.product} is unreachable`,
    opening: `Since about 08:00 our ${v.product} does not answer. Nothing changed on our side. Can you check?`,
    followUp: "It came back for ten minutes and is down again.",
    reply: `We can see the ${v.product} on our side and are restarting the host it runs on. I will update you within the hour.`,
    closing: `The host has been replaced and your ${v.product} has been up for two hours. Let us know if it drops again.`,
    note: `Host in ${v.region} had a failing disk; moved the workload. Watch for a repeat this week.`,
  }),
  () => ({
    subject: "Invoice shows the wrong tax number",
    opening: "The invoice for last month has our old tax number. Our accountant needs a corrected copy.",
    followUp: "The new number is the one in our account settings since March.",
    reply: "Thanks for flagging this. I have asked billing to reissue the invoice with the tax number from your settings.",
    closing: "The corrected invoice is now available in the billing section of your account.",
    note: "Billing reissue requested. Old number came from the cached profile, not the settings page.",
  }),
  (v) => ({
    subject: "Cannot sign in after a password reset",
    opening: "I reset my password this morning and now the sign-in page says the link has expired.",
    followUp: "I tried a private window as well, same message.",
    reply: "Reset links are valid for 30 minutes. I have sent you a fresh one; please use it from the same browser.",
    closing: "Glad you are back in. I have also turned on login alerts for your account as you asked.",
    note: `Customer is on the ${v.plan} plan; no lockout on the account, only an expired link.`,
  }),
  (v) => ({
    subject: "Charged twice this month",
    opening: `Our card was charged twice for the ${v.plan} plan this month. Please refund the duplicate.`,
    followUp: "Our bank shows both charges as completed, not pending.",
    reply: "I can see two charges a minute apart. I have refunded the second one; it takes 3–5 business days to appear.",
    closing: "The refund has been processed on our side. You should see it on your statement by the end of the week.",
    note: "Duplicate caused by a retry after a gateway timeout. Refund issued for the second charge only.",
  }),
  (v) => ({
    subject: "How do we add a teammate?",
    opening: "We hired someone new. How do I give them access to our account without sharing my login?",
    followUp: "They should be able to see invoices but not change the payment method.",
    reply: "Go to Settings → Team and invite them by email. The Billing viewer role can see invoices but not change payment details.",
    closing: "Your teammate accepted the invitation and has the Billing viewer role.",
    note: `Asked about roles on the ${v.plan} plan; pointed to the team settings page.`,
  }),
  (v) => ({
    subject: `Slow responses from ${v.region}`,
    opening: `Since yesterday requests to our ${v.product} in ${v.region} take several seconds.`,
    followUp: "It is worse between 18:00 and 20:00 local time.",
    reply: `We are seeing higher load on one network link in ${v.region} and are moving traffic away from it.`,
    closing: "Traffic now goes over the second link and response times are back to normal.",
    note: `Saturated uplink in ${v.region}. Network team ticket opened; customer impact moderate.`,
  }),
  (v) => ({
    subject: "Backups missing for the last two days",
    opening: `The backup list for our ${v.product} stops two days ago. Are backups still running?`,
    followUp: "We need a restore point from before Friday for an audit.",
    reply: "The backup job failed after a storage change. It is running again and I have started a manual backup now.",
    closing: "Backups run every night again and the manual backup completed. The older restore points are all intact.",
    note: "Backup job lost its storage credentials after the rotation. Fixed and re-run.",
  }),
  () => ({
    subject: "DNS changes not taking effect",
    opening: "We updated our DNS records yesterday but some visitors still reach the old address.",
    followUp: "The record shows the new value in your dashboard.",
    reply: "The old record had a 24-hour TTL, so some resolvers keep it until it expires. It should settle by tonight.",
    closing: "All public resolvers we checked now return the new address.",
    note: "TTL was 86400 on the old record; suggested lowering it before future moves.",
  }),
  (v) => ({
    subject: `Upgrade to the ${v.plan} plan before our launch`,
    opening: `We launch next week and want to move to the ${v.plan} plan. Will there be downtime?`,
    followUp: "Ideally the change happens outside office hours.",
    reply: "Plan changes do not cause downtime. I can schedule the upgrade for tonight at 22:00 your time.",
    closing: `You are now on the ${v.plan} plan. The new limits are active.`,
    note: "Scheduled upgrade for 22:00 local; no migration needed.",
  }),
  (v) => ({
    subject: "Please cancel at the end of the billing period",
    opening: "We are moving our services in-house. Please cancel our account at the end of the current period.",
    followUp: "Can you confirm we will not be charged again?",
    reply: "I have scheduled the cancellation for the end of your billing period. You will not be charged again.",
    closing: "Your account is set to close at the end of the period. Your data stays downloadable for 30 days after that.",
    note: `Churn reason: moving in-house. Offered nothing; ${v.plan} customer for 3 years.`,
  }),
  () => ({
    subject: "Two-factor codes not arriving",
    opening: "Our text message codes for two-factor sign-in stopped arriving this afternoon.",
    followUp: "Codes by email work, only text messages fail.",
    reply: "One of our text message providers had an outage. We have switched providers; codes should arrive again.",
    closing: "Text message codes are being delivered again. You can also add an authenticator app as a backup.",
    note: "SMS provider outage 14:10–15:40 UTC. Affected several customers.",
  }),
  (v) => ({
    subject: "Export all of our data",
    opening: `Before our yearly review we need a full export of everything linked to our ${v.product}.`,
    followUp: "A CSV or JSON format is fine.",
    reply: "I have started the export. You will get an email with a download link that is valid for 7 days.",
    closing: "The export finished and the download link has been sent to the account owner.",
    note: "Full export requested by the account owner; verified via the owner's email.",
  }),
];

/** Second agent reply on a ticket that still waits for the customer. */
const CHECK_BACK = "Thanks for the details. Could you confirm whether it still happens after the change above?";

/** Appended to a few HTML emails: everything here must be removed by the sanitizer. */
const HOSTILE_HTML =
  '<p>Screenshot below.</p><img src="https://tracker.example/pixel.gif" alt=""><script>alert("seed")</script>' +
  '<a href="javascript:alert(1)" onclick="steal()">open details</a><style>body{display:none}</style>';

// ---------------------------------------------------------------------------
// Generation

type Step = "customer" | "agent" | "note";

const SCRIPTS: Readonly<Record<TicketStatus, ReadonlyArray<readonly Step[]>>> = {
  new: [["customer"], ["customer", "customer"]],
  open: [["customer", "note"], ["customer", "agent", "customer"], ["customer", "agent", "customer", "note"], ["customer"]],
  pending_customer: [["customer", "agent"], ["customer", "note", "agent"], ["customer", "agent", "customer", "agent"]],
  on_hold: [["customer", "agent", "note"], ["customer", "note"]],
  solved: [["customer", "agent"], ["customer", "agent", "customer", "agent"], ["customer", "note", "agent"]],
  closed: [["customer", "agent"], ["customer", "agent", "customer", "agent"], ["customer", "note", "agent"]],
};

function statusFor(rng: Rng, recency: number): TicketStatus {
  if (recency < 0.6) return weighted<TicketStatus>(rng, { closed: 55, solved: 25, pending_customer: 8, open: 7, on_hold: 5 });
  if (recency < 0.9) return weighted<TicketStatus>(rng, { solved: 20, closed: 5, pending_customer: 25, open: 30, on_hold: 8, new: 12 });
  return weighted<TicketStatus>(rng, { new: 40, open: 35, pending_customer: 15, on_hold: 5, solved: 5 });
}

/** Builds the demo workspaces' synthetic tenants from the fixed demo identities. */
export function demoSyntheticTenants(): SyntheticTenant[] {
  return DEMO_TENANTS.map((tenant) => ({
    id: new ObjectId(tenant._id),
    slug: tenant.slug,
    staff: DEMO_USERS.flatMap((user) =>
      user.memberships
        .filter((m) => m.tenant === tenant.slug)
        .map((m) => ({ id: new ObjectId(user._id), displayName: user.displayName, role: m.role })),
    ),
  }));
}

function buildCustomers(tenant: SyntheticTenant, count: number): CustomerDoc[] {
  const customers: CustomerDoc[] = [];
  const firstContact = SYNTHETIC_ANCHOR.getTime() - (SPAN_DAYS + 1) * 24 * 60 * MINUTE;
  for (let i = 0; i < count; i += 1) {
    // (i mod 24, (i div 24 + i) mod 24) is a distinct pair for every i < 576.
    const first = FIRST_NAMES[i % FIRST_NAMES.length]!;
    const last = LAST_NAMES[(Math.floor(i / FIRST_NAMES.length) + i) % LAST_NAMES.length]!;
    const company = COMPANIES[(i * 5) % COMPANIES.length]!;
    customers.push({
      _id: syntheticId("customer", tenant.slug, i),
      tenantId: tenant.id,
      emailNormalized: `${ascii(first)}.${ascii(last)}@${company}.example`,
      displayName: `${first} ${last}`,
      createdAt: new Date(firstContact + i * MINUTE),
    });
  }
  return customers;
}

/** The whole synthetic dataset; a pure function of its arguments. */
export function buildSyntheticDataset(
  tenants: readonly SyntheticTenant[] = demoSyntheticTenants(),
  counts: Readonly<Record<string, number>> = SYNTHETIC_TICKET_COUNTS,
): SyntheticDataset {
  const dataset: SyntheticDataset = { customers: [], tickets: [], messages: [], events: [], counters: [] };
  const anchor = SYNTHETIC_ANCHOR.getTime();
  const span = SPAN_DAYS * 24 * 60 * MINUTE;

  for (const tenant of tenants) {
    const total = counts[tenant.slug] ?? 0;
    if (total === 0) continue;
    const vocabulary = VOCABULARY[tenant.slug] ?? { product: "service", region: "the main region", plan: "Standard" };
    const handlers = tenant.staff.filter((s) => s.role === "agent" || s.role === "lead");
    const lead = tenant.staff.find((s) => s.role === "lead") ?? tenant.staff[0];
    if (!lead || handlers.length === 0) throw new Error(`workspace ${tenant.slug} has no staff to handle tickets`);

    const customers = buildCustomers(tenant, Math.ceil(total / 2.5));
    dataset.customers.push(...customers);

    for (let number = 1; number <= total; number += 1) {
      const rng = rngFor("ticket", tenant.slug, number);
      const ticketId = syntheticId("ticket", tenant.slug, number);
      const customer = pick(rng, customers);
      const firstName = customer.displayName.split(" ")[0]!;
      const topic = pick(rng, TOPICS)(vocabulary);
      const status = statusFor(rng, number / total);
      const priority = weighted<TicketPriority>(rng, { low: 20, normal: 55, high: 18, urgent: 7 });
      const assignee = status === "new" || rng() < 0.08 ? null : pick(rng, handlers);
      const author = assignee ?? lead;
      const steps = pick(rng, SCRIPTS[status]);

      // Ticket numbers follow creation time, as they do for real mail.
      const createdAt = anchor - span + ((number - 1 + rng() * 0.7) / total) * span;
      const offsets = [0];
      for (const step of steps.slice(1)) {
        const gap = step === "note" ? between(rng, 5, 120) : step === "agent" ? between(rng, 15, 480) : between(rng, 30, 1440);
        offsets.push(offsets[offsets.length - 1]! + gap * MINUTE);
      }
      // Squeeze the conversation if it would run past the anchor.
      const room = anchor - MINUTE - createdAt;
      const scale = offsets[offsets.length - 1]! > room ? room / offsets[offsets.length - 1]! : 1;
      const times = offsets.map((offset) => wholeSecond(createdAt + offset * scale));

      const withHtml = rng() < 0.35;
      const hostile = number % 40 === 13;
      const inboundIds: string[] = [];
      let customerTurns = 0;
      let agentTurns = 0;

      steps.forEach((step, k) => {
        const at = times[k]!;
        const messageId = syntheticId("message", tenant.slug, number, k);
        const base = { _id: messageId, tenantId: tenant.id, ticketId, occurredAt: at, contentHash: null };
        if (step === "customer") {
          const body = customerTurns === 0 ? topic.opening : topic.followUp;
          const externalMessageId = `<syn.${tenant.slug}.${number}.${k}@mail.${customer.emailNormalized.split("@")[1]}>`;
          let bodyText = `Hello,\n\n${body}\n\nThanks,\n${firstName}`;
          let bodyHtml: string | null = null;
          if (withHtml || (hostile && customerTurns === 0)) {
            const html =
              `<p>Hello,</p><p>${body}</p>${hostile && customerTurns === 0 ? HOSTILE_HTML : ""}` +
              `<p>Thanks,<br>${firstName}</p>`;
            bodyHtml = sanitizeEmailHtml(html);
            bodyText = htmlToText(html);
          }
          dataset.messages.push({
            ...base,
            kind: "public",
            direction: "inbound",
            authorType: "customer",
            authorCustomerId: customer._id,
            authorUserId: null,
            authorName: customer.displayName,
            subject: customerTurns === 0 ? topic.subject : `Re: ${topic.subject}`,
            bodyText,
            bodyHtml,
            externalMessageId,
            threadRefs: [...inboundIds],
            threadMatch: customerTurns === 0 ? "new_ticket" : "reply_token",
            receivedAt: new Date(at.getTime() + between(rng, 1, 20) * 1000),
          });
          dataset.events.push({
            _id: syntheticId("event", tenant.slug, number, "message", k),
            tenantId: tenant.id,
            ticketId,
            type: "message.received",
            actor: { type: "customer", id: customer._id },
            at,
            payload: { messageId, kind: "public", thread: customerTurns === 0 ? "new_ticket" : "reply_token" },
          });
          inboundIds.push(externalMessageId);
          customerTurns += 1;
        } else {
          const internal = step === "note";
          const resolves = k === steps.length - 1 && (status === "solved" || status === "closed");
          const text = internal ? topic.note : resolves ? topic.closing : agentTurns === 0 ? topic.reply : CHECK_BACK;
          dataset.messages.push({
            ...base,
            kind: internal ? "internal" : "public",
            direction: "outbound",
            authorType: "agent",
            authorCustomerId: null,
            authorUserId: author.id,
            authorName: author.displayName,
            subject: internal ? "" : `Re: ${topic.subject}`,
            bodyText: internal ? text : `Hi ${firstName},\n\n${text}\n\n${author.displayName}`,
            bodyHtml: null,
            externalMessageId: null,
            threadRefs: [],
            threadMatch: null,
            receivedAt: at,
          });
          // Same history as a reply or note written in the console, so timelines and reports see it.
          dataset.events.push({
            _id: syntheticId("event", tenant.slug, number, "message", k),
            tenantId: tenant.id,
            ticketId,
            type: internal ? "note.added" : "message.sent",
            actor: { type: "user", id: author.id },
            at,
            payload: { messageId, kind: internal ? "internal" : "public" },
          });
          if (!internal) agentTurns += 1;
        }
      });

      const createdDate = times[0]!;
      const lastActivityAt = times[times.length - 1]!;
      dataset.events.unshift({
        _id: syntheticId("event", tenant.slug, number, "created"),
        tenantId: tenant.id,
        ticketId,
        type: "ticket.created",
        actor: { type: "customer", id: customer._id },
        at: createdDate,
        payload: { number, channel: "email", status: "new", followUpOfTicketId: null },
      });
      if (status !== "new") {
        const actor = assignee ? { type: "user" as const, id: assignee.id } : { type: "system" as const };
        // A ticket is only ever closed after being solved, so a closed one gets both steps.
        dataset.events.push({
          _id: syntheticId("event", tenant.slug, number, "status"),
          tenantId: tenant.id,
          ticketId,
          type: "ticket.status_changed",
          actor,
          at: lastActivityAt,
          payload: { from: "new", to: status === "closed" ? "solved" : status, reason: "synthetic_seed" },
        });
        if (status === "closed") {
          dataset.events.push({
            _id: syntheticId("event", tenant.slug, number, "closed"),
            tenantId: tenant.id,
            ticketId,
            type: "ticket.status_changed",
            actor,
            at: lastActivityAt,
            payload: { from: "solved", to: "closed", reason: "synthetic_seed" },
          });
        }
      }

      dataset.tickets.push({
        _id: ticketId,
        tenantId: tenant.id,
        number,
        subject: topic.subject,
        status,
        priority,
        channel: "email",
        customerId: customer._id,
        assigneeId: assignee?.id ?? null,
        replyToken: encodeReplyToken(digest("reply-token", tenant.slug, number).subarray(0, 16)),
        followUpOfTicketId: null,
        messageCount: steps.length,
        version: steps.length + (status === "new" ? 0 : 1) + (assignee ? 1 : 0),
        createdAt: createdDate,
        updatedAt: lastActivityAt,
        lastActivityAt,
      });
    }
    dataset.counters.push({ tenantId: tenant.id, slug: tenant.slug, seq: total });
  }
  return dataset;
}

// ---------------------------------------------------------------------------
// Fingerprint

function canonical(value: unknown): unknown {
  if (value instanceof ObjectId) return { $oid: value.toHexString() };
  if (value instanceof Date) return { $date: value.toISOString() };
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

type FingerprintInput = Pick<SyntheticDataset, "customers" | "tickets" | "messages" | "events">;

/** SHA-256 over every document in a fixed order with sorted keys; equal data ⇔ equal digest. */
export function datasetDigest(data: FingerprintInput): string {
  const hash = createHash("sha256");
  for (const name of ["customers", "tickets", "messages", "events"] as const) {
    const docs = [...(data[name] as Array<{ _id: ObjectId }>)].sort((a, b) =>
      a._id.toHexString().localeCompare(b._id.toHexString()),
    );
    hash.update(`${name}\n`);
    for (const doc of docs) hash.update(`${JSON.stringify(canonical(doc))}\n`);
  }
  return hash.digest("hex");
}

// ---------------------------------------------------------------------------
// Writing

export interface SyntheticSeedSummary {
  tickets: number;
  customers: number;
  messages: number;
  events: number;
  perTenant: Record<string, number>;
  inserted: number;
  updated: number;
  unchanged: number;
  /** Digest of the generated data; equal to the digest read back from the database. */
  digest: string;
}

const BATCH = 1000;

async function upsertAll<T extends Document & { _id: ObjectId }>(db: Db, name: string, docs: T[]) {
  let inserted = 0;
  let updated = 0;
  let unchanged = 0;
  for (let i = 0; i < docs.length; i += BATCH) {
    const ops: AnyBulkWriteOperation<T>[] = docs.slice(i, i + BATCH).map((doc) => ({
      replaceOne: { filter: { _id: doc._id } as never, replacement: doc, upsert: true },
    }));
    const result = await db.collection<T>(name).bulkWrite(ops, { ordered: false });
    inserted += result.upsertedCount;
    updated += result.modifiedCount;
    unchanged += result.matchedCount - result.modifiedCount;
  }
  return { inserted, updated, unchanged };
}

async function readBack(db: Db, data: FingerprintInput): Promise<FingerprintInput> {
  const load = async <T extends Document>(name: string, docs: Array<{ _id: ObjectId }>) =>
    (await db
      .collection(name)
      .find({ _id: { $in: docs.map((d) => d._id) } })
      .toArray()) as unknown as T[];
  return {
    customers: await load<CustomerDoc>(Collections.customers, data.customers),
    tickets: await load<TicketDoc>(Collections.tickets, data.tickets),
    messages: await load<MessageDoc>(Collections.messages, data.messages),
    events: await load<TicketEventDoc>(Collections.ticketEvents, data.events),
  };
}

/**
 * Refuses to mix with tickets or customers the seed did not create: their numbers
 * or emails would collide with synthetic ones on the unique indexes.
 */
async function assertNoForeignData(db: Db, data: SyntheticDataset): Promise<void> {
  for (const counter of data.counters) {
    const ids = data.tickets.filter((t) => t.tenantId.equals(counter.tenantId)).map((t) => t._id);
    const foreign = await db
      .collection<TicketDoc>(Collections.tickets)
      .findOne({ tenantId: counter.tenantId, number: { $lte: counter.seq }, _id: { $nin: ids } });
    if (foreign) {
      throw new Error(
        `workspace ${counter.slug} already has ticket #${foreign.number} that the seed did not create; ` +
          "seed synthetic tickets into a database without real tickets",
      );
    }
    const customers = data.customers.filter((c) => c.tenantId.equals(counter.tenantId));
    const clash = await db.collection<CustomerDoc>(Collections.customers).findOne({
      tenantId: counter.tenantId,
      emailNormalized: { $in: customers.map((c) => c.emailNormalized) },
      _id: { $nin: customers.map((c) => c._id) },
    });
    if (clash) throw new Error(`workspace ${counter.slug} already has a customer the seed did not create (${clash._id.toHexString()})`);
  }
}

/** Upserts the synthetic dataset, raises the ticket counters and checks the stored copy is identical. */
export async function seedSyntheticTickets(db: Db, data: SyntheticDataset = buildSyntheticDataset()): Promise<SyntheticSeedSummary> {
  await assertNoForeignData(db, data);

  const totals = { inserted: 0, updated: 0, unchanged: 0 };
  for (const [name, docs] of [
    [Collections.customers, data.customers],
    [Collections.tickets, data.tickets],
    [Collections.messages, data.messages],
    [Collections.ticketEvents, data.events],
  ] as const) {
    const result = await upsertAll(db, name, docs as Array<Document & { _id: ObjectId }>);
    totals.inserted += result.inserted;
    totals.updated += result.updated;
    totals.unchanged += result.unchanged;
  }

  // New mail continues after the synthetic numbers; a higher counter (real tickets) is kept.
  for (const counter of data.counters) {
    await db.collection<CounterDoc>(Collections.counters).updateOne(
      { tenantId: counter.tenantId, name: "ticket" },
      { $max: { seq: counter.seq }, $setOnInsert: { _id: syntheticId("counter", counter.slug) } },
      { upsert: true },
    );
  }

  const digest = datasetDigest(data);
  const stored = datasetDigest(await readBack(db, data));
  if (stored !== digest) throw new Error(`synthetic data read back differs from what was written (${stored} ≠ ${digest})`);

  const perTenant: Record<string, number> = {};
  for (const counter of data.counters) perTenant[counter.slug] = counter.seq;
  return {
    tickets: data.tickets.length,
    customers: data.customers.length,
    messages: data.messages.length,
    events: data.events.length,
    perTenant,
    ...totals,
    digest,
  };
}
