import { z } from "zod";
import { ObjectIdSchema } from "./common";
import { MessageKindSchema, TicketStatusSchema } from "./tickets";

/**
 * Variables a macro may use, written `{{ name }}`. Values always come from the
 * server (the ticket, its customer, the signed-in agent and the workspace);
 * nothing in the request can supply or override them.
 */
export const MACRO_VARIABLES = {
  "customer.name": "The customer's name as stored on the ticket",
  "customer.firstName": "The first word of the customer's name",
  "ticket.number": "The ticket number, without the # sign",
  "ticket.subject": "The ticket subject",
  "agent.name": "Your display name",
  "agent.firstName": "The first word of your display name",
  "workspace.name": "The workspace name",
} as const;
export type MacroVariable = keyof typeof MACRO_VARIABLES;
export const MACRO_VARIABLE_NAMES = Object.keys(MACRO_VARIABLES) as MacroVariable[];

export const MACRO_NAME_MAX = 80;
export const MACRO_BODY_MAX = 5_000;

export type MacroTemplatePart = { text: string } | { variable: MacroVariable };

export interface MacroTemplateIssue {
  /** Code-unit offset of the `{{` that starts the problem. */
  index: number;
  message: string;
}

export type ParsedMacroTemplate =
  | { ok: true; parts: MacroTemplatePart[]; variables: MacroVariable[] }
  | { ok: false; issues: MacroTemplateIssue[] };

function isMacroVariable(name: string): name is MacroVariable {
  return Object.hasOwn(MACRO_VARIABLES, name);
}

/**
 * Splits a macro body into text and variables. `{{` always starts a variable:
 * it must be closed by `}}` on the same line and name one of `MACRO_VARIABLES`
 * (spaces inside the braces are allowed). There is no escape and no logic.
 * A stray `}}` is ordinary text.
 */
export function parseMacroTemplate(body: string): ParsedMacroTemplate {
  const parts: MacroTemplatePart[] = [];
  const variables = new Set<MacroVariable>();
  const issues: MacroTemplateIssue[] = [];
  let text = "";
  let i = 0;

  while (i < body.length) {
    const open = body.indexOf("{{", i);
    if (open === -1) {
      text += body.slice(i);
      break;
    }
    text += body.slice(i, open);
    const close = body.indexOf("}}", open + 2);
    const lineEnd = body.indexOf("\n", open + 2);
    if (close === -1 || (lineEnd !== -1 && lineEnd < close)) {
      issues.push({ index: open, message: "'{{' is not closed by '}}' on the same line" });
      i = open + 2;
      continue;
    }
    const name = body.slice(open + 2, close).trim();
    if (isMacroVariable(name)) {
      if (text) parts.push({ text });
      text = "";
      parts.push({ variable: name });
      variables.add(name);
    } else {
      const shown = name.length > 40 ? `${name.slice(0, 40)}…` : name;
      issues.push({ index: open, message: `unknown variable '${shown}'` });
    }
    i = close + 2;
  }
  if (text) parts.push({ text });

  return issues.length > 0 ? { ok: false, issues } : { ok: true, parts, variables: [...variables] };
}

export type MacroValues = Readonly<Record<MacroVariable, string>>;

/** First whitespace-separated word, or the whole value when it has none. */
export function firstName(name: string): string {
  return name.trim().split(/\s+/u)[0] ?? name;
}

/**
 * Fills the variables in one pass: a value that itself contains `{{…}}`
 * (a customer named "{{agent.name}}") is inserted as plain text.
 */
export function renderMacroParts(parts: readonly MacroTemplatePart[], values: MacroValues): string {
  return parts.map((part) => ("text" in part ? part.text : values[part.variable])).join("");
}

const MacroBodySchema = z
  .string()
  .max(MACRO_BODY_MAX)
  .transform((text) => text.replace(/\r\n?/g, "\n").trim())
  .pipe(z.string().min(1, "write the macro text"))
  .superRefine((body, ctx) => {
    const parsed = parseMacroTemplate(body);
    if (!parsed.ok) {
      for (const issue of parsed.issues) {
        ctx.addIssue({ code: "custom", message: `${issue.message} (at character ${issue.index + 1})` });
      }
    }
  });

/**
 * Body of `POST /api/v1/macros` and `PUT /api/v1/macros/{id}` (with `If-Match`).
 * `statusAfter` is suggested to the agent with the text; `new` is never a target.
 */
export const MacroInputSchema = z.strictObject({
  name: z
    .string()
    .transform((name) => name.replace(/\s+/gu, " ").trim())
    .pipe(z.string().min(1, "give the macro a name").max(MACRO_NAME_MAX)),
  bodyText: MacroBodySchema,
  kind: MessageKindSchema.default("public"),
  statusAfter: TicketStatusSchema.exclude(["new"]).nullable().default(null),
});
export type MacroInput = z.infer<typeof MacroInputSchema>;
export type MacroInputDraft = z.input<typeof MacroInputSchema>;

/** Name comparison key: macro names are unique per workspace, ignoring case and spacing. */
export function macroNameKey(name: string): string {
  return name.replace(/\s+/gu, " ").trim().toLocaleLowerCase("en");
}

export const MacroSchema = z.object({
  id: ObjectIdSchema,
  name: z.string().min(1),
  bodyText: z.string().min(1),
  kind: MessageKindSchema,
  statusAfter: TicketStatusSchema.nullable(),
  variables: z.array(z.enum(MACRO_VARIABLE_NAMES as [MacroVariable, ...MacroVariable[]])),
  version: z.number().int().positive(),
  updatedAt: z.iso.datetime(),
});
export type Macro = z.infer<typeof MacroSchema>;

/** Response of `GET /api/v1/macros`, sorted by name. */
export const MacroListResponseSchema = z.object({ macros: z.array(MacroSchema) });
export type MacroListResponse = z.infer<typeof MacroListResponseSchema>;

/**
 * Response of `GET /api/v1/tickets/{id}/macros/{macroId}/render`: the macro
 * filled in for this ticket. Nothing is sent; the agent reviews the text in the
 * composer first. `statusAfterAllowed` is false when the ticket cannot move to
 * the macro's status right now (the console then leaves the status alone).
 */
export const MacroRenderSchema = z.object({
  macroId: ObjectIdSchema,
  macroVersion: z.number().int().positive(),
  kind: MessageKindSchema,
  bodyText: z.string().min(1),
  statusAfter: TicketStatusSchema.nullable(),
  statusAfterAllowed: z.boolean(),
});
export type MacroRender = z.infer<typeof MacroRenderSchema>;
