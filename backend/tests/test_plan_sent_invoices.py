"""One click puts every sent invoice that is not yet followed up into Collections Due
(2026-12-04). The dashboard used to say "Open Invoices › ⋮ › Add to Collections Due"
for each one. Real test database, like test_meetings.py."""
import asyncio
import os
import uuid

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

from routes import accounting


def test_sent_invoices_go_to_collections_due_once(monkeypatch):
    import core.audit as audit_module
    import core.db as db_module
    import core.scoped_db as scoped_db_module
    from core.scoped_db import clear_scope, sdb, set_scope_from_user

    org = f"org_test_{uuid.uuid4().hex[:8]}"
    admin = {"org_id": org, "role": "Admin", "user_id": f"adm_{org}", "name": "Admin",
             "permissions": ["finance.read", "finance.create"]}
    viewer = {"org_id": org, "role": "Employee", "user_id": f"view_{org}", "name": "Viewer",
              "permissions": ["finance.read"]}
    current = {"user": admin}

    async def as_user(*_a, **_k):
        return current["user"]

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, scoped_db_module, audit_module, accounting):
            if hasattr(module, "db"):
                monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(accounting, "require_user", as_user)
        monkeypatch.setattr(accounting, "has_permission", lambda user, perm: perm in user["permissions"])
        set_scope_from_user(admin)
        try:
            def inv(number, status, total, **extra):
                return {"id": f"inv_{uuid.uuid4().hex[:8]}", "org_id": org, "number": number,
                        "status": status, "total": total, "paid_amount": 0.0, "client_id": "cl_1",
                        "project_id": "prj_1", "due_date": "2026-12-20", **extra}
            a = inv("INV-001", "sent", 59000.0)
            b = inv("INV-002", "overdue", 23600.0, due_date="")
            draft = inv("INV-003", "draft", 5000.0)
            legacy = inv("INV-004", "sent", 8000.0, paid_amount=2000.0)        # collected on the invoice
            quote = inv("Q-001", "sent", 9000.0, doc_type="quotation")
            done = inv("INV-005", "sent", 1000.0)
            await db.invoices.insert_many([a, b, draft, legacy, quote, done])
            await db.collection_receivables.insert_many([
                {"id": "recv_b_part", "org_id": org, "invoice_id": b["id"], "amount": 10000.0, "status": "pending"},
                {"id": "recv_done", "org_id": org, "invoice_id": done["id"], "amount": 1000.0, "status": "pending"},
                {"id": "recv_cancel", "org_id": org, "invoice_id": a["id"], "amount": 59000.0, "status": "cancelled"},
            ])
            before = (await accounting.collections_summary())["unplanned_invoices"]
            assert before == {"count": 2, "amount": 72600.0}

            # Someone who may only read the books cannot plan collections.
            current["user"] = viewer
            with pytest.raises(HTTPException) as refused:
                await accounting.plan_sent_invoices(None, None, None)
            assert refused.value.status_code == 403
            current["user"] = admin

            out = await accounting.plan_sent_invoices(None, None, None)
            assert out["added"] == 2 and out["amount"] == 72600.0 and out["busy"] == 0
            rows = {r["invoice_id"]: r for r in await sdb.collection_receivables.find(
                {"id": {"$in": [r["id"] for r in out["rows"]]}}, {"_id": 0}).to_list(None)}
            assert rows[a["id"]]["amount"] == 59000.0 and rows[a["id"]]["due_date"] == "2026-12-20"
            assert rows[b["id"]]["amount"] == 13600.0 and rows[b["id"]]["due_date"] is None
            income = await sdb.accounts.find_one({"id": rows[a["id"]]["income_account_id"]}, {"_id": 0})
            assert income["type"] == "income"
            for row in rows.values():
                assert row["status"] == "pending" and row["received_amount"] == 0.0
                assert row["client_id"] == "cl_1" and row["project_id"] == "prj_1"
                assert row["reminder_date"] is None
            assert rows[a["id"]]["name"] == "Invoice INV-001" and rows[a["id"]]["reference"] == "INV-001"
            # Nothing posted to the books, the invoices are not left locked, and each add is audited.
            assert await db.journal_entries.count_documents({"org_id": org}) == 0
            assert await db.invoices.count_documents({"org_id": org, "_lock": {"$exists": True}}) == 0
            assert await db.audit_log.count_documents({"org_id": org, "action": "receivable.create"}) == 2

            # The dashboard stops asking, and a second click adds nothing.
            assert (await accounting.collections_summary())["unplanned_invoices"] == {"count": 0, "amount": 0}
            again = await accounting.plan_sent_invoices(None, None, None)
            assert again["added"] == 0
        finally:
            clear_scope()
            for name in ("accounts", "invoices", "collection_receivables", "journal_entries", "audit_log",
                         "vendor_commissions", "payment_milestones"):
                await db[name].delete_many({"org_id": org})
            await db.audit_chain.delete_many({"chain": org})
            client.close()

    asyncio.run(main())
