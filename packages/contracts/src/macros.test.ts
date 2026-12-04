import { describe, expect, it } from "vitest";
import {
  MACRO_BODY_MAX,
  MACRO_VARIABLE_NAMES,
  MacroInputSchema,
  firstName,
  macroNameKey,
  parseMacroTemplate,
  renderMacroParts,
  type MacroValues,
} from "./macros";

const VALUES: MacroValues = {
  "customer.name": "Dana Pike",
  "customer.firstName": "Dana",
  "ticket.number": "42",
  "ticket.subject": "Invoice question",
  "agent.name": "Ana Gómez",
  "agent.firstName": "Ana",
  "workspace.name": "Acme Cloud",
};

function render(body: string, values: MacroValues = VALUES): string {
  const parsed = parseMacroTemplate(body);
  if (!parsed.ok) throw new Error(parsed.issues.map((i) => i.message).join("; "));
  return renderMacroParts(parsed.parts, values);
}

describe("macro templates", () => {
  it("fills every documented variable, with or without spaces inside the braces", () => {
    const body = MACRO_VARIABLE_NAMES.map((name, i) => (i % 2 ? `{{${name}}}` : `{{ ${name} }}`)).join("|");
    expect(render(body)).toBe("Dana Pike|Dana|42|Invoice question|Ana Gómez|Ana|Acme Cloud");
  });

  it("lists each variable once, in order of first use", () => {
    const parsed = parseMacroTemplate("Hi {{customer.firstName}}, #{{ticket.number}} for {{customer.firstName}}");
    expect(parsed.ok && parsed.variables).toEqual(["customer.firstName", "ticket.number"]);
  });

  it("keeps text without variables, a stray '}}' and single braces as they are", () => {
    expect(render("Plain text } {x} }} done")).toBe("Plain text } {x} }} done");
    expect(parseMacroTemplate("")).toEqual({ ok: true, parts: [], variables: [] });
  });

  it("reports unknown variables, unclosed braces and braces closed on another line, with positions", () => {
    const parsed = parseMacroTemplate("Hi {{customer.email}}\n{{ticket.number\n}} and {{ agent.name }} {{");
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues).toEqual([
      { index: 3, message: "unknown variable 'customer.email'" },
      { index: 22, message: "'{{' is not closed by '}}' on the same line" },
      { index: 62, message: "'{{' is not closed by '}}' on the same line" },
    ]);
  });

  it("refuses look-alikes: case, inherited object keys and logic", () => {
    for (const body of ["{{Customer.Name}}", "{{constructor}}", "{{__proto__}}", "{{#if customer.name}}", "{{}}"]) {
      expect(parseMacroTemplate(body).ok).toBe(false);
    }
  });

  it("renders in one pass, so values that look like variables stay literal text", () => {
    const hostile: MacroValues = { ...VALUES, "customer.name": "{{agent.name}}", "ticket.subject": "{{ workspace.name }}" };
    expect(render("{{customer.name}} / {{ticket.subject}}", hostile)).toBe("{{agent.name}} / {{ workspace.name }}");
  });

  it("takes the first word of a name", () => {
    expect(firstName("Dana Pike")).toBe("Dana");
    expect(firstName("  María José  Ruiz ")).toBe("María");
    expect(firstName("dana@northwind.example")).toBe("dana@northwind.example");
  });
});

describe("macro input", () => {
  it("normalizes name spacing and line endings and applies defaults", () => {
    const input = MacroInputSchema.parse({ name: "  Invoice   steps ", bodyText: "Hi {{customer.firstName}},\r\nthanks\r\n" });
    expect(input).toEqual({ name: "Invoice steps", bodyText: "Hi {{customer.firstName}},\nthanks", kind: "public", statusAfter: null });
  });

  it("refuses empty names and bodies, broken templates, oversized text, unknown fields and 'new' as a target", () => {
    const bad = [
      { name: " ", bodyText: "x" },
      { name: "x", bodyText: "  \n " },
      { name: "x", bodyText: "Hi {{customer.email}}" },
      { name: "x", bodyText: "a".repeat(MACRO_BODY_MAX + 1) },
      { name: "x".repeat(81), bodyText: "x" },
      { name: "x", bodyText: "x", statusAfter: "new" },
      { name: "x", bodyText: "x", tenantId: "6741a0000000000000000001" },
    ];
    for (const body of bad) expect(MacroInputSchema.safeParse(body).success).toBe(false);
    const issue = MacroInputSchema.safeParse({ name: "x", bodyText: "Hi {{ nope }}" }).error?.issues[0]?.message;
    expect(issue).toBe("unknown variable 'nope' (at character 4)");
  });

  it("compares names ignoring case and spacing", () => {
    expect(macroNameKey("  Invoice   Steps")).toBe(macroNameKey("invoice steps"));
  });
});
