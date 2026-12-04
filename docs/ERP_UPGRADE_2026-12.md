# ERP upgrade, December 2026: inventory, changes and roadmap

Owner direction (2026-12-03): upgrade every module, remove what is unnecessary, unwanted or unused, add what is missing and needed, and make each module proper, organized and easy to use. Order: basics first, then smart features, then unique features for an architecture practice. The brand palette is unchanged.

Batch 1 (staff document expiry, dead-code removal and dependency advisories) is described first, then each later batch in order. Batch 8 (the owner's requests checked, duplicate warnings, signed-in devices and a Connections page) is the most recent.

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
- **UX audit branch `claude/ux-pass-20261202`:** 18 commits of accessibility labels, tap targets and empty states. Merged in batch 8.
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

## Batch 7: security review, crash-proofing and plain-language accounting

Owner request (2026-12-04): check the security of the frontend, backend and database the way a company's reviewers and testers would. Find bugs. Make sure the ERP never crashes. Make Accounting clear enough for anyone. Stop number boxes from filling in 0 over their hint text. Think like a real user. Use free tools only, and nothing that weakens security.

### Security review

The checklist was the OWASP Top 10 (2025 edition). All tests ran against the local QA stack, never against production.

- **Tenant isolation (black-box):** `backend/scripts/cross_tenant_probe.py` signs in as a second workspace and tries to read, change and link records of the first. It now also covers the modules built since the last run: meetings and their action items, RFIs, selections, advanced quotations, task follow-ups, lead notes, site visit photos and transmittal recipients. Result: 48 reads, 115 writes and 51 cross-workspace references tried, 0 got through.
- **Roles (black-box):** `backend/scripts/role_probe.py`, 153 of 153 checks passed. Each role can do what its permissions allow and nothing more.
- **Dependencies:** `pip-audit` on the production requirements and `npm audit --omit=dev`: no known vulnerabilities.
- **Code (white-box):** Bandit with the CI flags, the repository secret scan, and a review of the session cookie, the CSRF origin check, rate limits, security headers and email header cleaning. No place renders raw HTML from user input. The session cookie is HttpOnly and the app never reads it from script.
- **Remaining low risk, not changed:** the Library's "read product from a link" feature checks that the address is public before each request. A hostile domain could still switch its address between that check and the request (DNS rebinding). It needs a signed-in user, follows no redirects automatically, uses only ports 80 and 443, and caps size and type. Closing it fully needs connection pinning, a larger change.

### What changed

- **The server never shows a crash.** Any unexpected server error now returns a plain message with a short reference, for example "Something went wrong on our side, so this may not have been saved. Refresh and check before you try again. If it keeps happening, tell your admin the reference 1a2b3c4d." The full error is logged with the same reference; nothing internal reaches the screen. Code: `backend/core/http_security.py`.
- **A server restart no longer signs people out.** When the server did not answer, for example while it restarted during a deploy, the app sent people to the sign-in page. It now keeps the session and tries again for about 30 seconds. If the server is still unreachable it shows "The ERP isn't answering" with a Try again button. Code: `frontend/src/context/AuthContext.js` and `frontend/src/App.js`.
- **Number boxes start blank.** Amount, rate and quantity boxes showed a 0 over their hint text, and a box cleared with backspace jumped back to 0. They now start blank, show their hint, and save a blank box as 0. Fixed in the salary payment extras, purchase order lines (now with column headings), the quotation BOQ, vendor bills, payments, incentive receipts and commercial terms, and the vendor TDS rate. Scrolling the mouse wheel over a focused number box no longer changes the amount silently. Code: `frontend/src/lib/numbers.js`.
- **Bug fixed: Bank Charges counted as money held.** The default chart of accounts marked every account whose name starts with "Bank" as a bank, including the expense "Bank Charges". So the dashboard's Cash & Bank, the Cash Flow and Bank Reconciliation treated bank charges as money the studio holds. It could also be picked as the bank for a vendor incentive receipt or a statement import. Every workspace was affected. Fixed in three places:
  - the default chart;
  - one shared rule (`is_money_account` in `backend/core/finance.py`) that every report and payment screen now uses: only an asset account can hold money;
  - a startup repair that clears the wrong flag once, with an audit record (`backend/core/bank_flag_repair.py`).
  
  Balances, entries, names and codes are untouched. On the QA database the repair fixed 3 workspaces.
- **Accounting dashboard in plain words:**
  - The month figures say what they include ("Expenses this month: everything spent, salaries included"; "Salaries this month: already counted in expenses").
  - A new studio that sees ₹0 everywhere is told why, with an Add opening balance button that opens the form directly.
  - Sent invoices that are not in Collections Due can be added in one click, after a confirmation that says what will happen. Each is added for what is left of it, with its own due date, client and project. Nothing is posted to the accounts and no reminder is set. Two clicks at once cannot add an invoice twice. Endpoint: `POST /accounting/receivables/from-sent-invoices`.
- **No endless "Loading…" and no misleading empty lists.** When a section of Accounting cannot load, it says so with Try again. Before, it showed "Loading…" forever, or "No income entries yet" as if nothing had been recorded. A CSV download that fails now says so instead of doing nothing.
- **Health check rewritten.**
  - It compared the books with a pre-migration calculation that counted only milestone payments. So it showed a red "REVIEW" whenever money came in any other way, and called itself "safe to retire legacy calc". That comparison is gone.
  - It now says "All clear" or "Needs a look" based on invoices marked paid with no payment recorded, and lists them with plain steps to fix them. The invoice number was blank because the report read a field invoices do not have; that is fixed.
  - Income with no client or project is listed as information, since bank interest has neither.
  - The tab is shown only to admins, who are the only ones allowed to open it.
- **Reports explained:** the Balance Sheet date reads 31/03/2027 like the rest of the app, with one line on what assets, liabilities and equity mean; "Net Income (period)" is now "Profit for the period". The Cash Flow explains operating, investing and financing in one line. Bank Reconciliation lists bank accounts before cash, so it no longer opens on Cash, and explains itself without "journal entries".

### Free tools considered

- **Resend:** its SMTP relay works with the batch 3 email sender by setting the SMTP variables. No code change.
- **Mailpit:** a free local mail catcher, useful to test reminder emails without sending real mail. It is a developer tool, not part of the ERP.
- **ntfy and Apprise (push alerts), n8n (automation), Documenso (e-signature), Nextcloud (files), Listmonk (newsletters), Cal.com (booking):** each is a separate service to host and keep updated. The VPS is shared with other apps, so each needs an owner decision first. Not installed.
- **Plane, OpenProject and OpenConstructionERP:** they would duplicate the ERP's own projects and tasks. Not used.
- **xeokit (BIM model viewer):** licensed AGPL-3.0, which has conditions for software offered to clients online. Needs an owner decision before any use.

### Gaps compared with architecture-practice software

Practice-management features that architecture firms expect, researched on vendor feature pages and checked against the code:

- **Already in the ERP:**
  - staff utilization (a card on the main dashboard);
  - fee milestones by amount or percent, with invoices linked to them;
  - a Handover & closeout phase with its own checklist.
- **Missing, none built in this batch:**
  - a lessons-learned record when a project closes;
  - win rate by lead source in the CRM;
  - sub-consultant costs passed through to the client with a markup.

### Verification (batch 7)

- Backend tests added: `test_unexpected_errors.py` (3: a read error and a write error get the plain message and reference with no internals, and normal errors pass through), `test_bank_flag.py` (3: the money-account rule, the reports that use it, and the seed, dashboard and startup repair against the test database), `test_plan_sent_invoices.py` (1: what is added and for how much, permissions, no journal, no leftover lock, audit, and nothing on a second click) and `test_health_check.py` (1: the invoice number and plain wording).
- Frontend tests added: number boxes, the mouse-wheel guard, and "server unreachable is not a sign-out". Frontend unit tests: 26 passed.
- Browser checks on the local QA stack (production build):
  - The dashboard shows the new wording, the opening balance hint and the one-click button, and Bank Charges is gone from the cash list. The confirmation dialog opened. It was cancelled, so the test invoices were not added; the backend test covers the add.
  - With the server stopped for about 25 seconds, a project page waited and then loaded by itself, with no sign-in page.
  - The Health check names invoice QA-UX-5. The Balance Sheet reads "AS ON 31/03/2027 · BALANCED ✓". Bank Reconciliation opens on Bank - Primary.
- Not tested: the "ERP isn't answering" screen itself (the server came back within the 30 seconds), and the startup repair against production data.

### Decisions for the owner

- Approve the production deploy of batches 3 to 7.
- One click on "Add to Collections Due" sets no reminder. Say if it should remind on each invoice's due date instead.
- Say whether any of the free self-hosted tools above should run on the shared VPS.

## Batch 8: the owner's requests checked, duplicate warnings, signed-in devices and a Connections page

Owner request (2026-12-04): check that every suggestion, idea and request the owner has given is built, take the best of them, leave nothing out, and continue with the remaining work. Free tools only, and nothing that weakens security.

### How the requests were checked

Each request from November and December was compared with the code. Nearly all were already built, and many are marked in the code with the date of the request. This batch builds the gaps that are free and need no owner decision:

- the UX branch that was still waiting to be merged;
- a warning before a client, vendor or lead is added twice;
- a bug: converting a lead from a returning client created a second client;
- a list of the devices where an account is signed in;
- one page that shows whether each free connection is working (the "Integration Hub" idea from the feature list);
- win rate by lead source, a gap found in batch 7.

What is still not built, and why, is listed at the end of this batch.

### What changed

- **UX pass merged.** The 18 commits of `claude/ux-pass-20261202` are in: accessible names on buttons and form fields, larger tap areas on phones, empty states that say what to do next, and Try again where a list fails to load. Two files overlapped with batch 7 (purchase orders and vendor detail). The batch 7 blank number boxes were kept, and the branch's field names were added to them. The only style change is a minimum height for checkbox rows on phones. No colour changed.
- **A warning before adding a client, vendor or lead twice.** Before a new one is saved, the app looks for a record that may be the same:
  - the same name, ignoring capitals, punctuation, "M/s", "Pvt Ltd", "&" or "and", and the dots in initials, so "K.P.R. Associates Pvt. Ltd." matches "KPR Associates";
  - the same phone number (its last 10 digits), email or GSTIN.

  If one is found, a dialog lists up to 5 records and what matched, for example "KPR Associates (archived): same phone number and name", with Add anyway and Go back. Archived clients and inactive vendors are included, so they can be restored instead of added again.
  - The server says only which fields matched. It never sends back a stored phone number or email, and the check is a POST so they never travel in a URL.
  - A vendor's phone, email and GSTIN are compared only for people allowed to see vendor contacts. For everyone else only the name is compared.
  - A new lead is compared with open leads and, for people who can see clients, with clients. A won, lost or converted lead is a closed enquiry, so a new enquiry from the same person is not flagged. When only a client matches, the dialog says "This may be a returning client".
  - If the check itself fails, saving goes ahead.
  - Code: `backend/core/duplicates.py`, `backend/routes/duplicates.py` (`POST /duplicates/check`), `frontend/src/lib/duplicates.js` and `frontend/src/lib/duplicateCheck.js`.
- **Bug fixed: a returning client's lead created a second client.** Converting a lead always created a new client, so a client who came back with a new project ended up with two client records and their history split between them. Now, when the lead matches an existing client, Convert asks "Is this an existing client?" and offers to put the new project under that client or to create a new one.
  - The server checks that the chosen client exists and is not archived. An archived client is refused with "This client is archived. Restore the client first, or convert the lead into a new client."
  - Using an existing client needs permission to see clients. Creating a new client still needs permission to add clients.
  - The audit record says whether an existing client was used.
  - Code: `convert_lead_to_project` in `backend/server.py` and `convert` in `frontend/src/pages/Leads.jsx`.
- **Signed-in devices.** The App Lock window (App PIN and security, in the sidebar) now lists where the account is signed in: the browser and system, for example "Chrome on Windows", when it signed in and when it was last active. This device comes first.
  - Any other device can be signed out, or all of them at once with "Sign out all other devices". Each sign-out is recorded in the Audit Log.
  - To show this, the server keeps each session's browser description (up to 300 characters) and when it was last used, updated at most every 5 minutes. It stores no IP addresses. If that update fails, the request still goes through.
  - The list identifies a session by a one-way fingerprint, never by its token.
  - Sessions that started before this update show "Unknown device" until they are next used.
  - Code: `backend/core/devices.py`, `_note_session_use` in `backend/core/deps.py`, the session endpoints in `backend/routes/auth.py` (`GET /auth/sessions`, `DELETE /auth/sessions/{id}` and `POST /auth/sessions/sign-out-others`) and `SignedInDevices` in `frontend/src/components/AppPinLock.jsx`.
- **Connections page.** Company Settings has a new Connections tab, for admins only. It shows in one place whether each free service the ERP relies on is working (Working, Needs a look or Not set up), and what to do if it is not:
  - **Email:** whether the sender is set up, reminder emails sent, waiting and not sent in the last 7 days, and how many people have an email address. "Send me a test email" tries the sender.
  - **Google Calendar:** people connected, people who must reconnect, changes waiting to sync, and the last sync. When Google's Testing mode is the likely reason connections stopped, it says so.
  - **WhatsApp:** how many clients and vendors have a phone number for the reminder buttons.
  - **Attendance map:** the office and project site locations that check-in uses.
  - **Automatic jobs:** the six background jobs (meeting and event reminders, reminder emails, daily task and document reminders, check-out reminders, due and overdue checks, and recurring expenses), each shown as On time, Late, Failing or Not run yet.
  - **Security:** how many people have an App PIN, and how many changes the Audit Log recorded in the last 30 days.

  The page shows counts and states only: no passwords, tokens, server names, email addresses or error text. Code: `backend/routes/connections.py` (`GET /system/connections`), `frontend/src/components/Connections.jsx` and `frontend/src/lib/connections.js`.
- **Win rate by lead source.** The CRM page has a Win rate by source panel above the board. Its headline gives the overall rate, for example "60% of closed leads won (3 won, 2 lost, 4 still open)". Opened, it lists each source with its leads, won, lost, still open and win rate. Win rate is won ÷ (won + lost), and a lead counts as won when it is marked Won or converted to a project. Leads without a source are grouped as "Not recorded". Code: `frontend/src/lib/leadStats.js`.

### Verification (batch 8)

- Backend tests added:
  - `test_duplicates.py`, 3 tests: how names, phone numbers and emails are compared; that a match says what matched and never the stored values; and the endpoint against the test database (workspaces kept apart, archived records, a returning client, closed leads not flagged, and the vendor and client permission rules).
  - `test_conversion_safety.py`, 3 more: a returning client's lead converts under the existing client with no second client, a missing client gives 404 and an archived one 409.
  - `test_devices.py`, 4 tests: device names; listing and signing out devices, which never touches another person's sessions or the device in use; the last-used time written at most every 5 minutes; and a failed write never blocking the request.
  - `test_connections.py`, 2 tests: late and failing jobs, and the page itself, for admins only and with no stored error text, server name, token or email address in the answer.
- The route-guard test lists the two new sign-out endpoints as reviewed: every query in them is limited to the caller's own sessions, like Sign out.
- Backend unit suite, CI command (the 15 legacy live files excluded), run serially with `-n 0`: 921 passed, 0 failed. The first run had 1 failure: the route-guard test flagged the two sign-out endpoints until they were reviewed and listed.
- Bandit with the CI flags: no medium or high issues. Repository secret scan: passed.
- Frontend: ESLint with `--max-warnings=0` clean; JSX undefined-name check: 0; frontend unit tests: 30 passed, 4 of them new (duplicate wording, device times, connection states and win rate); production build passes.
- Browser checks on the local QA stack (production build):
  - Connections showed "2 working · 2 need a look · 2 not set up", with every job On time.
  - A new client with an existing client's name opened the warning.
  - A new lead with an existing client's name showed "This may be a returning client", listing only that client and not their earlier, converted lead. Go back saved nothing.
  - Converting a lead under the existing client added the project "QA Client UX - Residential" to that client, and no second client was made. The win rate panel then showed 100%.
  - App Lock listed "Chrome on Windows", marked This device and Active now, first, then the older test sessions, each with Sign out.
  - The backend was restarted during the check. The open page waited, kept its session and then asked for the App PIN, as batch 7 intended.
- Not tested in the browser: the vendor warning (the same code as the client warning, covered by the backend test), signing out another device (covered by the backend test), and the test email (no email sender is set up locally).

### Not built, and why

- **Paid services:** the WhatsApp Business API, SMS, Razorpay payment links, paid Google Maps features and paid AI. Left out until the owner wants paid tools.
- **Separate services to host:** n8n, ntfy, Apprise, Documenso, Nextcloud, Listmonk and Cal.com. Each is another program to run and keep updated on the shared VPS, so each needs an owner decision. xeokit also needs one because of its AGPL licence.
- **Needs the owner to test:** Google Meet links on calendar events, because they change the live Google Calendar sync.
- **Larger pieces, for later:** desktop alerts, a daily site report, two-step sign-in, e-signature on client approvals, mood boards, webhooks, a lessons-learned record at project close, and sub-consultant costs passed through with a markup.
- **Testing and tidying:** E2E coverage for Library, Timesheets and Super Admin, and converting the four root test scripts to pytest.
- **Owner decisions still open:** the Emergent files, documentation consolidation, and the RIBA mapping and gate wording (see "Kept on purpose" above).

### Decisions for the owner

- The production deploy of batch 8 was approved and done on 2026-12-04.
- Batch 9 builds three of the larger pieces above: the daily site report, lessons learned, and vendor costs passed on to the client.

## Batch 9: daily site reports, lessons learned and vendor costs billed to the client

Owner request (2026-12-04): start batch 9. It builds three of the larger pieces from batch 8, all free and with no new service to host.

### What changed

- **Daily site report.** Projects have a new Daily reports tab in the Site group, after Site visits.
  - One report per project per day. It can be written for today or any of the last 90 days, but not for a future day.
  - A report records:
    - the weather;
    - who worked: trade, head count and contractor, up to 30 rows, with common trades suggested;
    - the work done, which is required;
    - materials received;
    - hold-ups, and whether work stopped that day;
    - visitors;
    - overall progress as a percentage;
    - the plan for the next day.
  - A strip of the last 7 days shows which days have a report and which had work stopped. A day without a report opens the form for that day.
  - Photos are not uploaded twice. A report shows up to 12 photos from that day's site visits on the project, only to people who may see those visits, the same rule as the Site visits list.
  - Sending the client an update:
    - **Copy update** copies a short update for the client. It has the work done, materials received, progress and the next step. Hold-ups, visitors and head counts stay inside the studio.
    - **WhatsApp** opens WhatsApp with the same text. It uses the client's number only for people who may see client details.
  - Who can do what:
    - Anyone who can add or update tasks, or update projects, writes reports (the same rule as raising a snag).
    - The author can change or delete their report for 7 days. A manager (projects.update) can do so at any time.
    - Each add, change and delete is in the Audit Log.
  - On a phone, the contractor box moves to its own line under the trade and head count. Escape closes the form.
  - Code: `backend/routes/site_reports.py`, `frontend/src/components/SiteReports.jsx` and `frontend/src/lib/siteReports.js`.
- **Lessons learned.** Projects have a new Lessons learned tab in the Overview group.
  - A lesson has four parts:
    - whether it went well or needs improving;
    - its area: design, client, cost and fees, schedule, site and execution, vendors, team or other;
    - what happened;
    - what to do next time.
  - The tab shows the project's lessons in two columns, To improve and Went well.
  - Below them are up to 8 lessons from earlier projects of the same type, only from projects the person can see.
  - A search box looks through the lessons of every project the person can see, for example "shutters".
  - At the last stage (Handover), a project with no lessons shows "At handover: note what went well and what to do differently" in Needs attention.
  - Who can do what:
    - Anyone who can add or update tasks, or update projects, records lessons.
    - Only the author or a manager can change or delete a lesson.
    - Each change is in the Audit Log.
  - Code: `backend/routes/lessons.py`, `frontend/src/components/ProjectLessons.jsx` and `frontend/src/lib/lessons.js`.
- **Vendor costs billed to the client.** The project's Invoices tab has a new Costs to bill the client panel above the invoice list, for people who can see vendor costs (finance.read).
  - The panel lists every received vendor bill on the project. For each one, the studio ticks whether the client pays it and adds a markup from 0 to 100%. The charge updates as the markup is typed.
  - What counts as the cost depends on GST:
    - When the studio has a GSTIN, the cost is the amount before GST, because the studio claims the GST back.
    - Without a GSTIN, the cost includes the GST paid.
    - TDS does not change the cost.
  - **Put N on a draft invoice** makes one draft invoice for the project's client, with one line per cost.
    - Each line reads, for example, "Reimbursable: Structural design for the mezzanine – Shah Structurals (bill SS/1)", priced at cost plus markup. The markup is not shown to the client.
    - The draft has no GST. Nothing is posted to the accounts until the invoice is sent, and the dialog asks the user to check GST and the due date first.
  - **A cost is billed once.**
    - A cost counts as billed while a line on a live invoice (not cancelled) carries it.
    - Removing that line, deleting the draft or cancelling the invoice puts the cost back in the list. Moving the invoice to another project keeps it billed.
    - A billed cost cannot be changed; the message names its invoice.
    - Making the invoice is locked per project, so a double click cannot bill a cost twice.
    - Editing the invoice on the Invoices page keeps the link on each line.
  - Needs attention on the project overview shows, for example, "₹7,080 of vendor costs to bill the client (1 bill)", with a Bill costs button.
  - Who can do what:
    - Marking costs needs finance.update.
    - Making the invoice needs finance.read and permission to create invoices.
    - Both are in the Audit Log.
  - Code: `backend/core/recoverable_costs.py`, `backend/routes/recoverable_costs.py`, the `vendor_bill_id` field on invoice lines in `backend/server.py`, `frontend/src/components/RecoverableCosts.jsx` and `frontend/src/lib/recoverableCosts.js`.
- **The project page keeps its place.** After a change in the Lessons or Costs panels, the project's figures are refreshed without the LOADING screen, so the page does not jump back to the top.
- **The project page cannot fail because of the new counts.** If the lessons count or the costs to bill cannot be read, the page opens without them and the problem is logged.

### Verification (batch 9)

- Backend tests added:
  - `test_site_reports.py`: one report a day, with that day's visit photos shown only to people who may see the visit. Covers the 7-day edit rule for the author, a manager editing at any time, and future and old dates refused.
  - `test_lessons.py`: lessons kept per project, shared with later projects of the same type but only from visible projects, searchable, and changed only by the author or a manager.
  - `test_recoverable_costs.py`, 3 tests: the cost before or with GST; a cost counted as billed only while a live invoice line carries it; and the whole flow against the test database. The flow covers the markup, one draft invoice, a second click refused, a billed cost locked, an invoice moved to another project, an edited draft keeping its link, a removed line or cancelled invoice freeing the cost, no empty link on ordinary invoices, a project with no client, and a reader who can see but not change.
- Backend unit suite, CI command (the 15 legacy live files excluded), run serially with `-n 0`: 926 passed, 0 failed.
  - The first run had 1 failure. The existing project detail test counts database queries, and the project page was counting the costs to bill with queries of its own. The page now reuses the bills and invoices it has already loaded, and the test passes unchanged.
- Bandit with the CI flags: no medium or high issues. Repository secret scan: passed.
- Frontend: ESLint with `--max-warnings=0` clean; JSX undefined-name check: 0; frontend unit tests: 34 passed, 4 of them new (client update wording, the 7-day strip and form, lessons, and markup and totals); production build passes.
- Browser checks on the local QA stack (production build), on a test project with two consultant bills:
  - Costs to bill listed both bills at ₹29,500 and ₹7,080, with GST included because the test studio has no GSTIN.
  - Ticking "client pays" and typing 10% showed ₹32,450. "Put 1 on a draft invoice" made draft INV-1001 for ₹32,450, with one Reimbursable line, no GST and the cost link. The bill then showed "On invoice INV-1001 (draft)", and the page kept its place.
  - The overview showed "₹7,080 of vendor costs to bill the client (1 bill)" after the second bill was marked.
  - Today's site report was saved with a crew row, a hold-up and "work stopped". The strip showed "Fri 4 · stopped" and "Thu 3 ✓". The WhatsApp text for the earlier report had the work, materials, progress and next step, and no hold-up, visitor or head count.
  - A lesson was recorded under Vendors and found by searching "adhesive".
  - On a phone-sized screen the reports had no sideways scroll. The crew row was cramped there, so the contractor box was moved to its own line. Escape closes the form.
  - Each add and change appeared in the Audit Log. The server logged no errors.
- Not tested in the browser: the Handover lessons nudge (covered by the frontend unit test), site visit photos on a report (covered by the backend test), and the costs panel with a GSTIN set.

### Decisions for the owner

- The production deploy of batch 9 was approved and done on 2026-12-04 (10cc379, backup 20261204T125632Z). Afterwards:
  - the new screens' code was live;
  - every new route asked for sign-in;
  - all services were healthy;
  - the new indexes were created with no errors.

  Signed-in use on production was not tested.
- Whether a costs invoice should take a default GST rate instead of starting at no GST. It starts at no GST now, so nothing is charged that the studio has not checked.

## Batch 10: two-step sign-in and desktop alerts

Two free features from roadmap item 8. Both use only what browsers and phones already have: no paid service and no new package.

### What changed

- **Two-step sign-in with an authenticator app.**
  - Anyone can turn it on for themselves under Security (the shield next to their name; the dialog was called App Lock and now holds the App PIN, two-step sign-in and signed-in devices).
  - It works with Google Authenticator, Microsoft Authenticator and other free apps. These use the open standard for time-based codes (RFC 6238): a new 6-digit code every 30 seconds.
  - Setting it up:
    1. The person types their password again. Google-only accounts must have signed in within the last 10 minutes instead.
    2. The dialog shows a setup key to type into the app, with a Copy button, and a link that adds it to the app in one tap on the phone.
    3. The person types the code the app shows. Nothing changes until that code is right, and the key expires after 10 minutes.
    4. Ten recovery codes are shown once, with Copy and Download. Done stays disabled until the person ticks that they saved them.
  - Signing in with it on:
    - After the right password (or Google), the sign-in page asks for the code. Six digits sign in on their own.
    - "Lost your phone? Use a recovery code" takes a recovery code. Each one works once, and the person is told how many are left.
    - The page also says what to do with neither: ask the studio administrator to reset two-step sign-in.
    - No session exists until the code is right. The step expires after 5 minutes and allows 5 wrong codes; then the password is asked again.
    - Wrong codes also count towards a lockout per person (5 in 15 minutes), which the admin's Unlock clears.
    - Each code can be used once.
  - Security notices in the bell, which cannot be turned off:
    - two-step sign-in turned on or off;
    - a recovery code used, with the number left;
    - an admin reset;
    - "Someone entered your password correctly but then typed wrong two-step codes". This one asks the person to change their password.
    - Each notice opens the Security dialog.
  - Turning it off needs the password and a current code. New recovery codes need a current code, and the old ones stop working.
  - Team & roles shows a "2-step on" mark. Admins have "Reset 2-step" for someone who lost their phone and recovery codes. It signs that person out everywhere, and they sign in with their password until they set it up again. Admins cannot reset their own.
  - An admin password reset does not turn two-step sign-in off; that is a separate, deliberate step.
  - The Connections page's Security card now shows how many people use two-step sign-in.
  - Support access cannot change anyone's two-step sign-in.
  - Every step is in the Audit Log: turned on, turned off, recovery codes, a sign-in that needed the code, a wrong code, and an admin reset.
  - What is stored:
    - the app key, encrypted with a key derived from the server's `AUDIT_HMAC_KEY`, so a copy of the database or a backup alone cannot make codes;
    - recovery codes as hashes only;
    - the sign-in step's value as a hash only.
    - These rows are removed when a user is deleted or a studio is purged.
  - Code: `backend/core/two_factor.py`, `backend/routes/two_factor.py`, `complete_login` in `backend/routes/auth.py`, the Google step in `create_session` (`backend/server.py`), `frontend/src/components/TwoStepSignIn.jsx`, `frontend/src/lib/twoStep.js`, and the code step in `frontend/src/pages/Login.jsx`.
- **Desktop alerts.**
  - In the bell's settings, "Pop up new notifications on this computer". It is saved per person on each computer, straight away.
  - While Gamaa is in another tab or minimised, new notifications pop up on the screen. Clicking one opens Gamaa at that notification's page.
  - While someone is looking at Gamaa nothing pops up, because the bell already shows it.
  - The first check on a computer only notes where things stand, so turning it on does not bring a burst of old alerts.
  - More than three at once become one summary alert.
  - Two open tabs do not both alert.
  - While the app is locked by the App PIN, the alert only says "3 new notifications. Unlock Gamaa to read them", with no titles. Checking for alerts does not count as activity, so it never keeps the app unlocked.
  - If the browser blocks alerts, the setting explains how to allow them. Phones usually cannot show alerts from a web page, and the setting says to use a computer.
  - It checks once a minute through the new `/notifications/alert-check`. It uses the browser's own Notification API, not a push service.
  - Code: `frontend/src/lib/desktopAlerts.js`, `frontend/src/components/DesktopAlerts.jsx` (mounted beside the lock screen so it keeps running while locked), and `alert_check` in `backend/routes/notifications.py`.
- **Small fixes found while checking.**
  - Escape now closes the Security dialog.
  - After a wrong code, the cursor goes back into the code box.
  - The "2-step on" and "approved" marks no longer wrap onto two lines in a narrow table.

### Verification (batch 10)

- Backend tests added in `test_two_factor.py`, 7 tests:
  - the published RFC 6238 test codes;
  - typing with spaces, and a phone clock 30 seconds out;
  - setup keys, links and recovery codes;
  - the key unreadable without the server key;
  - the whole password sign-in flow against the test database: setup, a code used once, a recovery code used once, 5 wrong codes, the lockout and Unlock, an expired step, new recovery codes, support access refused, the admin reset, and turning it off;
  - Google sign-in asking for the code before any session or cookie;
  - the alert check telling nothing while locked and never unlocking.
- Existing tests extended:
  - the purge test now expects the two-step rows and lockouts to go;
  - the password-reset test now expects the two-step lockout cleared;
  - the Connections test checks the new count.
- Backend unit suite, CI command (the 15 legacy live files excluded), run serially with `-n 0`: 933 passed, 0 failed.
  - The first run had 2 failures. Two tests with a stand-in database did not know about the new two-step rows. Both now expect them to be removed.
- Bandit with the CI flags: no medium or high issues. Repository secret scan: passed.
- Frontend: ESLint with `--max-warnings=0` clean; JSX undefined-name check: 0; frontend unit tests: 39 passed, 5 of them new (code typing, failure messages, alert planning, locked and burst alerts, and the per-person setting); production build passes.
- Browser checks on the local QA stack (production build), with a test designer and the QA admin:
  - Setting up: a wrong password was refused. The right one showed the key, and the code worked out from that key turned it on. Ten recovery codes were shown, and Done stayed disabled until "saved" was ticked. The dialog then showed "On since 04/12/2026 · 10 recovery codes left", and the bell had "Two-step sign-in is on".
  - Signing in: the password led to "Enter your code". A wrong code showed "That code is not right. 4 tries left." The right code signed in, then the App PIN screen came up as for any sign-in.
  - At phone size: "Lost your phone? Use a recovery code" took the code typed in capitals with a space and signed in. The bell said "9 recovery codes left". The Security dialog fit the phone width.
  - Team & roles showed "2-step on" and "Reset 2-step" on the designer's row only. The reset signed them out everywhere, removed the key, wrote the audit row and sent them the notice.
  - Alerts: the alert check returned the titles while unlocked, and only the count while locked, when the normal bell is refused. The bell's settings showed the Desktop alerts switch. The built-in test browser blocks page alerts, and the "allow Notifications" help appeared as designed.
- Not tested in the browser:
  - an alert actually popping up, because the test browser blocks them (the planning is covered by unit tests);
  - Google sign-in with the code step, which needs the real Google sign-in (covered by the backend test);
  - Turn off and New recovery codes from the dialog (covered by the backend flow test).

### Decisions for the owner

- The production deploy of batch 10 was approved and done on 2026-12-04 (6f861c1, backup 20261204T133347Z). No setting changes were needed. Afterwards:
  - the sign-in code step, the Security section, the alert switch and Reset 2-step were in the live code;
  - every new route asked for sign-in, and the code check refused an empty request;
  - all services were healthy, with no backend errors;
  - the new indexes were created.

  Signed-in use on production was not tested. Desktop alerts popping up still need a check on a real computer browser.
- **QR code for setup.** Phones can scan a QR code instead of typing the key. Drawing one needs a small free library, such as segno (pure Python, BSD licence). Adding a package was not allowed in this session, so the owner decides. Until then, people type the key or tap the one-tap link on the phone.
- **Require two-step sign-in for Admins?** Not built. It could be a studio setting that asks Admins and Directors to set it up at their next sign-in.
- **Keep `AUDIT_HMAC_KEY` unchanged.** Changing it on the server would make every saved authenticator key unreadable. People could still sign in with a recovery code or after an admin reset.

## Batch 11: health check, the QR code, an admin rule, and signed client approvals

The owner asked for everything added so far to be checked, for the open items to be finished, and for useful new features.

### Health check of everything added so far

The full browser suite (93 tests on desktop) and the bug sweep were run against the local stack.

- 84 tests passed. The other three were looked at one by one:
  - **Refund form (real bug, fixed).** If the form opened before the account lists loaded, "Paid from" and "Fee income" stayed blank, and saving failed with "Please fill out this field". The form now fills them in once the lists arrive. Four other forms had the same gap and got the same fix: owner withdrawal, paying an expense claim, a new loan, and a loan payment.
  - **Lead duplicate warning (test out of date).** The test still expected the wording from before batch 8. It now checks the current message.
  - **Vendor bill from a purchase order (a browser stall).** It passed when run again alone.
- **Bug sweep (one wording bug, fixed).** "bank_transfer" showed as raw text on Received payments and in the Daybook. It came from entry text written by the server ("Payment received via bank_transfer"). New entries now say "Payment received by bank transfer". Older entries are shown in plain words too, without changing the saved record. The payment-method picker on the Accounting form also showed raw codes; it now shows plain names.

### What changed

- **QR code for two-step setup.** Setup now shows a QR code to scan, with the typed key kept as a fallback. The QR code is drawn by a small encoder written for this ERP (`frontend/src/lib/qrcode.js`), so no new package was needed. It was checked in three ways:
  - against published reference values: the error-correction example, format and version bits, capacities, and alignment positions;
  - by reading back every size from 1 to 20 with a separate decoder, written from the standard without sharing the encoder's code;
  - by reading back the QR code from the live setup screen, which gave the account's exact authenticator link.
- **Ask every admin to use two-step sign-in.** A switch in Security, for admins only. Turning it on needs two-step on the account of the admin doing it. Admins without two-step see a reminder at the top of every page, with "Set it up now". Nobody is locked out. Turning it on tells the other admins in the bell. Every change is recorded in the Audit Log, and the Connections page shows whether the rule is on.
- **Signed client approvals.** In the client portal, approving a quotation, or a change that moves the cost, now asks the client to type their full name and tick "I agree that typing my name here is my signature…". The record keeps:
  - the typed name, time, contact, the consent wording and device;
  - the source address, as a hash only;
  - a fingerprint of exactly what was approved.

  The studio sees "Signed as … · Matches what was signed" on the project's Client approvals. If the request is edited afterwards, it shows "Changed after signing". The quotation PDF prints the typed name on the client signature line with "Signed online … Ref …", but only for the exact version and total that was signed. Drawings, documents, selections and changes with no cost stay one click. A new version sent to the client clears the old signature.

### Verification (batch 11)

- Backend: 937 passed (new tests for the admin rule, the signature rules and the signed PDF line). Bandit found nothing, and the secret scan passed.
- Frontend: lint passed with no warnings, the JSX check passed, the logic tests passed (42, including the QR reference values), and the build passed.
- Browser suite: the three earlier failures, plus the updated portal tests, passed when run again (6 of 6). The portal quotation test now:
  - checks that approving without the tick is refused;
  - signs with a changed name;
  - checks "Signed as …" in the client's record.
- Browser checks on the local stack:
  - the admin switch refused to turn on before the admin had two-step;
  - setup showed the QR code, which decoded to the account's link;
  - two-step turned on with a code worked out as an authenticator app would;
  - the switch then turned on;
  - the reminder banner appeared for an admin without two-step, and its button opened Security with the note;
  - the portal refused an approval without a name, then accepted a signed one;
  - the studio saw the signature line;
  - the signing form fitted a phone screen.
- Not checked in the browser:
  - a real phone scanning the QR code. The live QR code decoded correctly with the separate decoder, but no phone camera was available;
  - the signed quotation PDF as an image (covered by a backend test). Consultancy proposals use a different PDF and do not print the signature yet.

### Deploy (batch 11)

- The owner approved the production deploy, and it was done on 2026-12-04 (115ee6a, backup 20261204T184041Z). No setting changes were needed. Afterwards:
  - the live code had the QR code, the admin switch and reminder, the portal's "Sign and approve", and the studio's signature line;
  - the new admin-rule route asked for sign-in;
  - all services were healthy, with no backend errors;
  - the indexes were ensured.

  Signed-in use on production was not tested. The first real QR scan and the first signed client approval are worth a look.

## Roadmap

1. Done in batch 2: RIBA stage labels on the phase templates, and a stage-gate checklist before a phase can be marked done.
2. Done in batch 3, deployed on 2026-12-04: the email sender and personal reminders. No email is sent until the owner sets the SMTP variables.
3. Done in batch 4: the unbilled-fee view. Done in batch 6: professional registration numbers on staff documents.
4. Owner decisions above (Emergent files, root tests, documentation consolidation, and the RIBA mapping and gate wording).
5. E2E coverage for Library, Timesheets and Super Admin.
6. Done in batch 5, deployed on 2026-12-04: the profitability card never shows the project value as the fee.
7. Done in batch 6, deployed on 2026-12-04: overdue task escalation, the reminder fix for tasks assigned on the board, registration numbers, and task dictation.
8. Free, for later: Google Meet links (with the owner testing on their own Google account), mood boards and webhooks. Signed client approvals were done in batch 11. The duplicate check was done in batch 8, the daily site report in batch 9, and desktop alerts and two-step sign-in in batch 10.
9. Done in batch 7, deployed on 2026-12-04: the security review, plain server error messages, surviving a server restart, blank number boxes, the Bank Charges fix, and plain-language Accounting.
10. Practice-management gaps from batch 7: win rate by lead source was done in batch 8; the lessons-learned record and sub-consultant pass-through with markup were done in batch 9.
11. Done in batch 8, deployed on 2026-12-04: the UX pass, duplicate warnings, the returning-client fix on lead conversion, signed-in devices, the Connections page, and win rate by lead source.
12. Done in batch 9, deployed on 2026-12-04: daily site reports, lessons learned, and vendor costs billed to the client with a markup.
13. Done in batch 10, deployed on 2026-12-04: two-step sign-in with an authenticator app, and desktop alerts. The QR code for setup and the admin rule were added in batch 11, without a new package.
14. Done in batch 11, deployed on 2026-12-04: the health check and its fixes, the QR code, the admin two-step rule, and signed client approvals.
