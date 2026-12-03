"""Health check (Accounting › Overview) speaks plainly and names the invoice (2026-12-04).

It listed "orphan paid invoices" with a blank number (it read invoice_number; invoices
store "number"), and its verdict told the owner it was "safe to retire legacy calc".
Real test database, like test_meetings.py."""
import asyncio
import os
import uuid

from motor.motor_asyncio import AsyncIOMotorClient

from routes import accounting


def test_paid_invoice_without_payment_is_named_in_plain_words(monkeypatch):
    import core.db as db_module
    import core.scoped_db as scoped_db_module
    from core.scoped_db import clear_scope, set_scope_from_user

    org = f"org_test_{uuid.uuid4().hex[:8]}"
    admin = {"org_id": org, "role": "Admin", "user_id": f"adm_{org}", "name": "Admin", "permissions": ["*.*"]}

    async def as_user(*_a, **_k):
        return admin

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, scoped_db_module, accounting):
            if hasattr(module, "db"):
                monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(accounting, "require_user", as_user)
        monkeypatch.setattr(accounting, "has_permission", lambda user, perm: "*.*" in user["permissions"])
        set_scope_from_user(admin)
        try:
            today = accounting.business_today().isoformat()
            await db.invoices.insert_one({
                "id": f"inv_{uuid.uuid4().hex[:8]}", "org_id": org, "doc_type": "invoice", "number": "INV-9",
                "status": "paid", "total": 5000.0, "created_at": f"{today}T10:00:00+00:00"})
            report = await accounting.dashboard_validation(None, None, None, None, None, None)
            orphans = report["diagnostics"]["orphan_paid_invoices"]
            assert [(o["invoice_number"], o["issue_date"], o["total"]) for o in orphans] == [("INV-9", today, 5000.0)]
            assert "legacy" not in report["recommendation"].lower()
        finally:
            clear_scope()
            await db.invoices.delete_many({"org_id": org})
            client.close()

    asyncio.run(main())
