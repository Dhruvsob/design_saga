// Wave 8 functional E2E validation: tests Waves 5-7 real user workflows end-to-end
// (Personal .ics feed + VALARM + revoke, Bank Reconciliation Pro all-account JE +
// ignored guard + unignore + rematch + bulk reconcile, TaskDetail 404, RBAC checks).
import { test, expect, request } from "@playwright/test";
import { api, json, authFile, accounts, balanced, baseURL, today, uid } from "./helpers.mjs";

test.use({ storageState: authFile("admin") });

test.beforeEach(async ({ browserName }, testInfo) => {
  void browserName;
  test.skip(testInfo.project.name !== "desktop", "functional workflow runs once");
});

test("personal .ics calendar feed serves VALARM reminders and revokes cleanly", async ({ page }) => {
  const ctx = await api("admin");
  const title = `Wave8 Site Walk ${uid()}`;
  const day = today();
  const evt = await json(ctx.post("/api/calendar/events", {
    data: {
      title, kind: "meeting", date: day, start_time: "15:00", end_time: "16:00",
      visibility: "private", reminder_minutes: 30, location: "Ahmedabad Site",
    },
  }));

  await page.goto("/calendar", { waitUntil: "domcontentloaded" });
  await expect(page.getByTestId("ics-calendar-status")).toBeVisible();
  await page.getByTestId("ics-generate-btn").click();
  const urlInput = page.getByTestId("ics-feed-url");
  await expect(urlInput).toBeVisible();
  const feedUrl = await urlInput.inputValue();
  const path = new URL(feedUrl).pathname;

  // Fetch with a completely unauthenticated client — mimics Apple Watch / iPhone / Google Calendar.
  const anon = await request.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  const icsRes = await anon.get(path);
  expect(icsRes.status()).toBe(200);
  expect(icsRes.headers()["content-type"] || "").toContain("text/calendar");
  const body = await icsRes.text();
  expect(body).toContain("BEGIN:VCALENDAR");
  expect(body).toContain(title);
  expect(body).toContain("BEGIN:VALARM");
  expect(body).toContain("TRIGGER:-PT30M");

  // Revoke from the UI and confirm old token immediately returns 404.
  await page.getByTestId("ics-revoke-btn").click();
  await expect(page.getByTestId("confirm-dialog")).toBeVisible();
  await page.getByTestId("confirm-ok").click();
  await expect(page.getByTestId("ics-revoke-btn")).toBeHidden();
  const revokedRes = await anon.get(path);
  expect(revokedRes.status()).toBe(404);
  await anon.dispose();

  await ctx.delete(`/api/calendar/events/${evt.id}`);
  await ctx.dispose();
});

test("bank reconciliation pro: ignore guard, restore, all-account Create JE, rematch & bulk reconcile", async ({ page }) => {
  const ctx = await api("admin");
  const { bank, byName } = await accounts(ctx);
  expect(bank, "Primary bank account exists").toBeTruthy();

  const day = today();
  const marker = `W8-${uid()}`;
  const amtOut = 2345.5;
  const csv = [
    "Date,Description,Reference,Debit,Credit",
    `${day},Vendor Advance ${marker},UTR-${marker},${amtOut},`,
  ].join("\n");

  const upload = await ctx.post(`/api/bank-reconciliation/${bank.id}/upload`, {
    multipart: { file: { name: `wave8-${marker}.csv`, mimeType: "text/csv", buffer: Buffer.from(csv, "utf-8") } },
  });
  expect(upload.status()).toBe(200);
  const { batch_id: batchId } = await upload.json();

  const listed = await json(ctx.get(`/api/bank-reconciliation/${bank.id}/rows`));
  const row = listed.rows.find((r) => String(r.description || "").includes(marker));
  expect(row, "uploaded statement row exists").toBeTruthy();
  expect(row.status).toBe("unmatched");

  // Ignore -> create-je must refuse (409) -> unignore restores to unmatched.
  await json(ctx.post(`/api/bank-reconciliation/rows/${row.id}/ignore`));
  const anyAcc = byName("Office Expenses") || bank;
  const refused = await ctx.post(`/api/bank-reconciliation/rows/${row.id}/create-je`, {
    data: { counterpart_account_id: anyAcc.id, narration: "Should fail while ignored" },
  });
  expect(refused.status()).toBe(409);

  const restored = await json(ctx.post(`/api/bank-reconciliation/rows/${row.id}/unignore`));
  expect(restored.status).toBe("unmatched");

  // Open Bank Reconciliation UI and confirm search + optgroups (all account types) work.
  await page.goto("/accounting?tab=bank", { waitUntil: "domcontentloaded" });
  await page.getByTestId("bank-rec-search").fill(marker);
  await expect(page.getByTestId(`bank-row-${row.id}`)).toBeVisible();
  await expect(page.getByTestId("bank-rec-unmatched-totals")).toBeVisible();
  await page.getByTestId(`bank-create-${row.id}`).click();
  await expect(page.getByTestId("create-je-dialog")).toBeVisible();
  const groupLabels = await page.getByTestId("create-je-account").locator("optgroup").evaluateAll(
    (els) => els.map((e) => e.getAttribute("label")),
  );
  expect(groupLabels.some((l) => /Assets/i.test(l || ""))).toBe(true);
  expect(groupLabels.some((l) => /Liabilities/i.test(l || ""))).toBe(true);
  expect(groupLabels.some((l) => /Equity/i.test(l || ""))).toBe(true);
  await page.getByTestId("create-je-submit").click();
  await expect(page.getByTestId("create-je-dialog")).toBeHidden();

  // Verify JE created and balanced, then clean up test batch.
  const after = await json(ctx.get(`/api/bank-reconciliation/${bank.id}/rows`));
  const matched = after.rows.find((r) => r.id === row.id);
  expect(matched.status).toBe("matched");
  expect(matched.matched_journal_id).toBeTruthy();
  const je = await json(ctx.get(`/api/journal-entries/${matched.matched_journal_id}`));
  expect(balanced(je)).toBe(true);

  // Rematch + bulk reconcile-auto endpoints succeed cleanly.
  await json(ctx.post(`/api/bank-reconciliation/${bank.id}/rematch`));
  await json(ctx.post(`/api/bank-reconciliation/${bank.id}/reconcile-auto`));

  await ctx.delete(`/api/bank-reconciliation/batches/${batchId}?force=true`);
  await ctx.dispose();
});

test("TaskDetail shows 404 state for missing task IDs and Employee RBAC blocks admin endpoints", async ({ page }) => {
  await page.goto("/tasks/nonexistent-wave8-id", { waitUntil: "domcontentloaded" });
  await expect(page.getByText("Task not found.")).toBeVisible();

  const emp = await api("employee");
  for (const path of ["/api/audit-log", "/api/rbac/users", "/api/bank-reconciliation/summary", "/api/platform/orgs"]) {
    const res = await emp.get(path);
    expect(res.status(), `employee blocked from ${path}`).toBe(403);
  }
  await emp.dispose();

  const anon = await request.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
  for (const path of ["/api/calendar/ics/token", "/api/dashboard/stats"]) {
    const res = await anon.get(path);
    expect(res.status(), `unauthenticated blocked from ${path}`).toBe(401);
  }
  await anon.dispose();
});
