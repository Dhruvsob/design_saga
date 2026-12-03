// Staff documents with an expiry date: the employee record shows it, and the dashboard
// lists what has expired or expires within 60 days (labels and dates only, never the link).
import { test, expect } from "@playwright/test";
import { api, json, uid, closeExtraContexts, authFile } from "./helpers.mjs";

test.use({ storageState: authFile("admin") });
test.afterEach(closeExtraContexts);

test.beforeEach(async ({ browserName }, testInfo) => {
  void browserName;
  test.skip(testInfo.project.name !== "desktop", "document expiry is viewport independent");
});

// The calendar date `days` from today on this machine: the same clock the employee page uses for "Expires in N days".
const isoIn = (days) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

test("the dashboard lists a staff document that expires soon, without its link", async () => {
  const ctx = await api("admin");
  const last = `QA${uid()}`;
  const emp = await json(ctx.post("/api/employees", { data: { first_name: "Meera", last_name: last } }));
  const label = `COA registration ${uid()}`;
  const url = "https://example.com/private/coa-certificate.pdf";
  const doc = await json(ctx.post(`/api/employees/${emp.id}/documents`, {
    data: { label, url, expires_on: isoIn(30) },
  }));
  expect(doc.expires_on).toBe(isoIn(30));

  const stats = await json(ctx.get("/api/dashboard/stats"));
  const row = stats.people.documents_expiring.find((r) => r.label === label);
  expect(row, "the expiring document is on the dashboard list").toBeTruthy();
  expect(row.expired).toBe(false);
  expect(row.employee_name).toContain(last);
  expect(JSON.stringify(stats.people)).not.toContain(url);

  // Clearing the expiry (blank) takes it off the list again.
  await json(ctx.patch(`/api/employees/${emp.id}/documents/${doc.id}`, {
    data: { label, url, expires_on: "" },
  }));
  const after = await json(ctx.get("/api/dashboard/stats"));
  expect(after.people.documents_expiring.find((r) => r.label === label)).toBeUndefined();
});

test("an expiry date is entered on the employee's document and shown on the card", async ({ page }) => {
  const ctx = await api("admin");
  const emp = await json(ctx.post("/api/employees", { data: { first_name: "Arjun", last_name: `QA${uid()}` } }));
  const label = `Licence ${uid()}`;

  await page.goto(`/employees/${emp.id}`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("emp-tab-Documents").click();
  const card = page.getByTestId("emp-tab-documents");
  await card.getByRole("button", { name: "Add", exact: true }).click();
  // Required fields carry a trailing " *" in their label, so the dialog fields are addressed by test id.
  await page.getByTestId("form-field-label").fill(label);
  await page.getByTestId("form-field-url").fill("https://example.com/licence.pdf");
  await page.getByTestId("form-field-expires_on").fill(isoIn(20));
  await page.getByTestId("confirm-ok").click();

  await expect(card.getByText(label)).toBeVisible();
  await expect(card.getByText("Expires in 20 days")).toBeVisible();

  await page.goto("/dashboard", { waitUntil: "domcontentloaded" });
  const soon = page.getByTestId("documents-expiring");
  await expect(soon).toContainText(label);
  await expect(soon).not.toContainText("example.com");
});
