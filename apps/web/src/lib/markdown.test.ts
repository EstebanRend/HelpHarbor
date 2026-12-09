import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown, safeHref } from "./markdown";

describe("parseMarkdown", () => {
  it("reads headings, paragraphs, lists, quotes and fenced code", () => {
    const blocks = parseMarkdown("# Steps\n\nOpen the\nbilling page.\n\n1. Choose **Invoices**\n2. Click `PDF`\n\n- one\n* two\n\n> Note well\n\n```\n<b>raw</b>\n```");
    expect(blocks.map((b) => b.type)).toEqual(["heading", "paragraph", "list", "list", "quote", "code"]);
    expect(blocks[1]).toEqual({ type: "paragraph", children: [{ type: "text", text: "Open the billing page." }] });
    expect(blocks[2]).toMatchObject({ type: "list", ordered: true, items: [[{ type: "text", text: "Choose " }, { type: "strong" }], [{ type: "text" }, { type: "code", text: "PDF" }]] });
    expect(blocks[3]).toMatchObject({ type: "list", ordered: false });
    expect(blocks[5]).toEqual({ type: "code", text: "<b>raw</b>" });
  });

  it("keeps an unclosed fence to the end of the text", () => {
    expect(parseMarkdown("```\nline 1\nline 2")).toEqual([{ type: "code", text: "line 1\nline 2" }]);
  });
});

describe("parseInline", () => {
  it("nests emphasis inside links and keeps HTML as text", () => {
    expect(parseInline("See [the **guide**](https://docs.example/a) <script>x</script>")).toEqual([
      { type: "text", text: "See " },
      { type: "link", href: "https://docs.example/a", children: [{ type: "text", text: "the " }, { type: "strong", children: [{ type: "text", text: "guide" }] }] },
      { type: "text", text: " <script>x</script>" },
    ]);
  });

  it("leaves links with unsafe targets as plain text", () => {
    expect(parseInline("[click](javascript:alert(1))")).toEqual([{ type: "text", text: "[click](javascript:alert(1))" }]);
    expect(parseInline("[x](data:text/html,hi)")).toEqual([{ type: "text", text: "[x](data:text/html,hi)" }]);
  });
});

describe("safeHref", () => {
  it("allows http, https and mailto only", () => {
    expect(safeHref("https://help.example/x?y=1")).toBe("https://help.example/x?y=1");
    expect(safeHref("mailto:support@acme.example")).toBe("mailto:support@acme.example");
    expect(safeHref("JAVASCRIPT:alert(1)")).toBeNull();
    expect(safeHref("/relative")).toBeNull();
  });
});
