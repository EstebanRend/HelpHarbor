import { randomUUID } from "node:crypto";
import { type Page, expect, test } from "@playwright/test";
import { DEMO, deliverInbound, signIn } from "./support";

const TIDEWATER_INBOX = "tidewater-telecom@inbound.helpharbor.example";

interface Listed {
  id: string;
  number: number;
}

/** Ticket ids of a view, read with the page's session the same way the console does. */
async function listTickets(page: Page, view: string): Promise<Listed[]> {
  const res = await page.request.get(`/api/v1/tickets?view=${view}&limit=100`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { tickets: Listed[] }).tickets;
}

const messages = (page: Page) => page.getByRole("list", { name: "Messages, oldest first" }).getByRole("article");

test.describe("agent queue", () => {
  test("lists seeded tickets per view and pages through them", async ({ page }) => {
    await signIn(page, DEMO.kenji);
    await expect(page.getByText("Tickets for Tidewater Telecom")).toBeVisible();
    await expect(page.getByRole("link", { name: "Active", exact: true })).toHaveAttribute("aria-current", "page");

    await page.getByRole("navigation", { name: "Queue views" }).getByRole("link", { name: "All" }).click();
    await expect(page).toHaveURL(/\/console\?view=all$/);
    const list = page.getByRole("list", { name: "All tickets" });
    await expect(list.getByRole("listitem")).toHaveCount(25);
    const firstPage = await list.getByRole("link").first().textContent();

    await page.getByRole("link", { name: "Next page" }).click();
    await expect(page).toHaveURL(/view=all&cursor=/);
    await expect(list.getByRole("listitem")).toHaveCount(25);
    expect(await list.getByRole("link").first().textContent()).not.toBe(firstPage);

    await page.getByRole("link", { name: "First page" }).click();
    await expect(page).toHaveURL(/\/console\?view=all$/);
  });

  test("opens a ticket with its properties and keeps the queue position", async ({ page }) => {
    await signIn(page, DEMO.omar);
    await page.goto("/console?view=done");
    const row = page.getByRole("list", { name: "Done tickets" }).getByRole("link").first();
    const number = (await row.locator(".ticket-row__number").textContent()) ?? "";
    await row.click();

    await expect(page).toHaveURL(/view=done&ticket=[a-f0-9]{24}$/);
    await expect(row).toHaveAttribute("aria-current", "true");
    await expect(page.getByRole("heading", { level: 2, name: new RegExp(`^${number}`) })).toBeVisible();
    const properties = page.getByRole("complementary");
    await expect(properties.getByLabel("Status")).toHaveValue(/^(solved|closed)$/);
    await expect(properties.getByText("Times in America/New_York.")).toBeVisible();
    await expect(messages(page).first()).toContainText("From the customer");
  });

  test("marks internal notes and lets the agent read public and internal messages apart", async ({ page }) => {
    await signIn(page, DEMO.lena);
    let withNote: string | undefined;
    for (const ticket of await listTickets(page, "all")) {
      const res = await page.request.get(`/api/v1/tickets/${ticket.id}/messages`);
      const body = (await res.json()) as { messages: Array<{ kind: string }> };
      if (body.messages.some((m) => m.kind === "internal")) {
        withNote = ticket.id;
        break;
      }
    }
    expect(withNote, "the seed has tickets with internal notes").toBeDefined();

    await page.goto(`/console?view=all&ticket=${withNote}`);
    const notes = page.getByRole("article", { name: /^Internal note from / });
    await expect(notes.first()).toContainText("Internal note · only your team can see this");
    const total = await messages(page).count();
    const noteCount = await notes.count();

    await page.getByRole("link", { name: `Internal notes (${noteCount})` }).click();
    await expect(page).toHaveURL(/show=internal$/);
    await expect(messages(page)).toHaveCount(noteCount);

    await page.getByRole("link", { name: /^Public \(\d+\)$/ }).click();
    await expect(messages(page)).toHaveCount(total - noteCount);
    await expect(notes).toHaveCount(0);
  });

  test("does not open a ticket of another workspace, and switching clears the selection", async ({ page }) => {
    await signIn(page, DEMO.ana);
    const [acmeTicket] = await listTickets(page, "all");
    await page.goto(`/console?view=all&ticket=${acmeTicket!.id}`);
    await expect(page.getByRole("heading", { level: 2, name: new RegExp(`^#${acmeTicket!.number} `) })).toBeVisible();

    await page.getByLabel("Workspace").selectOption("globex-hosting");
    await expect(page).toHaveURL(/\/console$/);
    await expect(page.getByText("Tickets for Globex Hosting")).toBeVisible();

    await page.goto(`/console?view=all&ticket=${acmeTicket!.id}`);
    await expect(page.getByRole("alert").filter({ hasText: "does not exist in the current workspace" })).toBeVisible();
  });
});

test.describe("inbound email in the console", () => {
  const run = () => randomUUID().slice(0, 8);
  const sender = { email: "dana.pike@northwind.example", name: "Dana Pike" };

  test("a redelivered email shows up once", async ({ page, request }) => {
    const id = run();
    const email = {
      messageId: `<dup.${id}@mail.northwind.example>`,
      from: sender,
      to: TIDEWATER_INBOX,
      subject: `Router keeps rebooting ${id}`,
      text: "The router reboots every hour.",
      sentAt: new Date().toISOString(),
    };
    const first = await deliverInbound(request, email);
    expect(first.status).toBe(201);
    for (let i = 0; i < 2; i += 1) {
      const again = await deliverInbound(request, email);
      expect(again).toEqual({ status: 200, body: { ...first.body, status: "duplicate" } });
    }

    await signIn(page, DEMO.kenji);
    await page.goto(`/console?view=all&ticket=${first.body.ticketId}`);
    await expect(messages(page)).toHaveCount(1);
    await expect(page.getByRole("list", { name: "All tickets" }).getByText(email.subject)).toHaveCount(1);
  });

  test("an email with a bad signature never reaches the queue", async ({ page, request }) => {
    const subject = `Forged request ${run()}`;
    const res = await deliverInbound(
      request,
      { messageId: `<forged.${run()}@mail.northwind.example>`, from: sender, to: TIDEWATER_INBOX, subject, text: "x", sentAt: new Date().toISOString() },
      "not-the-webhook-secret",
    );
    expect(res.status).toBe(401);

    await signIn(page, DEMO.kenji);
    await page.goto("/console?view=all");
    await expect(page.getByRole("list", { name: "All tickets" })).toBeVisible();
    await expect(page.getByText(subject)).toHaveCount(0);
  });

  test("a reply that arrives before the message it answers is threaded and shown in writing order", async ({ page, request }) => {
    const id = run();
    const original = `<orig.${id}@mail.northwind.example>`;
    const now = Date.now();
    const reply = await deliverInbound(request, {
      messageId: `<reply.${id}@mail.northwind.example>`,
      inReplyTo: original,
      references: [original],
      from: sender,
      to: TIDEWATER_INBOX,
      subject: `Re: Slow line ${id}`,
      text: "Second message: it is slow again tonight.",
      sentAt: new Date(now - 5 * 60_000).toISOString(),
    });
    expect(reply.status).toBe(201);
    const first = await deliverInbound(request, {
      messageId: original,
      from: sender,
      to: TIDEWATER_INBOX,
      subject: `Slow line ${id}`,
      text: "First message: our line is slow.",
      sentAt: new Date(now - 10 * 60_000).toISOString(),
    });
    expect(first.status).toBe(201);
    expect(first.body.ticketId).toBe(reply.body.ticketId);

    await signIn(page, DEMO.kenji);
    await page.goto(`/console?view=all&ticket=${first.body.ticketId}`);
    await expect(messages(page)).toHaveCount(2);
    await expect(messages(page).nth(0)).toContainText("First message");
    await expect(messages(page).nth(1)).toContainText("Second message");
  });

  test("hostile HTML is shown as text and in a sandboxed, sanitized frame only", async ({ page, request }) => {
    const id = run();
    const res = await deliverInbound(request, {
      messageId: `<html.${id}@mail.northwind.example>`,
      from: sender,
      to: TIDEWATER_INBOX,
      subject: `Screenshot attached ${id}`,
      html:
        '<p>See <b>below</b>.</p><script>window.__pwned = 1</script><img src="x" onerror="window.__pwned = 2">' +
        '<a href="javascript:window.__pwned = 3">details</a><style>body{display:none}</style>',
      sentAt: new Date().toISOString(),
    });
    expect(res.status).toBe(201);

    await signIn(page, DEMO.kenji);
    await page.goto(`/console?view=all&ticket=${res.body.ticketId}`);
    const message = messages(page).first();
    await expect(message).toContainText("See below.");
    await expect(message).not.toContainText("__pwned");

    await message.getByText("Show formatted email").click();
    const frame = page.frameLocator("iframe[title^='Formatted email']");
    await expect(frame.locator("b")).toHaveText("below");
    await expect(frame.locator("body script, body img, body style")).toHaveCount(0);
    await expect(frame.locator("a")).not.toHaveAttribute("href", /javascript:/);
    await expect(page.locator("iframe[title^='Formatted email']")).toHaveAttribute("sandbox", "");
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBeUndefined();
  });
});
