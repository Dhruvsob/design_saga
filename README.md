# Design Saga / GAMAA Architecture ERP

A multi-tenant Architecture & Interior Design studio ERP built with **FastAPI**, **React 19 (Vite 8)**, and **PostgreSQL 17 + DocumentDB + FerretDB 2.7**.

It is designed to run cleanly for **Consultancy-only**, **Turnkey**, and **Hybrid** studios from a single codebase using workspace module entitlements.

## Key Modules

- **Core & Platform:** Multi-tenant workspaces (`org_id`), RBAC (`Team & Roles`), App PIN lock, audit chain (HMAC-signed), global search (`Cmd/Ctrl+K`), notification center, and Super Admin workspace lifecycle (create, export, purge).
- **Sales & CRM:** Leads, Clients, Quotations & Consultancy Proposals (with client-portal acceptance of exact versions), and one-shot atomic Lead/Quotation → Project conversion.
- **Projects & Delivery:** Project lifecycle stages, Phases & Milestones, Timeline, Tasks & Subtasks, Timesheets, Meetings, Drawings register (GFC vs review revisions, superseded watermarks), Transmittals, Room-wise Selections, Snags with photo evidence, Site Visits (geo-fenced), and **Studio Operations Hub** (`/operations`).
- **FF&E Schedule & Project Roadmap:** Project-level (`Projects → Work → FF&E`) and portfolio (`/ffe`) roadmap with hierarchical Areas → Sub-areas → Items → Sub-items, custom categories, Studio Library sync, SSRF-guarded URL extraction, product images, bi-directional Task creation/sync, live Client Portal view (internal costs/notes stripped server-side), and Internal / Site / Client PDF exports.
- **Vendors, Library & Procurement:** Vendor/Agency directory, Vendor Incentive/Commission ledger (kept enabled in Consultancy mode), Studio Product Library, and — for Turnkey/Hybrid workspaces — Purchase Orders, GRNs, Vendor Bills, and Vendor Payments.
- **Finance & Accounting:** Double-entry Chart of Accounts and Journal Entries, cash-basis default (accrual-capable), Invoices & PDFs with official studio stamp, Collections Due, Payment Reminders, Expenses & Receipts, Loans (kept as liabilities), Period Close/Lock, Bank Reconciliation, Daybook, Trial Balance, P&L, Balance Sheet, and Cash Flow.
- **People & HR:** Employees, geo-fenced Attendance & Live Map, Leave applications & policies, Holidays, Employee Advances, and Payroll with mid-month joining/leaving proration and payslips.
- **Client Portal:** Tokenized public portal (`/portal/:token`) with server-side privacy filtering, drawing/selection/quotation approvals, transmittal acknowledgements, and live FF&E schedule preview & PDF download.

## Business Modes (Consultancy vs Turnkey vs Hybrid)

| Capability | Consultancy | Hybrid / Turnkey |
|---|---|---|
| Projects, Tasks, Drawings, Selections, Snags, FF&E | Enabled | Enabled |
| Vendors & Agencies, Studio Library, Vendor Incentives/Commissions | Enabled | Enabled |
| Purchase Orders, GRNs (`purchase_orders` module) | Disabled (hidden in UI & API 403) | Enabled |
| Vendor Bills & Vendor Payments (`vendor_billing` module) | Disabled (hidden in UI & API 403) | Enabled |
| Accounting, Invoices, Expenses, HR, Payroll, Client Portal | Enabled | Enabled |

Entitlements are enforced both server-side (`require_module` / `for_org_id`) and in the React shell, navigation, global search, and command palette.

## Architecture

```text
Internet
  └─ Caddy (TLS 1.2+, HSTS, security headers)
       └─ web (Nginx, read-only container, static Vite build + /api proxy)
            └─ backend (FastAPI / Uvicorn, non-root, read-only container)
                 └─ ferretdb (FerretDB 2.7.0, internal network only)
                      └─ postgres (PostgreSQL 17 + DocumentDB 0.107.0)
```

- **Backend:** `backend/server.py` registers 38 FastAPI routers. Every business collection uses the tenant-scoped database proxy (`sdb` in `backend/core/scoped_db.py`) and is registered in `backend/core/tenant_registry.py` for complete tenant export and purge.
- **Frontend:** `frontend/src/App.js` (Vite + React Router + Tailwind CSS). Code-split pages, WCAG AA contrast, formula-injection-safe CSV exports (`frontend/src/lib/csv.js`), shared API error formatter (`frontend/src/lib/errors.js`).
- **Database & Compatibility:** Production uses PostgreSQL 17 + DocumentDB 0.107.0 + FerretDB 2.7.0; CI verifies both MongoDB 8.0 and FerretDB 2.7.0 + DocumentDB 0.107.0 compatibility.
- **Security Controls:** bcrypt password & PIN hashes, HttpOnly/Secure/SameSite=Lax session cookies, Origin/CSRF defense-in-depth, per-bucket rate limits, SSRF guards on outbound URL/media fetches, upload magic-byte/size/quota guards, log redaction, secret scanning, Bandit, `pip-audit`, `npm audit`, and Trivy container scans.

## Local Development

```bash
# Backend (Python 3.12)
cd backend
python -m venv .venv
source .venv/bin/activate   # or .venv\Scripts\Activate.ps1 on Windows
pip install -r requirements.production.txt pytest pytest-xdist
cp ../.env.example ../.env  # set local dev values; never commit .env
APP_ENV=development COOKIE_SECURE=false MONGO_URL=mongodb://127.0.0.1:27017 \
  DB_NAME=design_saga_dev PYTHONPATH=. python -m uvicorn server:app --reload --port 8001

# Frontend (Node 22)
cd frontend
npm ci --legacy-peer-deps --ignore-scripts
npm run dev
```

## Verification & CI

The Quality Gate workflow (`.github/workflows/quality.yml`) runs four jobs:

1. **`backend`:** Secret scan (full history), `pip-audit`, `bandit`, and pytest regression suites.
2. **`frontend`:** `npm audit --omit=dev`, ESLint (`--max-warnings=0`), JSX import checker, unit tests (`src/lib/frontend-logic.test.mjs`), and Vite production build.
3. **`container-security`:** Production Docker builds + Trivy HIGH/CRITICAL vulnerability scan.
4. **`e2e`:** Full-stack boot + Playwright E2E suite (including accessibility checks).

A separate manual/opt-in workflow (`.github/workflows/ffe-visual-qa.yml`) boots PostgreSQL 17 + DocumentDB 0.107.0 + FerretDB 2.7.0 to run end-to-end compatibility checks, browser screenshots, PDF audits, and client-portal privacy leak checks.

```bash
# Local frontend checks
cd frontend
npm test -- --max-warnings=0
node scripts/check-jsx-undef.mjs src
node --test src/lib/frontend-logic.test.mjs
npm run build
```

## Deployment & Operations

- Production deployment: see [DEPLOYMENT.md](DEPLOYMENT.md)
- Isolated staging kit (`staging.gamaa.in`): see [deploy/staging/STAGING_SETUP.md](deploy/staging/STAGING_SETUP.md)
- Module map & dependencies: see [docs/ARCHITECTURE_MODULE_MAP.md](docs/ARCHITECTURE_MODULE_MAP.md)
- Backup & recovery: see [docs/FINAL_BACKUP_AND_RECOVERY.md](docs/FINAL_BACKUP_AND_RECOVERY.md) and [docs/runbooks/DISASTER-RECOVERY.md](docs/runbooks/DISASTER-RECOVERY.md)
- Off-site backups & alerts: see [docs/runbooks/OFFSITE-BACKUP-AND-ALERTS.md](docs/runbooks/OFFSITE-BACKUP-AND-ALERTS.md)
- Security review: see [docs/SECURITY_REVIEW_2026-11-08.md](docs/SECURITY_REVIEW_2026-11-08.md)

> **Important:** Never deploy directly from a feature branch to `gamaa.in`, never run `docker compose down -v` on an environment holding real data, and never commit `.env` files or credentials.
