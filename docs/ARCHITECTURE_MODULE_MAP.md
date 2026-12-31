# Architecture & Module Map

This document maps Design Saga / GAMAA ERP's backend routers, frontend routes,
tenant-scoped database collections, module entitlements, and key cross-module
dependencies.

## 1. Platform Topology

| Layer | Technology | Role |
|---|---|---|
| Edge / TLS | Caddy | Public `80`/`443`, automatic HTTPS, HSTS, header hardening |
| Web / API Proxy | Nginx + React 19 (Vite 8) | Read-only static SPA container, `/api/` reverse proxy (16 MiB cap), CSP headers |
| Backend API | FastAPI (Uvicorn, 1 worker) | Non-root, read-only container, 38 routers under `/api` |
| Wire Protocol | FerretDB 2.7.0 (hardened) | MongoDB-compatible wire adapter on internal network |
| Database | PostgreSQL 17 + DocumentDB 0.107.0 | Persistent storage, SCRAM-SHA-256 auth, daily `pg_dump` backups |
| File Storage | Local persistent volume (`data/files`) | Org-scoped blobs, magic-byte/MIME validation, SHA-256 backup manifest |

## 2. Core Middleware & Guards

- **Tenancy:** `backend/core/scoped_db.py` (`sdb`) injects `org_id` filter on every read/write/aggregate and rejects unsafe unscoped operations (`estimated_document_count`, `bulk_write`, `watch`, `drop`, etc.).
- **Tenant Lifecycle:** `backend/core/tenant_registry.py` lists every tenant-scoped collection (79 collections including `ffe_areas`, `ffe_categories`, `ffe_items`, `ffe_settings`) for export and purge; enforced by `backend/tests/test_tenant_export.py` and `test_tenant_cleanup.py`.
- **RBAC & Module Entitlements:** `backend/core/rbac.py` + `backend/core/deps.py` (`_MODULE_PATH_MAP` and `require_module`) + `backend/core/entitlements.py`. Consultancy workspaces disable `purchase_orders` and `vendor_billing` while retaining `vendors`, studio library, and vendor incentives/commissions.
- **HTTP Hardening:** `backend/core/http_security.py` provides request IDs, redacted JSON access logs, Origin/CSRF defense-in-depth, per-bucket rate limits (auth, PIN unlock, portal, search, AI, exports, uploads, FF&E outbound fetches), security headers, and export audit logging.

## 3. Module Inventory & Dependencies

| Module | Backend Router(s) | Frontend Route(s) | Primary Collections (`org_id`-scoped) | Module Flag | Consultancy | Turnkey | Key Dependencies |
|---|---|---|---|---|---|---|---|
| Auth, Session & App PIN | `routes/auth.py`, `server.py` | `/login`, `/invite/:token` | `users`, `user_sessions`, `user_app_locks`, `user_invites`, `login_attempts` | Core | On | On | Tenancy, RBAC, Audit |
| RBAC & Admin | `routes/organization.py`, `routes/audit.py`, `routes/master_data.py` | `/admin/rbac`, `/settings/company`, `/settings/audit` | `role_permissions`, `audit_log`, `master_data`, `counters` | Core | On | On | Company Stamp, PDF Brand |
| Platform / Super Admin | `routes/platform.py`, `routes/platform_billing.py`, `routes/contact.py` | `/super-admin`, `/` | `organizations`, `platform_plans`, `platform_invoices`, `platform_payments`, `contact_requests` | Platform | SuperAdmin | SuperAdmin | `tenant_registry` |
| CRM & Clients | `server.py`, `routes/money_in.py` | `/crm`, `/clients`, `/clients/:id` | `leads`, `clients` | `crm`, `clients` | On | On | Quotations, Projects |
| Quotations & Proposals | `server.py`, `routes/approvals.py` | `/quotations`, `/quotations/:id` | `quotations`, `quotations_adv` | `quotations` | On | On | Client Portal, Projects, PDF |
| Projects & Lifecycle | `server.py`, `routes/phases.py`, `routes/timeline.py` | `/projects`, `/projects/:id` | `projects`, `project_phases`, `milestones` | `projects` | On | On | Tasks, FF&E, Drawings, Finance |
| Tasks & Subtasks | `routes/tasks.py`, `routes/comments.py` | `/tasks`, `/tasks/:id` | `tasks`, `comments` | `tasks` | On | On | Projects, FF&E, Calendar, Notifications |
| Studio Operations Hub | `routes/operations.py` | `/operations` | reads `projects`, `snags`, `approvals`, `drawings` | `projects` | On | On | RBAC project visibility |
| Drawings & Transmittals | `routes/drawings.py`, `routes/transmittals.py` | `/projects/:id` (Design tab) | `drawings`, `transmittals`, `files`, `documents` | `projects` | On | On | File Storage, Client Portal, PDF |
| Selections & Approvals | `routes/selections.py`, `routes/approvals.py` | `/projects/:id` (Design/Client tabs) | `project_selections`, `approvals` | `projects` | On | On | Products, POs, Milestones, Portal |
| FF&E Schedule & Roadmap | `routes/ffe.py` | `/ffe`, `/projects/:id` (Work → FF&E) | `ffe_areas`, `ffe_categories`, `ffe_items`, `ffe_settings` | `projects` | On | On | Tasks, Vendors, Library, Portal, PDF, SSRF Guard |
| Snags & Site Visits | `routes/snags.py`, `routes/site_visits.py` | `/projects/:id` (Site tab), `/live-map` | `snags`, `site_visits` | `projects`, `attendance` | On | On | File Storage, Geo-fencing |
| Timesheets & Capacity | `routes/timesheets.py`, `routes/capacity.py` | `/timesheets` | `time_entries` | `projects` | On | On | Projects, Phases |
| Calendar & Google Sync | `routes/calendar.py`, `routes/google_calendar.py` | `/calendar` | `calendar_events`, `google_calendar_*` | Core | On | On | Tasks, Holidays, OAuth |
| Vendors & Incentives | `routes/vendors.py` (non-billing) | `/vendors`, `/vendors/:id` | `vendors`, `vendors_acc`, `vendor_commissions`, `commission_settlements`, `vendor_ratings` | `vendors` | On | On | Accounting (cash basis), PDF |
| Studio Product Library | `routes/products.py` | `/library` | `products`, `product_prices` | `vendors` | On | On | FF&E, Selections, File Storage |
| Purchase Orders & GRNs | `routes/purchase.py` | `/purchase-orders` | `purchase_orders`, `goods_receipts` | `purchase_orders` | **Off** | On | Vendors, Projects, Selections, PDF |
| Vendor Bills & Payments | `routes/vendors.py` (billing endpoints) | `/vendors/:id` (Bills/Payments/Ledger) | `vendor_bills`, `vendor_payments` | `vendor_billing` | **Off** | On | POs, Accounting, Period Lock |
| Invoices & Money In | `server.py`, `routes/money_in.py` | `/invoices`, `/invoices/reminders`, `/invoices/received` | `invoices`, `payment_reminders`, `reminder_alerts`, `collection_receivables`, `collection_receipts`, `payment_milestones` | `invoices`, `accounting` | On | On | Accounting, Stamp, PDF, Notifications |
| Accounting & Reports | `routes/accounting.py`, `routes/finance_extras.py`, `routes/period_close.py` | `/accounting` | `accounts`, `journal_entries`, `period_closes`, `period_exports`, `bank_statement_*` | `accounting` | On | On | Period Lock, PDF/CSV |
| Expenses & Receipts | `routes/expenses.py` | `/expenses` | `expenses`, `expense_policies`, `expense_receipts`, `recurring_expenses` | `expenses` | On | On | Accounting, File Storage |
| Loans | `routes/loans.py` | `/loans` | `loans` | `loans` | On | On | Accounting (liabilities) |
| HR, Attendance & Payroll | `routes/attendance.py`, `routes/holidays.py`, `routes/payroll.py`, `routes/employee_advances.py` | `/employees`, `/employees/:id`, `/attendance`, `/holidays`, `/payroll`, `/live-map` | `employees`, `attendance*`, `leave_*`, `holidays`, `payroll_runs`, `employee_advances` | `employees`, `attendance`, `payroll` | On | On | Accounting, PDF Payslips |
| Global Search & Notifications | `routes/search.py`, `routes/notifications.py` | Top bar (`Cmd+K`), Bell panel | `notifications`, `notification_preferences` | Core | On | On | Module entitlements filter |
| Client Portal | `server.py`, `routes/approvals.py`, `routes/ffe.py`, `routes/selections.py`, `routes/transmittals.py` | `/portal/:token` | `portal_access` + filtered reads | Core | On | On | Server-side redaction & PDF |

## 4. Background Jobs (Single-Worker FastAPI)

1. Notification scan
2. Check-out reminders (`core/checkout_reminders.py`)
3. Google Calendar sync & reconnect notices (`core/google_calendar.py`)
4. Collection reminders (`core/collection_reminders.py`)

Each job uses `job_locks` / `job_status` collections for single-execution safety.

## 5. Cross-Cutting Note on Accounting Cash Classification

The current `accounting.py` dashboard exposes **Total Cash & Bank Balance** (`cash_bank` + `cash_bank_by_account`). Separating **Own Business Cash**, **Third-Party Funds Held**, and **Available Business Funds** requires an explicit liability/custodial-account classification rule approved by the studio owner and accountant before modifying financial reporting.
