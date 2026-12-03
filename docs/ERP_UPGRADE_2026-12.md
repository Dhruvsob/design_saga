# ERP upgrade, December 2026: inventory, changes and roadmap

Owner direction (2026-12-03): upgrade every module, remove what is unnecessary, unwanted or unused, add what is missing and needed, and make each module proper, organized and easy to use. Order: basics first, then smart features, then unique features for an architecture practice. The brand palette is unchanged.

## How the inventory was taken

- **Screens:** every route in `frontend/src/App.js` (39 protected screens plus public pages), and the sidebar in `frontend/src/components/Layout.jsx` with `lib/navigation.js`. Every sidebar item has a route and a permission; no dead sidebar entries were found.
- **Code:** every component, page, context and lib file was checked for importers. Only the UI primitives listed below had none.
- **Packages:** every `dependencies` entry in `frontend/package.json` was checked for source references, then checked again after the dead primitives were removed. The Radix packages, `react-hook-form` and `next-themes` were used only by the removed files.
- **Backend:** every router is mounted in `backend/server.py`, and every `core/` module has an importer. No backend module is unreferenced.
- **Debug leftovers:** no `console.log`, `console.debug` or `debugger` in `frontend/src`. The backend `print()` calls are in CLI scripts under `backend/scripts/`, which is expected.
- **Existing coverage:** the Playwright suite in `frontend/e2e` (92 desktop tests in 21 files, including the 2 staff-document tests added in this batch). The smoke and accessibility specs render each of the main screens, including Team & Roles and Audit Log. No spec visits Library, Timesheets or Super Admin.

## Removed in this batch

- **39 unused UI primitives** in `frontend/src/components/ui/`. The app now imports six of them: alert-dialog, button, command, dialog, dropdown-menu and popover. Removed: accordion, alert, aspect-ratio, avatar, badge, breadcrumb, card, carousel, checkbox, collapsible, context-menu, drawer, form, hover-card, input, input-otp, label, menubar, navigation-menu, pagination, progress, radio-group, resizable, scroll-area, select, separator, sheet, skeleton, slider, sonner, switch, table, tabs, textarea, toast, toaster, toggle, toggle-group, tooltip.
- **29 unused npm dependencies** (72 lockfile entries with their transitive packages): `recharts`; 20 packages only the removed primitives used (`@radix-ui/react-accordion`, `-aspect-ratio`, `-avatar`, `-collapsible`, `-context-menu`, `-hover-card`, `-menubar`, `-navigation-menu`, `-progress`, `-radio-group`, `-scroll-area`, `-slider`, `-switch`, `-tabs`, `-toggle-group`, `-tooltip`, `embla-carousel-react`, `input-otp`, `react-resizable-panels`, `vaul`); and 8 more used only by the removed files (`@radix-ui/react-checkbox`, `-select`, `-separator`, `-toast`, `-toggle`, `-label`, `react-hook-form`, `next-themes`). The packages the kept primitives need (Radix dialog, dropdown-menu, popover, alert-dialog and slot, cmdk, lucide-react, sonner) are unchanged.

No business data, backend endpoint or screen was removed. No package version that remains changed.

## Security

- **Advisories cleared:** `react-router-dom` and `react-router` moved from 7.18.4 to 7.18.7, and `set-cookie-parser` from 2.7.2 to 2.7.3. The two high advisories that the CI gate checks (`npm audit --omit=dev --audit-level=high`) were GHSA-2rq8-3rm6-2w8f (denial of service during server-side rendering) and GHSA-qhgm-jj2j-75wj (prototype pollution in the vendored turbo-stream deserializer). The production frontend is a static build served by nginx, so server rendering is not used, but the fixed release is what ships now. `npm audit` reports 0 vulnerabilities for production dependencies.

## Kept on purpose (owner decision needed)

- **Emergent platform files:** `.emergent/` (cron scripts that call the Emergent API), `.gitconfig` (an Emergent identity), `test_result.md`, `test_reports/`, root `backend_test.py`. The deployed app does not use them, but the Emergent tooling might.
- **Root `tests/`:** four manual scripts that call `localhost:8001` directly. CI does not run them, and their coverage (recurring expenses, favourite accounts, commission statement PDF, bank reconciliation) is not in `backend/tests/`. Converting them to pytest would be the right fix.
- **UX audit branch `claude/ux-pass-20261202`:** 18 commits of accessibility labels, tap targets and empty states. It merges cleanly into this line. Not merged yet.
- **Documentation sprawl:** about 60 files under `docs/` plus several at the repo root, many of them dated "FINAL" reports. Consolidating them needs a decision.

## Findings that shaped the plan

- The main dashboard carries no money by owner decision (see the docstring of `dashboard_stats` in `backend/server.py`). Money alerts belong on the Accounting overview.
- Collections Due already lists payment milestones as planned receivables, so a generic "ready to bill" alert would duplicate it. Not built.
- Architecture-specific gaps with no existing code: RIBA stage tracking, unbilled-fee view, stage-gate readiness, professional registration tracking.

## Changes in this batch

### Staff document expiry (smart feature)

- Staff documents (certificates, registrations, licences) can carry an optional expiry date, set on the employee's Documents card. Blank means no expiry. The API rejects a date that is not a real `YYYY-MM-DD`.
- Each dated document shows its status on the card: Expired, Expires today, Expires in N days (within 60 days), or Valid.
- The dashboard Team card lists staff documents that are expired or expire within 60 days: the staff name, the document label and the expiry date. It never shows the file link. Only users with `employees.read` see it.
- A PATCH changes the expiry only when the request sends it. Sending a blank value clears it.
- Tests: 6 backend unit tests (`backend/tests/test_staff_document_expiry.py`), 13 frontend unit tests including the status rule (`frontend/src/lib/documents.js`), and a desktop E2E spec (`frontend/e2e/staff-documents.spec.mjs`, 2 tests).

## Verification (this batch)

- Backend unit suite, CI command (the 15 legacy live files excluded): 840 passed, 0 failed.
- Bandit with the CI flags (`-ll -ii`): no findings. Repository secret scan: passed.
- Frontend: ESLint with `--max-warnings=0` clean; JSX undefined-name check: 0; frontend unit tests: 13 passed; production build passes; `npm audit --omit=dev --audit-level=high`: 0 vulnerabilities.
- `npm ci --legacy-peer-deps --ignore-scripts --dry-run` (the Dockerfile and CI install) exits 0, so `package.json` and the lockfile are in sync. No install was performed locally.
- Full E2E suite, all three Playwright projects (desktop, laptop, mobile), against the production build served by `vite preview` on 127.0.0.1:5173, the same setup as the CI job: 165 passed, 110 skipped, 1 failed. The skips are checks that apply to one viewport only. The one failure was an HTTP 429 from the login rate limiter during a burst of logins in the harness; after a backend restart that test passed when rerun alone. Final tally: 166 passed, 0 failed, 110 skipped. The staff-documents spec passed on desktop (2 of 2).
- Screens checked on the local QA stack: the employee document card shows the expiry badge and date, and the dashboard section lists the staff name, label and date with no link.
- Not run in this batch: a Docker image build on this machine. The deploy builds the image on the VPS and rolls back automatically if its health check fails.
- Note for local runs: test against the built app, not the Vite dev server. The dev server injects an inline script that the production Content-Security-Policy blocks, so the production-header PDF tests fail and the accessibility sweep runs past its time budget. The first attempt at this batch's full run did exactly that (3 failures, all from the dev server).

## Roadmap (not started)

1. Milestones and phases: RIBA stage labels on the phase templates; a stage-gate checklist before a phase can be marked done.
2. Unbilled-fee view; professional registration tracking beyond documents.
3. Owner decisions above (Emergent files, root tests, UX audit branch, documentation consolidation).
4. E2E coverage for Library, Timesheets and Super Admin.
