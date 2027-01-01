"""Handover snag-clearance gate, DLP month math, warranties & after-sales tests."""

import asyncio
import os
import uuid

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

from routes import handover as hr


def test_add_months_clamps_end_of_month():
    assert hr._add_months("2026-01-31", 1) == "2026-02-28"
    assert hr._add_months("2024-01-31", 1) == "2024-02-29"
    assert hr._add_months("2026-03-15", 12) == "2027-03-15"


def test_handover_snag_gate_and_after_sales(monkeypatch):
    import core.audit as audit_module
    import core.db as db_module
    import core.scoped_db as scoped_db_module
    from core.scoped_db import clear_scope, sdb, set_scope_from_user

    org = f"org_hnd_{uuid.uuid4().hex[:8]}"
    user = {"org_id": org, "role": "Admin", "user_id": f"u_{org}", "name": "PM", "permissions": ["*.*"]}

    async def visible(_user, project_id, permission="projects.read", projection=None):
        return {"id": project_id, "name": "Villa"}

    async def require(*_a, **_k):
        return user

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for m in (db_module, scoped_db_module, audit_module):
            monkeypatch.setattr(m, "db", db)
        monkeypatch.setattr(hr, "get_visible_project", visible)
        monkeypatch.setattr(hr, "require_user", require)
        set_scope_from_user(user)
        try:
            await sdb.snags.insert_one({"id": f"sng_{org}", "project_id": "prj_1", "status": "open"})
            with pytest.raises(HTTPException) as exc:
                await hr.complete_handover("prj_1", hr.HandoverCompleteIn(), None)
            assert exc.value.status_code == 409

            # Bad manual URL rejected.
            with pytest.raises(HTTPException):
                await hr.add_warranty("prj_1", hr.WarrantyIn(item_name="Chimney", manual_url="javascript:alert(1)"), None)

            w = await hr.add_warranty("prj_1", hr.WarrantyIn(
                item_name="Kitchen Chimney", vendor_name="Faber", manual_url="https://example.com/manual.pdf"), None)
            assert w["item_name"] == "Kitchen Chimney"

            done = await hr.complete_handover(
                "prj_1", hr.HandoverCompleteIn(override_open_snags=True, override_reason="Client moved in early"), None)
            assert done["status"] == "handed_over" and done["dlp_end_date"]

            t = await hr.create_after_sales("prj_1", hr.AfterSalesIn(title="Soft-close hinge adjustment", priority="low"), None)
            upd = await hr.update_after_sales(t["id"], hr.AfterSalesUpdateIn(status="resolved"), None)
            assert upd["status"] == "resolved" and upd["resolved_at"]
            await hr.delete_after_sales(t["id"], None)
        finally:
            clear_scope()
            for name in ("handover_packages", "after_sales_requests", "snags", "drawings", "audit_log"):
                await db[name].delete_many({"org_id": org})
            client.close()

    asyncio.run(main())
