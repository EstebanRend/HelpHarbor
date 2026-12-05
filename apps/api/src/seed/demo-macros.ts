import { MacroInputSchema, macroNameKey, parseMacroTemplate, type MacroInputDraft } from "@helpharbor/contracts";
import { type Db, ObjectId } from "mongodb";
import { Collections, type MacroDoc } from "../database/documents";
import { DEMO_TENANTS } from "./demo-identities";

/** The same three starter macros in every demo workspace. */
const STARTER_MACROS: ReadonlyArray<MacroInputDraft> = [
  {
    name: "Invoice download steps",
    kind: "public",
    statusAfter: "pending_customer",
    bodyText: [
      "Hi {{customer.firstName}},",
      "",
      "You can download every invoice under Billing → Invoices. Pick the month and choose \"Download PDF\".",
      "If the invoice you need is not listed, reply to this email with the month and we will send it over.",
      "",
      "Best regards,",
      "{{agent.name}}",
      "{{workspace.name}} support",
    ].join("\n"),
  },
  {
    name: "Escalated to engineering",
    kind: "internal",
    statusAfter: "on_hold",
    bodyText:
      "Escalated #{{ticket.number}} (\"{{ticket.subject}}\") to engineering. Waiting for their findings before replying to {{customer.name}}. — {{agent.firstName}}",
  },
  {
    name: "Resolved, closing the loop",
    kind: "public",
    statusAfter: "solved",
    bodyText: [
      "Hi {{customer.firstName}},",
      "",
      "Glad we could sort this out. I am marking ticket #{{ticket.number}} as solved; if anything comes up again, just reply to this email and it will reopen.",
      "",
      "Thanks,",
      "{{agent.name}}",
    ].join("\n"),
  },
];

const SEED_TIME = new Date("2026-11-30T09:00:00.000Z");

/** Fixed id per workspace and macro: `6741b0` + tenant index + macro index. */
function macroId(tenantIndex: number, macroIndex: number): ObjectId {
  return new ObjectId(`6741b0${String(tenantIndex + 1).padStart(9, "0")}${String(macroIndex + 1).padStart(9, "0")}`);
}

export interface MacroSeedSummary {
  inserted: number;
  unchanged: number;
}

/**
 * Inserts the starter macros once. Later runs leave them alone, so a lead's
 * edits to a demo macro survive a reseed.
 */
export async function seedDemoMacros(db: Db): Promise<MacroSeedSummary> {
  const macros = db.collection<MacroDoc>(Collections.macros);
  let inserted = 0;
  let unchanged = 0;
  for (const [tenantIndex, tenant] of DEMO_TENANTS.entries()) {
    for (const [macroIndex, draft] of STARTER_MACROS.entries()) {
      const input = MacroInputSchema.parse(draft);
      const parsed = parseMacroTemplate(input.bodyText);
      if (!parsed.ok) throw new Error(`starter macro "${input.name}" does not parse`);
      const doc: Omit<MacroDoc, "_id"> = {
        tenantId: new ObjectId(tenant._id),
        name: input.name,
        nameKey: macroNameKey(input.name),
        bodyText: input.bodyText,
        kind: input.kind,
        statusAfter: input.statusAfter,
        variables: parsed.variables,
        version: 1,
        createdBy: null,
        updatedBy: null,
        createdAt: SEED_TIME,
        updatedAt: SEED_TIME,
      };
      const result = await macros.updateOne(
        { _id: macroId(tenantIndex, macroIndex) },
        { $setOnInsert: doc },
        { upsert: true },
      );
      if (result.upsertedCount === 1) inserted += 1;
      else unchanged += 1;
    }
  }
  return { inserted, unchanged };
}
