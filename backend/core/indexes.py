"""Mongo index setup — idempotent. Called at FastAPI startup.

All business collections are org-scoped, so every index starts with `org_id`
to make range queries fast. Additional compound indexes cover the most
common filters.
"""
from .db import db
from .helpers import iso_now, now_utc
from .tenancy import scoped_org_query

# (collection, index_keys, opts)
_INDEXES = [
    # Auth
    ("users",              [("user_id", 1)],
                            {"name": "user_id_unique", "unique": True}),
    ("users",              [("email", 1)], {"unique": True, "sparse": True}),
    ("users",              [("org_id", 1), ("role", 1)], {}),
    ("users",              [("employee_id", 1)], {"sparse": True}),
    ("user_sessions",      [("session_token", 1)], {"unique": True}),
    ("user_sessions",      [("user_id", 1)], {}),
    ("user_sessions",      [("expires_at", 1)], {"expireAfterSeconds": 0}),
    ("user_app_locks",     [("user_id", 1)],
                            {"name": "user_app_lock_unique", "unique": True}),
    ("user_two_factor",    [("user_id", 1)],
                            {"name": "user_two_factor_unique", "unique": True}),
    ("two_factor_challenges", [("challenge_hash", 1)],
                            {"name": "two_factor_challenge_unique", "unique": True}),
    ("two_factor_challenges", [("user_id", 1)], {}),
    ("two_factor_challenges", [("expires_at", 1)], {"expireAfterSeconds": 0}),
    ("user_invites",       [("token_hash", 1)],
                            {"name": "user_invite_token_unique", "unique": True}),
    ("user_invites",       [("expires_at", 1)], {"expireAfterSeconds": 0}),
    ("ai_usage",           [("org_id", 1), ("month", 1)],
                            {"name": "ai_usage_org_month_unique", "unique": True}),
    ("platform_plans",     [("key", 1)], {"name": "platform_plan_key_unique", "unique": True}),
    ("platform_invoices",  [("id", 1)], {"name": "platform_invoice_id_unique", "unique": True}),
    ("platform_invoices",  [("org_id", 1), ("issued_on", -1)], {}),
    ("platform_payments",  [("invoice_id", 1)], {}),
    ("platform_payments",  [("received_on", 1)], {}),
    ("time_entries",       [("org_id", 1), ("user_id", 1), ("week", 1)], {}),
    ("time_entries",       [("org_id", 1), ("project_id", 1), ("status", 1)], {}),
    ("time_entries",       [("org_id", 1), ("status", 1), ("week", -1)], {}),
    ("tasks",              [("org_id", 1), ("project_id", 1), ("due_date", 1)], {}),
    ("tasks",              [("org_id", 1), ("status", 1), ("due_date", 1)], {}),
    ("approvals",          [("org_id", 1), ("project_id", 1), ("status", 1)], {}),
    ("approvals",          [("org_id", 1), ("drawing_id", 1), ("status", 1)], {}),
    ("approvals",          [("org_id", 1), ("quotation_id", 1), ("status", 1)], {}),
    ("project_selections", [("org_id", 1), ("project_id", 1), ("room", 1)], {}),
    ("project_selections", [("org_id", 1), ("id", 1)], {"unique": True}),
    ("portal_access",      [("token_hash", 1)],
                            {"name": "portal_access_token_unique", "unique": True}),
    ("portal_access",      [("org_id", 1), ("project_id", 1)], {}),
    ("transmittals",       [("org_id", 1), ("project_id", 1), ("created_at", -1)], {}),
    ("products",           [("org_id", 1), ("status", 1), ("name", 1)], {}),
    ("products",           [("org_id", 1), ("category", 1)], {}),
    ("product_prices",     [("org_id", 1), ("product_id", 1), ("created_at", -1)], {}),
    ("login_attempts",     [("identifier", 1), ("at", -1)], {}),
    ("login_attempts",     [("ip_hash", 1), ("at", -1)], {}),
    ("login_attempts",     [("at", 1)], {"expireAfterSeconds": 86400}),
    # Tenancy
    ("organizations",      [("slug", 1)], {"unique": True}),
    ("organizations",      [("org_id", 1)], {"unique": True}),
    ("contact_requests",   [("created_at", -1), ("status", 1)], {}),
    ("counters",           [("org_id", 1), ("kind", 1)],
                            {"name": "counter_org_kind_unique", "unique": True}),
    # CRM
    ("leads",              [("org_id", 1), ("stage", 1)], {}),
    ("clients",            [("org_id", 1), ("name", 1)], {}),
    # Delivery
    ("projects",           [("org_id", 1), ("stage", 1)], {}),
    ("projects",           [("org_id", 1), ("client_id", 1)], {}),
    ("projects",           [("id", 1)], {}),
    ("projects",           [("share_token", 1)],
                            {"name": "project_share_token_unique", "unique": True,
                             "sparse": True}),
    ("tasks",              [("org_id", 1), ("project_id", 1), ("status", 1)], {}),
    ("tasks",              [("org_id", 1), ("assignee_id", 1)], {}),
    ("tasks",              [("reminder_date", 1)], {"sparse": True}),
    ("files",              [("org_id", 1), ("project_id", 1)], {}),
    ("milestones",         [("org_id", 1), ("project_id", 1)], {}),
    # Billing
    ("invoices",           [("org_id", 1), ("status", 1)], {}),
    ("invoices",           [("org_id", 1), ("client_id", 1)], {}),
    ("quotations_adv",     [("org_id", 1), ("status", 1)], {}),
    # Vendors
    ("vendors_acc",        [("org_id", 1), ("name", 1)], {}),
    ("vendors_acc",        [("org_id", 1), ("agency_type", 1)], {}),
    ("vendor_bills",       [("org_id", 1), ("vendor_id", 1), ("status", 1)], {}),
    ("vendor_bills",       [("org_id", 1), ("due_date", 1)], {}),
    ("vendor_bills",       [("org_id", 1), ("po_id", 1), ("status", 1)], {}),
    ("vendor_payments",    [("org_id", 1), ("vendor_id", 1)], {}),
    ("vendor_commissions", [("org_id", 1), ("vendor_id", 1), ("status", 1)], {}),
    ("vendor_commissions", [("org_id", 1), ("due_date", 1), ("status", 1)], {}),
    ("commission_settlements", [("request_key", 1)],
                            {"name": "commission_settlement_request_unique", "unique": True,
                             "sparse": True}),
    ("vendor_ratings",     [("org_id", 1), ("vendor_id", 1), ("created_at", -1)], {}),
    # People
    ("employees",          [("org_id", 1), ("employee_id", 1)],
                            {"name": "employees_org_employee_unique", "unique": True, "sparse": True}),
    ("employees",          [("org_id", 1), ("department", 1)], {}),
    ("attendance",         [("org_id", 1), ("employee_id", 1), ("date", 1)],
                            {"name": "attendance_org_employee_date_unique", "unique": True}),
    ("leave_applications", [("org_id", 1), ("employee_id", 1), ("status", 1)], {}),
    ("payroll_runs",       [("org_id", 1), ("employee_id", 1), ("year", -1), ("month", -1)], {}),
    ("payroll_runs",       [("period_key", 1)],
                            {"name": "payroll_period_key_unique_v2", "unique": True, "sparse": True}),
    # Accounting
    ("journal_entries",    [("org_id", 1), ("date", -1)], {}),
    ("journal_entries",    [("org_id", 1), ("source", 1), ("source_id", 1)], {}),
    ("journal_entries",    [("idempotency_key", 1)],
                            {"name": "journal_idempotency_unique", "unique": True, "sparse": True}),
    ("accounts",           [("id", 1)],
                            {"name": "account_id_unique", "unique": True}),
    ("accounts",           [("org_id", 1), ("type", 1)], {}),
    ("payment_milestones", [("org_id", 1), ("status", 1), ("due_date", 1)], {}),
    ("project_phases",     [("org_id", 1), ("project_id", 1), ("order", 1)], {}),
    ("employee_advances",  [("org_id", 1), ("employee_id", 1), ("status", 1)], {}),
    ("collection_receivables", [("org_id", 1), ("status", 1), ("due_date", 1)], {}),
    ("collection_receipts", [("request_key", 1)],
                            {"name": "collection_receipt_request_unique", "unique": True,
                             "sparse": True}),
    # Notifications
    ("notifications",      [("user_id", 1), ("read", 1), ("created_at", -1)], {}),
    ("notifications",      [("org_id", 1), ("kind", 1)], {}),
    ("notifications",      [("dedup_id", 1)],
                            {"name": "notification_dedup_unique", "unique": True,
                             "sparse": True}),
    ("notification_preferences", [("org_id", 1), ("user_id", 1)],
                            {"name": "notification_preferences_org_user_unique",
                             "unique": True}),
    ("chat_messages",      [("org_id", 1), ("project_id", 1), ("created_at", -1)], {}),
    ("ai_messages",        [("org_id", 1), ("user_id", 1), ("session_id", 1)], {}),
    ("google_calendar_connections", [("org_id", 1), ("user_id", 1)],
                            {"name": "google_calendar_org_user_unique", "unique": True}),
    ("google_calendar_connections", [("connected_email", 1)],
                            {"name": "google_calendar_email_unique", "unique": True,
                             "sparse": True}),
    ("google_oauth_states", [("state_hash", 1)],
                            {"name": "google_oauth_state_unique", "unique": True}),
    ("google_oauth_states", [("expires_at", 1)], {"expireAfterSeconds": 0}),
    ("google_calendar_sync_queue", [("sync_key", 1)],
                            {"name": "google_calendar_sync_unique", "unique": True}),
    ("google_calendar_sync_queue", [("status", 1), ("next_attempt_at", 1)], {}),
    ("google_calendar_sync_queue", [("org_id", 1), ("user_id", 1), ("status", 1)], {}),
    ("google_calendar_synced_events",
                            [("org_id", 1), ("user_id", 1), ("source_type", 1), ("source_id", 1)],
                            {"name": "google_calendar_synced_event_unique", "unique": True}),
    # NEW modules
    ("loans",              [("org_id", 1), ("status", 1)], {}),
    ("loans",              [("org_id", 1), ("next_due_date", 1)], {}),
    ("loans",              [("request_key", 1)],
                            {"name": "loan_request_unique", "unique": True, "sparse": True}),
    ("audit_log",          [("org_id", 1), ("at", -1)], {}),
    ("audit_log",          [("actor_id", 1), ("at", -1)], {}),
    ("audit_log",          [("chain", 1), ("seq", 1)], {}),
    ("audit_log",          [("org_id", 1), ("target_type", 1), ("target", 1)], {}),
    ("audit_chain",        [("chain", 1)], {"name": "audit_chain_unique", "unique": True}),
    ("job_locks",          [("name", 1)], {"name": "job_lock_name_unique", "unique": True}),
    ("job_status",         [("name", 1)], {"name": "job_status_name_unique", "unique": True}),
    ("expenses",           [("request_key", 1)],
                            {"name": "expense_request_unique", "unique": True, "sparse": True}),
    ("vendor_payments",    [("request_key", 1)],
                            {"name": "vendor_payment_request_unique", "unique": True, "sparse": True}),
    ("vendor_bills",       [("bill_key", 1)],
                            {"name": "vendor_bill_number_unique", "unique": True, "sparse": True}),
    ("vendor_bills",       [("request_key", 1)],
                            {"name": "vendor_bill_request_unique", "unique": True, "sparse": True}),
    ("vendors_acc",        [("gstin_key", 1)],
                            {"name": "vendor_gstin_unique", "unique": True, "sparse": True}),
    ("invoices",           [("org_id", 1), ("number", 1)],
                            {"name": "invoice_number_unique", "unique": True, "sparse": True}),
    # Purchase Orders + GRN
    ("purchase_orders",    [("org_id", 1), ("status", 1)], {}),
    ("purchase_orders",    [("org_id", 1), ("vendor_id", 1)], {}),
    ("purchase_orders",    [("org_id", 1), ("project_id", 1)], {}),
    ("purchase_orders",    [("po_number", 1)], {"sparse": True}),
    ("goods_receipts",     [("org_id", 1), ("po_id", 1)], {}),
    ("goods_receipts",     [("grn_number", 1)], {"sparse": True}),
    ("goods_receipts",     [("request_key", 1)],
                            {"name": "grn_request_unique", "unique": True, "sparse": True}),
    # Expenses
    ("expenses",           [("org_id", 1), ("status", 1)], {}),
    ("expenses",           [("org_id", 1), ("claimant_id", 1)], {}),
    ("expenses",           [("org_id", 1), ("pending_approver_role", 1)], {}),
    ("expense_receipts",   [("org_id", 1), ("id", 1)], {}),
    ("expense_receipts",   [("org_id", 1), ("uploaded_by", 1), ("expense_id", 1)], {}),
    # Geo-fencing
    ("office_locations",   [("org_id", 1), ("kind", 1)], {}),
    ("attendance",         [("org_id", 1), ("date", 1), ("geo_inside", 1)], {}),
    # Site visits (one open visit per employee; open_key is removed on check-out)
    ("site_visits",        [("org_id", 1), ("project_id", 1), ("check_in_at", -1)], {}),
    ("site_visits",        [("org_id", 1), ("date", 1)], {}),
    ("site_visits",        [("org_id", 1), ("employee_id", 1), ("status", 1)], {}),
    ("site_visits",        [("open_key", 1)],
                            {"name": "site_visit_open_unique", "unique": True, "sparse": True}),
    # Drawing register: one row per drawing number per project
    ("drawings",           [("org_id", 1), ("project_id", 1), ("number", 1)],
                            {"name": "drawing_number_unique", "unique": True}),
    # Site snags
    ("snags",              [("org_id", 1), ("project_id", 1), ("created_at", -1)], {}),
    ("snags",              [("org_id", 1), ("assignee_user_id", 1), ("status", 1)], {}),
    # Project RFIs
    ("rfis",               [("org_id", 1), ("project_id", 1), ("created_at", -1)], {}),
    ("rfis",               [("org_id", 1), ("assignee_user_id", 1), ("status", 1)], {}),
    # Meeting minutes
    ("meetings",           [("org_id", 1), ("project_id", 1), ("meeting_date", -1)], {}),
    # Daily site reports: one per project per day
    ("site_reports",       [("org_id", 1), ("project_id", 1), ("report_date", 1)],
                            {"name": "site_report_day_unique", "unique": True}),
    # Lessons learned, also read by project type for new projects
    ("project_lessons",    [("org_id", 1), ("project_id", 1), ("created_at", -1)], {}),
    ("project_lessons",    [("org_id", 1), ("project_type", 1), ("created_at", -1)], {}),
    # FF&E Schedule & Project Roadmap
    ("ffe_areas",          [("org_id", 1), ("project_id", 1), ("sort_order", 1)], {}),
    ("ffe_categories",     [("org_id", 1), ("sort_order", 1)], {}),
    ("ffe_items",          [("org_id", 1), ("project_id", 1), ("area_id", 1), ("sort_order", 1)], {}),
    ("ffe_items",          [("org_id", 1), ("linked_task_id", 1)], {"sparse": True}),
    ("ffe_settings",       [("org_id", 1), ("project_id", 1)], {"unique": True, "name": "ffe_settings_org_project_unique"}),
    # BOQ, Estimation & Costing Engine
    ("boq_versions",       [("org_id", 1), ("project_id", 1), ("version", 1)],
                            {"unique": True, "name": "boq_version_unique"}),
    ("boq_items",          [("org_id", 1), ("boq_id", 1), ("sort_order", 1)], {}),
    ("boq_items",          [("org_id", 1), ("project_id", 1)], {}),
    # Handover, Warranties, DLP & After-Sales
    ("handover_packages",  [("org_id", 1), ("project_id", 1)],
                            {"unique": True, "name": "handover_org_project_unique"}),
    ("after_sales_requests", [("org_id", 1), ("project_id", 1), ("created_at", -1)], {}),
    # Procurement RFQs & Site QA Controls
    ("vendor_rfqs",        [("org_id", 1), ("status", 1)], {}),
    ("vendor_rfqs",        [("org_id", 1), ("rfq_number", 1)],
                            {"unique": True, "name": "rfq_number_unique", "sparse": True}),
    ("site_inspections",   [("org_id", 1), ("project_id", 1), ("created_at", -1)], {}),
    ("site_instructions",  [("org_id", 1), ("project_id", 1), ("created_at", -1)], {}),
]


async def ensure_indexes():
    await _migrate_google_calendar_ownership()
    await _migrate_collection_calendar_privacy()
    for coll, keys, opts in _INDEXES:
        try:
            if opts.get("unique"):
                await _remove_nonunique_equivalent(coll, keys)
            await db[coll].create_index(keys, **opts)
        except Exception:
            # Uniqueness is a correctness boundary. A duplicate-data or index
            # conflict must stop production startup instead of silently leaving
            # idempotency, identity, or scheduler locking unenforced.
            if opts.get("unique"):
                raise


async def _migrate_google_calendar_ownership():
    """Convert the former tenant-wide connection to its actual ERP owner."""
    connections = db.google_calendar_connections
    async for row in connections.find(
        {"user_id": {"$exists": False}, "connected_by": {"$exists": True}},
        {"_id": 1, "connected_by": 1},
    ):
        await connections.update_one(
            {"_id": row["_id"]}, {"$set": {"user_id": row["connected_by"]}})
    orphan = await connections.find_one({"user_id": {"$exists": False}}, {"_id": 1})
    if orphan:
        raise RuntimeError("Google Calendar connection has no owning ERP user")
    info = await connections.index_information()
    if "google_calendar_org_unique" in info:
        await connections.drop_index("google_calendar_org_unique")
    if "google_calendar_org_email_unique" in info:
        await connections.drop_index("google_calendar_org_email_unique")
    # Legacy rows had no owner and cannot be processed safely. A personal sync
    # recreates them for the owning user without touching ERP or Google data.
    await db.google_calendar_sync_queue.delete_many({"user_id": {"$exists": False}})


async def _migrate_collection_calendar_privacy():
    """Remove legacy finance-recipient leakage from generated reminders.

    Older collection reminders included Accountants and used the finance user's
    identity as creator.  That made the private event eligible for the creator's
    personal Google sync.  Reconcile only rows that still carry that legacy
    shape, and queue remote deletion/upsert without calling Google at startup.
    """
    owner_cache: dict[str, list[str]] = {}
    async for event in db.calendar_events.find(
        {"collection_reminder": True},
        {"_id": 1, "id": 1, "org_id": 1, "attendee_ids": 1,
         "employee_ids": 1, "created_by": 1, "created_by_name": 1},
    ):
        org_id, source_id = event.get("org_id"), event.get("id")
        if not org_id or not source_id:
            continue
        if org_id not in owner_cache:
            owner_cache[org_id] = [
                row["user_id"] async for row in db.users.find(
                    scoped_org_query(org_id, {
                        "role": {"$in": ["Admin", "Director"]},
                        "is_active": {"$ne": False},
                    }),
                    {"_id": 0, "user_id": 1},
                )
            ]
        owner_ids = owner_cache[org_id]
        already_private = (
            set(event.get("attendee_ids") or []) == set(owner_ids)
            and not (event.get("employee_ids") or [])
            and event.get("created_by") == "system:collections"
            and event.get("created_by_name") == "Collections Due"
        )
        if already_private:
            continue
        await db.calendar_events.update_one(
            {"_id": event["_id"]},
            {"$set": {
                "visibility": "private",
                "attendee_ids": owner_ids,
                "employee_ids": [],
                "created_by": "system:collections",
                "created_by_name": "Collections Due",
                "updated_at": iso_now(),
            }},
        )
        async for connection in db.google_calendar_connections.find(
            {"org_id": org_id, "status": "connected"},
            {"_id": 0, "user_id": 1},
        ):
            user_id = connection.get("user_id")
            if not user_id:
                continue
            operation = "upsert"
            if user_id not in owner_ids:
                mapping = await db.google_calendar_synced_events.find_one({
                    "org_id": org_id, "user_id": user_id,
                    "source_type": "calendar_event", "source_id": source_id,
                }, {"_id": 1})
                if not mapping:
                    continue
                operation = "delete"
            sync_key = f"{org_id}:{user_id}:calendar_event:{source_id}"
            await db.google_calendar_sync_queue.update_one(
                {"sync_key": sync_key},
                {"$set": {
                    "sync_key": sync_key, "org_id": org_id, "user_id": user_id,
                    "source_type": "calendar_event", "source_id": source_id,
                    "operation": operation, "status": "pending", "attempts": 0,
                    "next_attempt_at": now_utc(), "updated_at": iso_now(),
                }, "$setOnInsert": {"created_at": iso_now()}},
                upsert=True,
            )


async def _remove_nonunique_equivalent(coll_name, keys):
    """Promote an older equivalent index only after proving data is unique."""
    coll = db[coll_name]
    desired = [list(item) for item in keys]
    for name, spec in (await coll.index_information()).items():
        actual = [list(item) for item in spec.get("key", [])]
        if actual != desired or spec.get("unique"):
            continue
        match = {field: {"$exists": True, "$ne": None} for field, _ in keys}
        group_id = {f"k{i}": f"${field}" for i, (field, _) in enumerate(keys)}
        duplicates = await coll.aggregate([
            {"$match": match},
            {"$group": {"_id": group_id, "count": {"$sum": 1}}},
            {"$match": {"count": {"$gt": 1}}},
            {"$limit": 1},
        ]).to_list(1)
        if duplicates:
            raise RuntimeError(
                f"Cannot promote {coll_name} index {name}: duplicate values exist")
        await coll.drop_index(name)
        return
