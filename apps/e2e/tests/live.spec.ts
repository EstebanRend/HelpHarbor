import { randomUUID } from "node:crypto";
import { type Browser, type Page, expect, test } from "@playwright/test";
import { DEMO, deliverInbound, signIn } from "./support";

const ACME_INBOX = "acme-cloud@inbound.helpharbor.example";

const messages = (page: Page) => page.getByRole("list", { name: "Messages, oldest first" });
const composerForm = (page: Page) => page.locator("form.composer");
const liveStatus = (page: Page) => page.locator(".live-status");

async function inbound(page: Page, subject: string): Promise<string> {
  const run = randomUUID().slice(0, 8);
  const delivered = await deliverInbound(page.request, {
    messageId: `<live-e2e.${run}@mail.northwind.example>`,
    from: { email: `noor.${run}@northwind.example`, name: "Noor Haddad" },
    to: ACME_INBOX,
    subject,
    text: "The status page says everything is fine, but our dashboard is down.",
    sentAt: new Date().toISOString(),
  });
  expect(delivered.status).toBe(201);
  return delivered.body.ticketId ?? "";
}

/** A signed-in console in its own browser context (its own session cookie). */
async function consoleAs(browser: Browser, email: string, path: string): Promise<Page> {
  const page = await (await browser.newContext()).newPage();
  await signIn(page, email);
  await page.goto(path);
  await expect(liveStatus(page)).toHaveText("Live updates on");
  return page;
}

test.describe("live console", () => {
  test("a new ticket appears in an open queue without reloading", async ({ browser }) => {
    const page = await consoleAs(browser, DEMO.marta, "/console?view=all");
    // Any full navigation would drop this marker; a live refresh keeps it.
    await page.evaluate(() => Object.assign(window, { __stillHere: true }));

    const subject = `Dashboard down ${randomUUID().slice(0, 8)}`;
    await inbound(page, subject);
    await expect(page.getByRole("list", { name: "All tickets" })).toContainText(subject, { timeout: 10_000 });
    expect(await page.evaluate(() => (window as unknown as { __stillHere?: boolean }).__stillHere)).toBe(true);
    await page.context().close();
  });

  test("after a lost connection the queue catches up on what it missed", async ({ browser }) => {
    const page = await consoleAs(browser, DEMO.luis, "/console?view=all");
    await page.context().setOffline(true);
    await expect(liveStatus(page)).toHaveText("Live updates paused, reconnecting…", { timeout: 30_000 });

    // Published while the socket is away: nobody replays it to this tab.
    const subject = `Missed while offline ${randomUUID().slice(0, 8)}`;
    const other = await (await browser.newContext()).newPage();
    await inbound(other, subject);
    await other.context().close();

    await page.context().setOffline(false);
    await expect(liveStatus(page)).toHaveText("Live updates on", { timeout: 30_000 });
    await expect(page.getByRole("list", { name: "All tickets" })).toContainText(subject, { timeout: 10_000 });
    await page.context().close();
  });

  test("teammates see who is replying, and a stale draft is refused instead of crossing a reply", async ({ browser }) => {
    const seed = await (await browser.newContext()).newPage();
    const ticketId = await inbound(seed, `Collision check ${randomUUID().slice(0, 8)}`);
    await seed.context().close();
    const path = `/console?view=all&ticket=${ticketId}`;

    const marta = await consoleAs(browser, DEMO.marta, path);
    const luis = await consoleAs(browser, DEMO.luis, path);
    await expect(marta.locator(".presence")).toHaveText("Also viewing: Luis Ortega.");
    await expect(luis.locator(".presence")).toHaveText("Also viewing: Marta Ruiz.");

    // Marta starts a draft: Luis is warned.
    await marta.getByLabel("Reply to the customer").fill("Hi Noor, we are on it.");
    await expect(luis.locator(".presence__replying")).toHaveText(/^Marta Ruiz is replying to this ticket\./);

    // Luis answers anyway; Marta's conversation updates by itself and her draft stays.
    await luis.getByLabel("Reply to the customer").fill("Hi Noor, the dashboard is back.");
    await expect(marta.locator(".presence__replying")).toHaveText(/^Luis Ortega is replying/);
    await luis.getByRole("button", { name: "Send reply" }).click();
    await expect(composerForm(luis).getByRole("status")).toHaveText("Reply sent.");
    await expect(messages(marta).getByRole("article", { name: "Message from Luis Ortega" })).toBeVisible({ timeout: 10_000 });
    await expect(marta.getByLabel("Reply to the customer")).toHaveValue("Hi Noor, we are on it.");
    await expect(composerForm(marta)).toContainText("This ticket changed after you started writing.");
    await expect(marta.locator(".presence__replying")).toHaveCount(0);

    // Sending the draft written against the old version is refused, then goes through once she has seen the reply.
    await marta.getByRole("button", { name: "Send reply" }).click();
    await expect(composerForm(marta).locator(".form-error")).toBeVisible();
    await marta.getByRole("button", { name: "Send reply" }).click();
    await expect(composerForm(marta).getByRole("status")).toHaveText("Reply sent.");
    await expect(messages(luis).getByRole("article", { name: "Message from Marta Ruiz" })).toBeVisible({ timeout: 10_000 });
    await expect(luis.locator(".presence__replying")).toHaveCount(0);

    await marta.context().close();
    await luis.context().close();
  });
});
