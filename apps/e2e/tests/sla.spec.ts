import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { DEMO, deliverInbound, signIn } from "./support";

const GLOBEX_INBOX = "globex-hosting@inbound.helpharbor.example";

test.describe("SLA in the console", () => {
  test("a new email gets SLA badges; waiting on the customer pauses them", async ({ page, request }) => {
    const id = randomUUID().slice(0, 8);
    const subject = `Disk almost full ${id}`;
    const delivered = await deliverInbound(request, {
      messageId: `<sla.${id}@mail.northwind.example>`,
      from: { email: "ivo.marsh@northwind.example", name: "Ivo Marsh" },
      to: GLOBEX_INBOX,
      subject,
      text: "The volume is at 97%.",
      sentAt: new Date().toISOString(),
    });
    expect(delivered.status).toBe(201);

    await signIn(page, DEMO.grace);
    await page.goto(`/console?view=all&ticket=${delivered.body.ticketId}`);
    const row = page.getByRole("list", { name: "All tickets" }).getByRole("link").filter({ hasText: subject });
    // Whether it is due or (outside business hours) already counting toward tomorrow, a running target is shown.
    await expect(row.locator(".sla")).toHaveText(/^Reply: (Due in|Overdue)/);

    const sla = page.getByRole("region", { name: "SLA" });
    await expect(sla.getByText("First response")).toBeVisible();
    await expect(sla.getByText("Resolution")).toBeVisible();
    await expect(sla).toContainText(/Normal policy v\d+ · business calendar v\d+/);

    const properties = page.getByRole("form", { name: "Ticket properties" });
    await properties.getByLabel("Status").selectOption("pending_customer");
    await properties.getByRole("button", { name: "Save changes" }).click();
    await expect(row.locator(".sla")).toHaveText(/^Reply: Paused · .+ left$/);
    await expect(sla.locator(".sla--paused")).toHaveCount(2);
  });
});

test.describe("SLA policies page", () => {
  // Both tests read and save the same workspace calendar.
  test.describe.configure({ mode: "serial" });

  test("an admin edits business hours with live checks and a due-time preview, and saves a new version", async ({ page }) => {
    await signIn(page, DEMO.grace);
    await page.getByRole("link", { name: "SLA policies" }).click();
    await expect(page).toHaveURL(/\/settings\/sla$/);
    await expect(page.getByRole("row")).not.toHaveCount(0);

    const heading = page.getByRole("heading", { name: /Business hours/ });
    const version = Number(/version (\d+)/.exec((await heading.textContent()) ?? "")?.[1]);
    const editor = page.getByRole("form", { name: "Business calendar" });
    const save = editor.getByRole("button", { name: "Save as new version" });

    await editor.getByLabel("Saturday").fill("9 to 12");
    await expect(editor.getByText("“9 to 12” is not a window like 09:00–17:00")).toBeVisible();
    await expect(save).toBeDisabled();
    await editor.getByLabel("Saturday").fill("12:00-09:00");
    await expect(editor.locator("#problems-sat")).toContainText("Window 1:");
    await editor.getByLabel("Saturday").fill("09:00-12:00");
    await expect(editor.locator(".field-problems")).toHaveCount(0);

    // Bogotá has no DST; Friday 16:30 + 60 business minutes on the demo hours → Saturday 09:30.
    const holiday = "2027-03-27";
    const holidays = editor.getByLabel(/Holidays/);
    const others = (await holidays.inputValue()).split(/\s+/).filter((d) => d && d !== holiday);
    await holidays.fill(others.join("\n"));
    await page.getByLabel(/A ticket arrives at/).fill("2027-03-26T16:30");
    const urgent = page.getByRole("region", { name: "Due-time preview" }).getByRole("row").filter({ hasText: "Urgent" });
    await expect(urgent.getByRole("cell").nth(1)).toContainText("Sat, 27 Mar 2027, 09:30");

    // A holiday on that Saturday moves it to Monday 08:30. A random far-future date makes every run a real change.
    const extra = new Date(Date.UTC(2040, 0, 1) + Math.floor(Math.random() * 3650) * 86_400_000).toISOString().slice(0, 10);
    await holidays.fill([...others, holiday, extra].join("\n"));
    await expect(urgent.getByRole("cell").nth(1)).toContainText("Mon, 29 Mar 2027, 08:30");

    await save.click();
    await expect(page.getByRole("status").filter({ hasText: `Saved as version ${version + 1}.` })).toBeVisible();
    await page.reload();
    await expect(heading).toContainText(`version ${version + 1}`);
  });

  test("leads see the page is for admins and have no link to it", async ({ page }) => {
    await signIn(page, DEMO.hugo);
    await expect(page.getByRole("link", { name: "SLA policies" })).toHaveCount(0);
    await page.goto("/settings/sla");
    await expect(page.getByText("Only workspace admins can change business hours and SLA policies.")).toBeVisible();
  });
});
