// RIBA stages and stage gates (PRJ-01): a phase shows its RIBA stage, and it can be marked
// done only once every item on its stage-gate checklist is ticked.
import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { api, json, uid, authFile, openProjectTab } from "./helpers.mjs";

test.use({ storageState: authFile("admin") });

test.beforeEach(async ({ browserName }, testInfo) => {
  void browserName;
  test.skip(testInfo.project.name !== "desktop", "one layout is enough for the gate rules");
  for (const role of ["admin", "employee"]) await (await api(role)).dispose();
});

test("a phase shows its RIBA stage and cannot be marked done until its gate is ticked", async ({ page }) => {
  const ctx = await api("admin");
  const project = await json(ctx.post("/api/projects", { data: {
    name: `Gate QA ${uid()}`, budget: 300000, start_date: "2026-04-01", engagement_type: "consultancy",
  } }));
  await json(ctx.post(`/api/projects/${project.id}/phases/apply`, { data: { template: "consultancy" } }));
  const { phases } = await json(ctx.get(`/api/projects/${project.id}/phases`));
  const brief = phases[0];
  const concept = phases[1];
  expect(brief.riba_stage).toBe(1);
  expect(brief.gate_checklist.map((g) => g.label)).toEqual(["Client brief approved in writing", "Fee and scope agreed"]);

  // The server refuses a done phase while its gate is open, and names the open items.
  const refused = await ctx.patch(`/api/projects/${project.id}/phases/${brief.id}`, { data: { status: "done" } });
  expect(refused.status()).toBe(409);
  expect(await refused.text()).toContain("Client brief approved in writing");

  await page.goto(`/projects/${project.id}`);
  await openProjectTab(page, "Phases");
  await expect(page.getByTestId("phase-riba-0")).toContainText("RIBA 1 · Preparation and Briefing");
  const doneOption = page.getByTestId("phase-status-0").locator('option[value="done"]');
  await expect(doneOption).toBeDisabled();

  const gate = page.getByTestId(`gate-${brief.id}`);
  await gate.getByRole("button", { name: "Client brief approved in writing", exact: true }).click();
  await expect(gate.getByRole("button", { name: "Client brief approved in writing", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect(doneOption).toBeDisabled();
  await gate.getByRole("button", { name: "Fee and scope agreed", exact: true }).click();
  await expect(gate.getByRole("button", { name: "Fee and scope agreed", exact: true }))
    .toHaveAttribute("aria-pressed", "true");
  await expect(doneOption).toBeEnabled();

  await page.getByTestId("phase-status-0").selectOption("done");
  await expect.poll(async () => (await json(ctx.get(`/api/projects/${project.id}/phases`))).summary.done).toBe(1);

  // A checklist item added to a finished phase would reopen its gate: the server refuses it.
  const current = (await json(ctx.get(`/api/projects/${project.id}/phases`))).phases[0];
  const reopened = await ctx.patch(`/api/projects/${project.id}/phases/${brief.id}`, { data: {
    gate_checklist: [...current.gate_checklist, { label: "Client sign-off on scope" }],
  } });
  expect(reopened.status()).toBe(409);

  // A phase whose checklist was cleared can take the standard checklist for its stage,
  // and its RIBA stage can be changed from the phase card.
  await ctx.patch(`/api/projects/${project.id}/phases/${concept.id}`, { data: { gate_checklist: [] } });
  await page.reload();
  await openProjectTab(page, "Phases");
  await page.getByTestId(`gate-standard-${concept.id}`).click();
  await expect(page.getByTestId(`gate-${concept.id}`)).toContainText("Concept approved by the client in writing");
  await page.getByTestId("phase-riba-select-1").selectOption("4");
  await expect(page.getByTestId("phase-riba-1")).toContainText("RIBA 4 · Technical Design");

  const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa"]).include('[data-testid="phase-plan"]').analyze();
  expect(axe.violations.map((v) => v.id)).toEqual([]);
  await ctx.dispose();
});
