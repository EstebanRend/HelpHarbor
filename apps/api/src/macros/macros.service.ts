import { HttpStatus, Inject, Injectable } from "@nestjs/common";
import {
  REPLY_TEXT_MAX,
  firstName,
  macroNameKey,
  parseMacroTemplate,
  renderMacroParts,
  statusChangeProblem,
  type Macro,
  type MacroInput,
  type MacroRender,
  type MacroValues,
} from "@helpharbor/contracts";
import { type Db, MongoServerError, ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { MONGO_DB } from "../database/database.module";
import { Collections, type MacroDoc } from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";
import { ApiError } from "../http/api-error";
import { effectiveSolvedAt } from "../tickets/presenters";
import { TicketCommandsService } from "../tickets/ticket-commands.service";
import { TicketStore } from "../tickets/ticket-store";

const DUPLICATE_KEY = 11000;

export function macroEtag(macro: Pick<MacroDoc, "_id" | "version">): string {
  return `"${macro._id.toHexString()}.${macro.version}"`;
}

export function toMacro(doc: MacroDoc): Macro {
  return {
    id: doc._id.toHexString(),
    name: doc.name,
    bodyText: doc.bodyText,
    kind: doc.kind,
    statusAfter: doc.statusAfter,
    variables: doc.variables,
    version: doc.version,
    updatedAt: doc.updatedAt.toISOString(),
  };
}

function nameTaken(): ApiError {
  return new ApiError(HttpStatus.CONFLICT, "macro_name_taken", "Another macro in this workspace already has that name", [
    { path: "name", message: "already used in this workspace" },
  ]);
}

/** The template was validated by `MacroInputSchema`; this only collects its variables. */
function variablesOf(bodyText: string): MacroDoc["variables"] {
  const parsed = parseMacroTemplate(bodyText);
  if (!parsed.ok) throw new Error("macro body was not validated before saving");
  return parsed.variables;
}

/**
 * Shared reply templates. Leads and admins manage them; every agent can render
 * one for a ticket. Rendering reads every value from the database and the
 * session, so a macro can never put another workspace's data into a reply.
 */
@Injectable()
export class MacrosService {
  private readonly macros: TenantScopedCollection<MacroDoc>;

  constructor(
    @Inject(MONGO_DB) db: Db,
    private readonly store: TicketStore,
    private readonly commands: TicketCommandsService,
  ) {
    this.macros = new TenantScopedCollection(db.collection<MacroDoc>(Collections.macros));
  }

  async list(tenantId: ObjectId): Promise<MacroDoc[]> {
    return this.macros.find({ tenantId }, { sort: { nameKey: 1, _id: 1 } }).toArray();
  }

  async get(tenantId: ObjectId, id: ObjectId): Promise<MacroDoc> {
    const macro = await this.macros.findOne({ tenantId, _id: id });
    if (!macro) throw ApiError.notFound("Macro");
    return macro;
  }

  async create(auth: TenantAuthContext, input: MacroInput, now = new Date()): Promise<MacroDoc> {
    const doc: MacroDoc = {
      _id: new ObjectId(),
      tenantId: auth.tenant.id,
      name: input.name,
      nameKey: macroNameKey(input.name),
      bodyText: input.bodyText,
      kind: input.kind,
      statusAfter: input.statusAfter,
      variables: variablesOf(input.bodyText),
      version: 1,
      createdBy: auth.user._id,
      updatedBy: auth.user._id,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.macros.insertOne(doc);
    } catch (error) {
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY) throw nameTaken();
      throw error;
    }
    return doc;
  }

  /** Replaces the macro when `expectedVersion` is still current; otherwise 409 `version_conflict` with the latest one. */
  async replace(
    auth: TenantAuthContext,
    id: ObjectId,
    expectedVersion: number,
    input: MacroInput,
    now = new Date(),
  ): Promise<MacroDoc> {
    const tenantId = auth.tenant.id;
    let updated: MacroDoc | null;
    try {
      updated = await this.macros.findOneAndUpdate(
        { tenantId, _id: id, version: expectedVersion },
        {
          $inc: { version: 1 },
          $set: {
            name: input.name,
            nameKey: macroNameKey(input.name),
            bodyText: input.bodyText,
            kind: input.kind,
            statusAfter: input.statusAfter,
            variables: variablesOf(input.bodyText),
            updatedBy: auth.user._id,
            updatedAt: now,
          },
        },
        { returnDocument: "after" },
      );
    } catch (error) {
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY) throw nameTaken();
      throw error;
    }
    if (updated) return updated;
    throw this.conflict(await this.get(tenantId, id));
  }

  async remove(auth: TenantAuthContext, id: ObjectId, expectedVersion: number): Promise<void> {
    const tenantId = auth.tenant.id;
    const result = await this.macros.deleteOne({ tenantId, _id: id, version: expectedVersion });
    if (result.deletedCount === 1) return;
    throw this.conflict(await this.get(tenantId, id));
  }

  /** The macro filled in for one ticket of the agent's workspace. Writes nothing. */
  async render(auth: TenantAuthContext, ticketId: ObjectId, macroId: ObjectId, now = new Date()): Promise<MacroRender> {
    const tenantId = auth.tenant.id;
    const ticket = await this.store.tickets.findOne({ tenantId, _id: ticketId });
    if (!ticket) throw ApiError.notFound("Ticket");
    if (ticket.status === "closed") {
      throw new ApiError(HttpStatus.CONFLICT, "ticket_closed", "This ticket is closed; there is nothing to reply to");
    }
    const macro = await this.get(tenantId, macroId);
    const customer = await this.store.customers.findOne({ tenantId, _id: ticket.customerId });
    if (!customer) throw new Error(`ticket ${ticket._id.toHexString()} references a missing customer`);

    const parsed = parseMacroTemplate(macro.bodyText);
    if (!parsed.ok) throw new Error(`stored macro ${macro._id.toHexString()} no longer parses`);
    const values: MacroValues = {
      "customer.name": customer.displayName,
      "customer.firstName": firstName(customer.displayName),
      "ticket.number": String(ticket.number),
      "ticket.subject": ticket.subject,
      "agent.name": auth.user.displayName,
      "agent.firstName": firstName(auth.user.displayName),
      "workspace.name": auth.tenant.doc.name,
    };
    const bodyText = renderMacroParts(parsed.parts, values).trim();
    if (bodyText.length > REPLY_TEXT_MAX) {
      throw new ApiError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        "rendered_macro_too_long",
        `Filled in for this ticket the macro is longer than ${REPLY_TEXT_MAX} characters`,
      );
    }

    const target = macro.statusAfter;
    const statusAfterAllowed =
      target === null ||
      target === ticket.status ||
      statusChangeProblem(ticket.status, target, { solvedAt: effectiveSolvedAt(ticket), ...this.commands.rules(now) }) === null;

    return {
      macroId: macro._id.toHexString(),
      macroVersion: macro.version,
      kind: macro.kind,
      bodyText,
      statusAfter: target,
      statusAfterAllowed,
    };
  }

  private conflict(current: MacroDoc): ApiError {
    return new ApiError(
      HttpStatus.CONFLICT,
      "version_conflict",
      "Someone changed this macro since you opened it; review the latest version and try again",
      undefined,
      { latest: toMacro(current) },
    );
  }
}
