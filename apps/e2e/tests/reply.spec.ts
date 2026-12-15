import { randomUUID } from "node:crypto";
import { type Page, expect, test } from "@playwright/test";
import { DEMO, deliverInbound, signIn } from "./support";

const ACME_INBOX = "acme-cloud@inbound.helpharbor.example";

const messages = (page: Page) => page.getByRole("list", { name: "Messages, oldest first" });
const composerForm = (page: Page) => page.locator("form.composer");

/** A fresh Acme ticket from a customer only this test writes as. */
async function freshTicket(page: Page, customer: string): Promise<string> {
  const run = randomUUID().slice(0, 8);
  const delivered = await deliverInbound(page.request, {
    messageId: `<reply-e2e.${run}@mail.northwind.example>`,
    from: { email: `${customer.toLowerCase().replace(/[^a-z]+/g, "") || "customer"}.${run}@northwind.example`, name: customer },
    to: ACME_INBOX,
    subject: `Invoice for October ${run}`,
    text: "Hello, where can I download the invoice for October?",
    sentAt: new Date().toISOString(),
  });
  expect(delivered.status).toBe(201);
  return delivered.body.ticketId ?? "";
}

test.describe("replying", () => {
  test("an agent fills a macro in for the ticket, reviews it and sends it with its status", async ({ page }) => {
    const ticketId = await freshTicket(page, "Priya Nair");
    await signIn(page, DEMO.pedro);
    await page.goto(`/console?view=all&ticket=${ticketId}`);

    await page.getByLabel("Macro", { exact: true }).selectOption({ label: "Invoice download steps" });
    await page.getByRole("button", { name: "Insert", exact: true }).click();
    const text = page.getByLabel("Reply to the customer");
    await expect(text).toHaveValue(/^Hi Priya,\n\nYou can download every invoice/);
    await expect(text).toHaveValue(/Pedro Lara\nAcme Cloud support$/);
    await expect(page.locator("#composer-status")).toHaveValue("pending_customer");

    await text.press("End");
    await text.pressSequentially("\nP.S. October's invoice is already there.");
    await page.getByRole("button", { name: "Send reply" }).click();
    await expect(composerForm(page).getByRole("status")).toHaveText("Reply sent.");

    const sent = messages(page).getByRole("article", { name: "Message from Pedro Lara" });
    await expect(sent).toContainText("Hi Priya,");
    await expect(sent).toContainText("October's invoice is already there.");
    await expect(page.locator("#prop-status")).toHaveValue("pending_customer");
    await expect(page.getByRole("list", { name: "History, oldest first" })).toContainText("changed status from New to Pending customer");
  });

  test("an internal macro turns the draft into a note; the customer's name is never re-read as a variable", async ({ page }) => {
    const ticketId = await freshTicket(page, "{{agent.name}}");
    await signIn(page, DEMO.luis);
    await page.goto(`/console?view=all&ticket=${ticketId}`);

    await page.getByLabel("Macro", { exact: true }).selectOption({ label: "Escalated to engineering (internal note)" });
    await page.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(page.getByRole("radio", { name: "Internal note" })).toBeChecked();
    await expect(page.locator("#composer-text")).toHaveValue(/replying to \{\{agent\.name\}\}\. — Luis$/);
    await expect(page.locator("#composer-status")).toHaveValue("on_hold");

    await page.getByRole("button", { name: "Add note" }).click();
    await expect(composerForm(page).getByRole("status")).toHaveText("Note added.");
    await expect(messages(page).getByRole("article", { name: "Internal note from Luis Ortega" })).toContainText("to engineering");
    await expect(page.locator("#prop-status")).toHaveValue("on_hold");
  });

  test("a reply written in a stale tab is refused, kept, and sent once the agent has seen the change", async ({ browser }) => {
    const pedro = await (await browser.newContext()).newPage();
    const ana = await (await browser.newContext()).newPage();
    const ticketId = await freshTicket(pedro, "Jonas Weber");
    await signIn(pedro, DEMO.pedro);
    await signIn(ana, DEMO.ana);
    await pedro.goto(`/console?view=all&ticket=${ticketId}`);
    await ana.goto(`/console?view=all&ticket=${ticketId}`);

    await ana.getByLabel("Reply to the customer").fill("Ana here: the invoice is under Billing.");
    await ana.getByRole("button", { name: "Send reply" }).click();
    await expect(composerForm(ana).getByRole("status")).toHaveText("Reply sent.");

    const draft = "Pedro here: I can resend it by email.";
    await pedro.getByLabel("Reply to the customer").fill(draft);
    await pedro.getByRole("button", { name: "Send reply" }).click();
    await expect(composerForm(pedro).getByRole("alert")).toContainText("1 new message arrived");
    await expect(pedro.getByLabel("Reply to the customer")).toHaveValue(draft);
    await expect(messages(pedro).getByRole("article", { name: "Message from Ana Gómez" })).toBeVisible();
    await expect(messages(pedro).getByRole("article", { name: "Message from Pedro Lara" })).toHaveCount(0);

    await pedro.getByRole("button", { name: "Send reply" }).click();
    await expect(composerForm(pedro).getByRole("status")).toHaveText("Reply sent.");
    await expect(messages(pedro).getByRole("article", { name: "Message from Pedro Lara" })).toHaveCount(1);
    await expect(messages(pedro).getByRole("article")).toHaveCount(3);
  });
});
