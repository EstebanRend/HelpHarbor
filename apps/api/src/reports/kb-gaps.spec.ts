import { searchTerms } from "@helpharbor/contracts";
import { type GapSignal, gapTerms, groupKbGaps } from "./kb-gaps";

const signal = (text: string, ticket: string, number: number | null, minute: number, kind: GapSignal["kind"] = "no_coverage"): GapSignal => {
  return { kind, ticketId: ticket, ticketNumber: number, at: new Date(Date.UTC(2026, 11, 1, 9, minute)), terms: searchTerms(text) };
};

describe("KB gap grouping", () => {
  it("drops numbers and masked personal data from the terms", () => {
    expect(gapTerms(searchTerms("Order 48213 export fails, contact [email] or [phone] about v2 export"))).toEqual([
      "order",
      "export",
      "fail",
      "contact",
      "about",
    ]);
  });

  it("groups signals that share most of their terms and keeps unrelated topics apart", () => {
    const { groups, ungrouped } = groupKbGaps([
      signal("How do I export tickets to CSV?", "a", 11, 1),
      signal("Export of tickets as CSV file", "b", 12, 2),
      signal("Can I export my tickets to a CSV spreadsheet", "c", 13, 3, "unanswered"),
      signal("Export tickets CSV", "a", 11, 4),
      signal("Single sign-on with Okta SAML", "d", 14, 5),
      signal("SAML login through Okta keeps failing", "e", 15, 6),
      signal("Change the invoice currency", "f", 16, 7),
      signal("48213 [email]", "g", 17, 8),
    ]);
    expect(ungrouped).toBe(1);
    expect(groups.map((g) => ({ terms: g.terms.slice(0, 3), tickets: g.tickets, noCoverage: g.noCoverage, unanswered: g.unanswered, ticketNumbers: g.ticketNumbers }))).toEqual([
      { terms: ["export", "csv", "file"], tickets: 3, noCoverage: 3, unanswered: 1, ticketNumbers: [11, 13, 12] },
      { terms: ["okta", "saml", "single"], tickets: 2, noCoverage: 2, unanswered: 0, ticketNumbers: [15, 14] },
      { terms: ["change", "invoice", "currency"], tickets: 1, noCoverage: 1, unanswered: 0, ticketNumbers: [16] },
    ]);
    expect(groups[0]).toMatchObject({ firstSeenAt: "2026-12-01T09:01:00.000Z", lastSeenAt: "2026-12-01T09:04:00.000Z" });
  });

  it("needs two shared terms before joining a group, and three or half of the smaller set", () => {
    expect(groupKbGaps([signal("export tickets csv", "a", 1, 1), signal("export invoices pdf", "b", 2, 2)]).groups).toHaveLength(2);
    // Long texts: three shared terms are enough even though they are far from half.
    const long = groupKbGaps([
      signal("Okta SAML sign-on setup, how do we connect our directory and provision users", "a", 1, 1),
      signal("SAML with Okta keeps failing at sign-on after the certificate rotation last week", "b", 2, 2),
    ]);
    expect(long.groups).toHaveLength(1);
    // Two shared terms out of many are not.
    const loose = groupKbGaps([
      signal("Okta SAML sign-on setup, how do we connect our directory and provision users", "a", 1, 1),
      signal("Okta billing contact for SAML invoices and the annual renewal quote document", "b", 2, 2),
    ]);
    expect(loose.groups).toHaveLength(2);
  });

  it("is deterministic whatever order the signals arrive in", () => {
    const signals = [
      signal("export tickets csv", "a", 1, 1),
      signal("okta saml login", "b", 2, 2),
      signal("csv export of tickets", "c", 3, 3),
      signal("saml okta setup", "d", 4, 4),
    ];
    expect(groupKbGaps([...signals].reverse())).toEqual(groupKbGaps(signals));
  });

  it("leaves out ticket numbers it doesn't know and caps the sample at five", () => {
    const signals = Array.from({ length: 7 }, (_, i) => signal("refund annual plan", `t${i}`, i === 0 ? null : 100 + i, i));
    const [group] = groupKbGaps(signals).groups;
    expect(group).toMatchObject({ tickets: 7, ticketNumbers: [106, 105, 104, 103, 102] });
  });
});
