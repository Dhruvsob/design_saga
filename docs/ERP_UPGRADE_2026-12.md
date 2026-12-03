# ERP upgrade, December 2026: inventory, changes and roadmap

Owner direction (2026-12-03): upgrade every module, remove what is unnecessary, unwanted or unused, add what is missing and needed, and make each module proper, organized and easy to use. Order: basics first, then smart features, then unique features for an architecture practice. The brand palette is unchanged.

Batch 1 (staff document expiry, dead-code removal and dependency advisories) is described first. Batch 2 (RIBA stages and stage gates on project phases) follows it.

## How the inventory was taken

- **Screens:** every route in `frontend/src/App.js` (39 protected screens plus public pages), and the sidebar in `frontend/src/components/Layout.jsx` with `lib/navigation.js`. Every sidebar item has a route and a permission; no dead sidebar entries were found.
- **Code:** every component, page, context and lib file was checked for importers. Only the UI primitives listed below had none.
- **Packages:** every `dependencies` entry in `frontend/package.json` was checked for source references, then checked again after the dead primitives were removed. The Radix packages, `react-hook-form` and `next-themes` were used only by the removed files.
- **Backend:** every router is mounted in `backend/server.py`, and every `core/` module has an importer. No backend module is unreferenced.
- **Debug leftovers:** no `console.log`, `console.debug` or `debugger` in `frontend/src`. The backend `print()` calls are in CLI scripts under `backend/scripts/`, which is expected.
- **Existing coverage:** the Playwright suite in `frontend/e2e` (92 desktop tests in 21 files, including the 2 staff-document tests added in batch 1). The smoke and accessibility specs render each of the main screens, including Team & Roles and Audit Log. No spec visits Library, Timesheets or Super Admin.

## Removed in batch 1

- **39 unused UI primitives** in `frontend/src/components/ui/`. The app now imports six of them: alert-dialog, button, command, dialog, dropdown-menu and popover. Removed: accordion, alert, aspect-ratio, avatar, badge, breadcrumb, card, carousel, checkbox, collapsible, context-menu, drawer, form, hover-card, input, input-otp, label, menubar, navigation-menu, pagination, progress, radio-group, resizable, scroll-area, select, separator, sheet, skeleton, slider, sonner, switch, table, tabs, textarea, toast, toaster, toggle, toggle-group, tooltip.
- **29 unused npm dependencies** (72 lockfile entries with their transitive packages): `recharts`; 20 packages only the removed primitives used (`@radix-ui/react-accordion`, `-aspect-ratio`, `-avatar`, `-collapsible`, `-context-menu`, `-hover-card`, `-menubar`, `-navigation-menu`, `-progress`, `-radio-group`, `-scroll-area`, `-slider`, `-switch`, `-tabs`, `-toggle-group`, `-tooltip`, `embla-carousel-react`, `input-otp`, `react-resizable-panels`, `vaul`); and 8 more used only by the removed files (`@radix-ui/react-checkbox`, `-select`, `-separator`, `-toast`, `-toggle`, `-label`, `react-hook-form`, `next-themes`). The packages the kept primitives need (Radix dialog, dropdown-menu, popover, alert-dialog and slot, cmdk, lucide-react, sonner) are unchanged.

No business data, backend endpoint or screen was removed. No package version that remains changed.

## Security

- **Advisories cleared:** `react-router-dom` and `react-router` moved from 7.18.4 to 7.18.7, and `set-cookie-parser` from 2.7.2 to 2.7.3. The two high advisories that the CI gate checks (`npm audit --omit=dev --audit-level=high`) were GHSA-2rq8-3rm6-2w8f (denial of service during server-side rendering) and GHSA-qhgm-jj2j-75wj (prototype pollution in the vendored turbo-stream deserializer). The production frontend is a static build served by nginx, so server rendering is not used, but the fixed release is what ships now. `npm audit` reports 0 vulnerabilities for production dependencies.
- **Build-time advisory:** `cross-spawn` 7.0.6 (critical, GHSA-ghv9-86vm-4v8m) came in through `eslint`. It only ran at build time, and it was moved to 7.1.2 by a lockfile-only change.

## Kept on purpose (owner decision needed)

- **Emergent platform files:** `.emergent/` (cron scripts that call the Emergent API), `.gitconfig` (an Emergent identity), `test_result.md`, `test_reports/`, root `backend_test.py`. The deployed app does not use them, but the Emergent tooling might.
- **Root `tests/`:** four manual scripts that call `localhost:8001` directly. CI does not run them, and their coverage (recurring expenses, favourite accounts, commission statement PDF, bank reconciliation) is not in `backend/tests/`. Converting them to pytest would be the right fix.
- **UX audit branch `claude/ux-pass-20261202`:** 18 commits of accessibility labels, tap targets and empty states. It merges cleanly into this line. Not merged yet.
- **Documentation sprawl:** about 60 files under `docs/` plus several at the repo root, many of them dated "FINAL" reports. Consolidating them needs a decision.
- **RIBA mapping and gate wording (batch 2):** the stage for each template phase, and the two standard checklist items per stage, were chosen without owner input. See batch 2 below. Confirm them or send changes.

## Findings that shaped the plan

- The main dashboard carries no money by owner decision (see the docstring of `dashboard_stats` in `backend/server.py`). Money alerts belong on the Accounting overview.
- Collections Due already lists payment milestones as planned receivables, so a generic "ready to bill" alert would duplicate it. Not built.
- Architecture-specific gaps found at inventory time: RIBA stage tracking, unbilled-fee view, stage-gate readiness, professional registration tracking. RIBA stages and stage-gate readiness were built in batch 2, the unbilled-fee view in batch 4, and professional registration numbers in batch 6.

## Changes in batch 1

### Staff document expiry (smart feature)

- Staff documents (certificates, registrations, licences) can carry an optional expiry date, set on the employee's Documents card. Blank means no expiry. The API rejects a date that is not a real `YYYY-MM-DD`.
- Each dated document shows its status on the card: Expired, Expires today, Expires in N days (within 60 days), or Valid.
- The dashboard Team card lists staff documents that are expired or expire within 60 days: the staff name, the document label and the expiry date. It never shows the file link. Only users with `employees.read` see it.
- A PATCH changes the expiry only when the request sends it. Sending a blank value clears it.
- Tests: 6 backend unit tests (`backend/tests/test_staff_document_expiry.py`), 13 frontend unit tests including the status rule (`frontend/src/lib/documents.js`), and a desktop E2E spec (`frontend/e2e/staff-documents.spec.mjs`, 2 tests).

## Verification (batch 1)

- Backend unit suite, CI command (the 15 legacy live files excluded): 840 passed, 0 failed.
- Bandit with the CI flags (`-ll -ii`): no findings. Repository secret scan: passed.
- Frontend: ESLint with `--max-warnings=0` clean; JSX undefined-name check: 0; frontend unit tests: 13 passed; production build passes; `npm audit --omit=dev --audit-level=high`: 0 vulnerabilities.
- `npm ci --legacy-peer-deps --ignore-scripts --dry-run` (the Dockerfile and CI install) exits 0, so `package.json` and the lockfile are in sync. No install was performed locally.
- Full E2E suite, all three Playwright projects (desktop, laptop, mobile), against the production build served by `vite preview` on 127.0.0.1:5173, the same setup as the CI job: 165 passed, 110 skipped, 1 failed. The skips are checks that apply to one viewport only. The one failure was an HTTP 429 from the login rate limiter during a burst of logins in the harness; after a backend restart that test passed when rerun alone. Final tally: 166 passed, 0 failed, 110 skipped. The staff-documents spec passed on desktop (2 of 2).
- Screens checked on the local QA stack: the employee document card shows the expiry badge and date, and the dashboard section lists the staff name, label and date with no link.
- Not run in batch 1: a Docker image build on this machine. The deploy builds the image on the VPS and rolls back automatically if its health check fails.
- Note for local runs: test against the built app, not the Vite dev server. The dev server injects an inline script that the production Content-Security-Policy blocks, so the production-header PDF tests fail and the accessibility sweep runs past its time budget. The first attempt at batch 1's full run did exactly that (3 failures, all from the dev server).

## Batch 2: RIBA stages and stage gates on project phases

Roadmap item 1 from batch 1. A project phase now carries its RIBA Plan of Work 2020 stage, and it carries a stage-gate checklist that must be complete before the phase can be marked done.

### What changed

- **RIBA stage on each phase.** Every phase has a stage from the RIBA Plan of Work 2020: 0 Strategic Definition to 7 Use. The template phases are tagged as follows. The owner did not give a mapping, so these are my choices. The stage of any phase can be changed on its card.
  - Stage 1 Preparation and Briefing: Brief & requirements; Brief & site survey.
  - Stage 2 Concept Design: Concept design; Schematic design.
  - Stage 3 Spatial Coordination: Design development; Statutory approvals; Design & approvals.
  - Stage 4 Technical Design: Construction documentation; BOQ & quotation sign-off.
  - Stage 5 Manufacturing and Construction: Site supervision; Procurement; Site execution.
  - Stage 6 Handover: Handover & closeout; Snagging & handover.
- **Stage-gate checklist.** Each RIBA stage has a standard checklist: two items for stages 0 to 6, and one for stage 7 (Use). A new phase starts with the checklist for its stage. Items can be ticked, added and removed while the phase is open. Gate items are separate from deliverables, and deliverables still do not gate a phase.
- **The gate.** A phase cannot be marked done while any checklist item is unticked. The server refuses the change with HTTP 409 and names the open items, and the status control keeps Done disabled until the checklist is complete. A phase with no checklist items can be marked done at any time. Once a phase is done, adding an unticked item, or unticking one, is refused until the phase is moved out of Done.
- **Existing plans.** Plans created before this batch read as having no stage and no checklist. Nothing was migrated or backfilled. On a phase that has a stage and no checklist, "Add the standard checklist" gives it the list for its stage.
- **API.** `GET /api/riba-stages` returns the eight stages with their standard checklists (it needs `projects.read`). A phase PATCH accepts `riba_stage` (0 to 7, or null to clear) and `gate_checklist` (up to 20 items, each with a label and a done flag; send `[]` to clear). Phase summaries add `current_riba_stage` and `open_gate_items`. The audit entry for a phase update records `gate_items` when the phase is marked done.
- **Screens.** The Phases tab shows the RIBA stage on each phase card and in the template picker, offers a stage select on the phase edit row, and shows each phase's checklist under its deliverables. The summary line names the current RIBA stage and counts open gate items.

### Verification (batch 2)

- Backend unit suite, CI command (the 15 legacy live files excluded): 851 passed, 0 failed. The phase file has 21 tests, 11 of them new for this batch, including route-level enforcement of the gate.
- Bandit with the CI flags (`-ll -ii`): no issues identified. Repository secret scan (tracked files and git history): passed. `npm audit --omit=dev --audit-level=high`: 0 vulnerabilities.
- Frontend: ESLint with `--max-warnings=0` clean; JSX undefined-name check: 0; frontend unit tests: 14 passed, 0 failed (including the `gateSummary` rule); production build passes (vite, 13.5 s).
- Browser run against the production build on 127.0.0.1:5173 (the CI setup). The full run covered all three Playwright projects, 279 tests: 151 passed, 3 failed, 112 skipped (checks scoped to other viewports), 13 did not run. The three failures were resource problems on the test machine, not phase logic: Chromium could not start (`spawn UNKNOWN`), a page load hit `ERR_INSUFFICIENT_RESOURCES`, and an accessibility sweep waited 20 s for `main`. The 13 that did not run were the rest of the serial `collections.spec` block after its first test failed. Rerunning those three spec files on desktop gave 17 passed, 1 skipped (a phone-only check), 0 failed. The phases and stage-gates specs passed in the full run on desktop and mobile.
- Not run: a Docker image build on this machine. The deploy builds the image on the VPS, and the post-merge hook rolls back automatically if its health check fails.

## Batch 3: free email sender and personal reminders

Owner request (2026-12-04): a free email sender, and reminders by email to the particular person for payments, tasks, calendar items, meetings, and staff or project items.

### What changed

- **Free sender, no paid service.** Email goes out through an SMTP account the studio already has, for example a Gmail account with an app password. Nothing is sent until the owner sets these variables on the server:
  - `EMAIL_REMINDERS_ENABLED=true`, which switches sending on. It needs `SMTP_HOST` and `SMTP_FROM_EMAIL` as well.
  - `SMTP_PORT` (587 by default, or 465 with `SMTP_SECURITY=ssl`), `SMTP_SECURITY` (`starttls` by default, or `ssl`), `SMTP_USERNAME`, `SMTP_PASSWORD`, `SMTP_FROM_NAME` (default "Gamaa ERP") and `SMTP_TIMEOUT_SECONDS` (default 20).
  - `APP_BASE_URL` (the address used for links in emails), `REMINDER_DIGEST_HOUR_IST` (default 8) and `EMAIL_DAILY_LIMIT_PER_PERSON` (default 40).
  - With the switch off, nothing is queued and nothing is sent. The bell still shows every notification.
- **Who gets what.** A person only gets reminders about themselves. Each notification that is emailed goes to the person it was sent to, and only for the kinds on the allowlist `EMAIL_KINDS` in `backend/core/email_outbox.py`. That covers tasks (assigned, due, overdue), meetings, reminders, RFIs, collections, milestones, invoices, vendor bills, payroll due, leave and attendance decisions, client decisions, staff document expiry and account approval.
  - **Calendar:** an event reminder fires once, at the set time, for the creator, the attendees and the invited staff ("starting in N min", or "starting now" a few minutes after the start).
  - **Morning digest** at the digest hour, in business time: tasks due today or tomorrow, to the person they are assigned to; staff documents expiring within 30 days, reminded 30, 14, 7, 1 and 0 days before, then once a week after expiry.
- **Opt-out.** Each person can switch email off in the bell's notification settings ("Email me reminders"). Account approval and security notices always go out.
- **Test email.** "Send me a test email" sends one message to the signed-in person's own profile address. It is limited to 5 an hour and stays disabled until the server is configured.
- **Outbox and limits.** Every email is written to an outbox first, claimed atomically by the worker, retried up to 5 times, and capped at 40 a person a day. Each message carries `Auto-Submitted: auto-generated`, so automatic replies do not loop.
- **Schedulers** (`backend/server.py`): every 60 seconds, calendar reminders and the outbox; every 15 minutes, the daily digest.
- **Not built again.** The library link reader (`backend/core/product_import.py`) already imports a link with its image into the library, and meeting action items already become tasks (`backend/routes/meetings.py`). Both were checked against the existing code.

### Decisions for the owner

- Set the SMTP variables on the VPS and choose the sending account. A Gmail app password costs nothing. A studio mailbox on the studio's own domain is better for delivery.
- Confirm the digest hour (8:00 IST), the daily cap of 40 a person, and the staff document reminder days (30, 14, 7, 1 and 0, then weekly after expiry).
- Approve the production deploy. A production push needs the owner's OK each time.

### Verification (batch 3)

- Backend unit suite, CI command (the 15 legacy live files excluded), run serially with `-n 0`: 869 passed, 0 failed. `backend/tests/test_email_reminders.py` has 18 tests covering the disabled path, the daily cap, the rate limit, dedup, retry and the message headers.
- The access audit lists `send_test_email` as self-service: it emails only the caller's own profile address.
- Bandit with the CI flags (`-ll -ii`): no issues identified. Repository secret scan: passed.
- Frontend: ESLint with `--max-warnings=0` clean; JSX undefined-name check: 0; production build passes.
- Browser check on the local QA stack: the bell's notification settings show the EMAIL section. With no SMTP configured, the status line reads "Email is not set up on this server yet, so reminders stay in the bell", and the test-email button is disabled. No email was sent, because this environment has no SMTP account.
- Not done: a real email send, and deployment. Both wait for the owner's SMTP settings and approval.

## Batch 4: unbilled-fee view

Roadmap item 2 from the inventory: the fee a project has earned through completed phases but not yet invoiced, in one place.

### What changed

- **Accounting → Unbilled fees.** A new tab in the Overview group. For each project it shows the agreed fee, the fee earned through completed phases, the amount invoiced, what is still to invoice (or billed ahead), and a status. The largest amounts to invoice are listed first. Every amount is before GST, the same basis as the agreed fee.
- **Earned fee.** The agreed fee × the fee share of each phase marked Done. The two phase templates' shares add to 100%. Phases in progress or not started earn nothing yet.
- **Invoiced.** Issued invoices only: sent, overdue, partially paid and paid. Drafts, cancelled invoices and quotations are left out. Each invoice counts before GST: its subtotal, or total less tax when no subtotal was saved.
- **Statuses.**
  - To invoice: earned is more than invoiced.
  - Billed ahead: invoiced is more than earned.
  - Up to date: earned equals invoiced.
  - No phase plan: a fee is set but the project has no phases. Its invoices are still shown, with no earned figure.
  - Fee not set: no agreed fee, so no earned figure. The project value is never shown as the fee.
- **Totals** cover only the projects with a fee and a phase plan. The screen says how many projects are not counted yet.
- **Warning.** A row says so when its phase shares do not add to 100%, for example after a not-started phase was removed.
- **API.** `GET /api/accounting/unbilled-fees`, behind the accounting router's `finance.read` guard. The rows and totals come from `backend/core/unbilled_fees.py`, which does not touch the database.

### How it relates to Collections Due

Fee milestones created from a phase plan still appear in Collections Due, which tracks money received. This view measures the fee against invoices, so the two can differ when the milestone schedule and the phase plan disagree. No separate "ready to bill" alert was added, because Collections Due already lists those milestones.

### Verification (batch 4)

- Backend: `backend/tests/test_unbilled_fees.py`, 15 tests. They cover the earned share, percentage and lump-sum fee bases, the unset-fee rule, zero fees, invoices before GST, the sign of unbilled, phase-share gaps, sort order and totals, and the route's visibility and finance guard.
- Backend unit suite, CI command, run serially with `-n 0`: 884 passed, 0 failed.
- Bandit with the CI flags: no issues identified. Repository secret scan: passed.
- Frontend: ESLint with `--max-warnings=0` clean; JSX undefined-name check: 0; frontend unit tests: 17 passed, including 3 new ones for the wording helpers; production build passes.
- Browser check on the local QA stack, with a seeded tenant of four projects that cover every status: the screen showed earned ₹75,000, invoiced ₹70,000, to invoice ₹20,000 and billed ahead ₹15,000, with the note "2 projects are not counted yet". The draft and quotation invoices were not counted, and the project links open the project. Checked at desktop and mobile widths. The only console errors were 401s from the sign-in page, before login.
- Not done: a Playwright spec for this tab (checked by hand instead), and deployment.

### Decisions for the owner

- Confirm the status wording, in particular "Billed ahead".
- Confirm that invoices are counted before GST, and that overdue and partly paid invoices count as invoiced.

## Batch 5: profitability card never shows the project value as the fee

The project profitability card (Work → Time) showed the project value as the fee when a project had no agreed fee. `GET /api/projects/{id}/profitability` took its fee from `collection_basis`, which falls back to the project value. The owner's decision of 2026-12-03 keeps the project value as the basis for money rules when no fee is agreed, but a screen must never present it as the fee. This batch applies that rule to the card.

### What changed

- **Backend.** The endpoint takes its fee from `agreed_fee` in `backend/core/fees.py`. With no agreed fee, `fee`, `margin_on_fee`, `margin_on_fee_pct` and `fee_used_pct` are null. A zero fee is a real entry and stays 0. `collection_basis` and the accounting rules are unchanged.
- **Card.** With no agreed fee the Fee tile reads "Fee not set", the "Fee used by costs" bar is hidden, and a line says that no fee is agreed yet.

### Verification (batch 5)

- Backend: `backend/tests/test_timesheets.py`, where the profitability test now sets Villa's agreed fee explicitly, and a new test covers a project with no fee and one with a zero fee. Run with `test_fee_basis.py`, `test_money_in.py` and `test_unbilled_fees.py`: 36 passed.
- Backend unit suite, CI command (the 15 legacy live files excluded), run serially with `-n 0`, with the local MongoDB running: 885 passed, 0 failed. The first run had 2 failures, both in tests that need MongoDB, which was stopped at that moment. Both passed on rerun.
- Bandit with the CI flags: no issues identified. Repository secret scan: passed.
- Frontend: ESLint with `--max-warnings=0` clean; JSX undefined-name check: 0; frontend unit tests: 17 passed; production build passes.
- Browser check on the local QA stack. Shop QA (no fee, ₹9,00,000 budget) shows "Fee not set", the explanation line and no fee bar. Villa QA (agreed lump sum ₹10,00,000) still shows ₹10,00,000 and its fee bar.

## Batch 6: free features from the feature list

Owner request (2026-12-04): from a list of recommended features for an architecture and interior design ERP, build the ones that are needed or useful, using free tools only.

### What changed

- **Overdue tasks are escalated.** The daily scan raises a task that stays late:
  - From 3 days after its due date, to the manager of the task's project. When the project has no manager, or the manager is the person the task is assigned to, it goes to the admins (Admin and Director) instead.
  - From 7 days after its due date, to the admins and the project manager.
  - The assignees never get an escalation; they keep the daily overdue reminder. Each level is sent once per task and due date, so a new due date starts the ladder again.
  - A level is only sent in its first week (days 3 to 6, then days 7 to 13). Tasks that were already long overdue when this goes live do not flood the bell.
  - Escalations show in the bell as "Task escalation", under the Tasks notification setting. They are not emailed, because email reminders only go to the person they are about.
  - Code: `backend/core/task_escalation.py`, called from `run_scan` in `backend/routes/notifications.py`.
- **Fix: reminders for tasks assigned on the Tasks board.** The board saves assignees as employee ids. The daily overdue reminder and the morning "due today or tomorrow" reminder treated them as user ids, so people assigned from the board never got either reminder. Both now look up the employee's linked user, or a user with the same email, the way the "task assigned" notice already did (`task_assignee_user_ids` in `backend/core/access_control.py`, shared with `routes/tasks.py`). After the deploy, people assigned on the board start getting these reminders, and the overdue reminder reaches every assignee of a task, not only the first.
- **Professional registration numbers.** A staff document can carry a registration or licence number, for example a Council of Architecture number, up to 60 characters. It shows on the document card, next to the document in the dashboard's expiring-documents list, and in the expiry reminder ("Asha Rao · No. CA/2015/12345 · expires 11/12/2026"). Editing a document changes the number only when the request sends it; a blank value clears it. With the expiry dates and reminders from batches 1 and 3, this covers professional registration tracking (roadmap item 3).
- **Dictate a task.** The New task form has a microphone button in the title field. One spoken sentence fills the title, and also the due date and priority when it names them, for example "Send the BOQ to the client by Friday", "Site visit on 15th December", "next Monday", "in 3 days" or "urgent, fix the leak today". Dates are read day first, as written in India, and "next Friday" means the Friday of next week. A line under the field says what was heard and the date it read. Nothing is saved until Create task is pressed.
  - It uses the browser's own speech recognition, so it costs nothing. Chrome and Edge send the audio to their speech service, and the button's tooltip says so. Browsers without speech recognition, such as Firefox, show no button.
  - Code: `frontend/src/lib/dictation.js` (the sentence rules) and `frontend/src/components/VoiceInput.jsx` (the button).

### Not built, and why

- **Paid services:** SMS, the WhatsApp Business API, Razorpay payment links, paid Google Maps features and paid AI services. Left out until the owner wants paid tools.
- **Already in the ERP:** WhatsApp click-to-chat reminders, task dependencies and the timeline, Google Calendar sync, the client portal, global search, the audit log, roles and permissions, email reminders (batch 3) and staff document expiry (batch 1).
- **Google Meet links on calendar events:** free, but it changes the live Google Calendar sync, which cannot be tested here without a real Google account. Better built with the owner testing on their own account.
- **Desktop alerts:** the bell stops polling while the tab is hidden, which is exactly when a desktop alert would matter. They need background polling or web push, a larger change.
- **Later:** a daily site report, two-step sign-in, e-signature on client approvals, mood boards, webhooks and a duplicate-client check. Each is a larger piece of work.

### Verification (batch 6)

- Backend: `backend/tests/test_task_escalation.py`, 12 tests: the ladder and its windows, who gets each level, the passed-over manager, managers stored as user ids, agency tasks, no repeat through the real `emit`, the email allowlist, the assignee lookup, and the daily scan's hand-off. 4 more tests for registration numbers in `test_staff_document_expiry.py` and `test_employee_corrections.py`. Two existing tests (`test_tenant_lookup_scoping.py`, `test_meetings.py`) now patch `core.access_control`, where the assignee lookup moved.
- Backend unit suite, CI command (the 15 legacy live files excluded), run serially with `-n 0`, with the local MongoDB running: 901 passed, 0 failed. The first run had 1 failure: `test_meetings.py` patched the `db` import that `routes/tasks.py` no longer has. After the test was updated, the full rerun passed.
- Bandit with the CI flags: no medium or high issues. Repository secret scan: passed.
- Frontend: ESLint with `--max-warnings=0` clean; JSX undefined-name check: 0; frontend unit tests: 23 passed, 6 of them new for dictation; production build passes.
- Browser check on the local QA stack (production build):
  - A staff document saved with "  CA/2015/12345 " shows "Registration no. CA/2015/12345" and "Expires in 7 days". The dashboard lists "Asha Rao · COA registration · CA/2015/12345".
  - The test browser has no microphone, so a stand-in speech recogniser supplied the sentence "Issue tender drawings on 1st December 2026". It filled the title "Issue tender drawings" and the due date 01/12/2026, and the line under the field showed what was heard.
  - That task, assigned to Asha (an employee without a login, on no project), produced one escalation to the admin: "Task 3 days overdue · Issue tender drawings", shown in red in the bell. A second scan sent nothing.
  - At 375 px the microphone sits inside the title field. No new console errors.
- Not tested: real speech in Chrome or Edge, and the reminder fix against production data.

### Decisions for the owner

- Confirm the escalation days (3 and 7) and who receives each level, and say whether escalations should also be emailed.
- Approve the production deploy of batches 3 to 6.

## Roadmap

1. Done in batch 2: RIBA stage labels on the phase templates, and a stage-gate checklist before a phase can be marked done.
2. Done in batch 3, waiting for deployment: the email sender and personal reminders. No email is sent until the owner sets the SMTP variables.
3. Done in batch 4: the unbilled-fee view. Done in batch 6: professional registration numbers on staff documents.
4. Owner decisions above (Emergent files, root tests, UX audit branch, documentation consolidation, and the RIBA mapping and gate wording).
5. E2E coverage for Library, Timesheets and Super Admin.
6. Done in batch 5, waiting for deployment: the profitability card never shows the project value as the fee.
7. Done in batch 6, waiting for deployment: overdue task escalation, the reminder fix for tasks assigned on the board, registration numbers, and task dictation.
8. Free, for later: Google Meet links (with the owner testing on their own Google account), desktop alerts, a daily site report, two-step sign-in, e-signature on client approvals, mood boards, webhooks and a duplicate-client check.
