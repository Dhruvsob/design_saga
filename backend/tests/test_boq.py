"""BOQ calculation engine & immutable-revision workflow tests."""

import asyncio
import os
import uuid

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

from core.boq_math import compute_boq_line, strip_internal_cost, summarize_boq
from routes import boq as boq_routes


def test_boq_line_math_foots_with_wastage_markup_discount_and_gst():
    calc = compute_boq_line({
        "quantity": 100,
        "wastage_pct": 10,          # eff_qty = 110
        "material_rate": 200,       # 22,000
        "labour_rate": 50,          # 5,000
        "transport": 1000,          # 1,000
        "installation": 2000,       # 2,000 -> internal = 30,000
        "markup_pct": 20,           # client_base = 36,000
        "discount_pct": 10,         # discount = 3,600 -> taxable = 32,400
        "tax_rate": 18,             # tax = 5,832 -> total = 38,232
    })
    assert calc["effective_qty"] == 110.0
    assert calc["material_total"] == 22000.0
    assert calc["labour_total"] == 5000.0
    assert calc["internal_cost"] == 30000.0
    assert calc["client_base"] == 36000.0
    assert calc["discount_amount"] == 3600.0
    assert calc["taxable_amount"] == 32400.0
    assert calc["tax_amount"] == 5832.0
    assert calc["client_total"] == 38232.0
    assert calc["margin_amount"] == 2400.0
    assert calc["margin_pct"] == 7.41


def test_boq_override_rate_and_client_stripping():
    calc = compute_boq_line({
        "quantity": 10, "material_rate": 500, "client_rate_override": 800, "tax_rate": 18,
    })
    assert calc["internal_cost"] == 5000.0
    assert calc["client_base"] == 8000.0
    assert calc["client_total"] == 9440.0
    clean = strip_internal_cost({**calc, "description": "Modular Wardrobe"})
    assert "internal_cost" not in clean and "margin_amount" not in clean and "material_rate" not in clean
    rolled = summarize_boq([{**calc, "category": "Wardrobes", "room": "Master"}], include_internal=False)
    assert "internal_cost" not in rolled["summary"]
    assert rolled["by_category"][0]["category"] == "Wardrobes"


def test_boq_revision_immutability_and_export(monkeypatch):
    import core.audit as audit_module
    import core.db as db_module
    import core.scoped_db as scoped_db_module
    from core.scoped_db import clear_scope, sdb, set_scope_from_user

    org = f"org_boq_{uuid.uuid4().hex[:8]}"
    user = {"org_id": org, "role": "Admin", "user_id": f"u_{org}", "name": "QS Lead", "permissions": ["*.*"]}
    viewer = {"org_id": org, "role": "Designer", "user_id": f"v_{org}", "name": "Designer", "permissions": ["projects.read"]}

    async def visible(_user, project_id, permission="projects.read", projection=None):
        return {"id": project_id, "name": "Penthouse", "engagement_type": "turnkey"}

    current_user = {"u": user}

    async def require(*_a, **_k):
        return current_user["u"]

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for m in (db_module, scoped_db_module, audit_module):
            monkeypatch.setattr(m, "db", db)
        monkeypatch.setattr(boq_routes, "get_visible_project", visible)
        monkeypatch.setattr(boq_routes, "require_user", require)
        set_scope_from_user(user)
        try:
            v1 = await boq_routes.create_boq_version("prj_1", boq_routes.BOQVersionIn(label="Initial"), None)
            assert v1["version"] == 1 and v1["status"] == "draft"
            with pytest.raises(HTTPException):
                await boq_routes.approve_boq(v1["id"], None)  # empty BOQ cannot approve

            item = await boq_routes.add_boq_item(
                v1["id"],
                boq_routes.BOQItemIn(
                    room="Living", category="Flooring", description="Italian Marble",
                    unit="sqft", quantity=100, material_rate=300, labour_rate=80, wastage_pct=10,
                    markup_pct=15, tax_rate=18,
                ),
                None,
            )
            assert item["internal_cost"] == 41000.0
            approved = await boq_routes.approve_boq(v1["id"], None)
            assert approved["status"] == "approved"

            # Approved BOQ refuses edit/delete/add (409).
            with pytest.raises(HTTPException) as exc:
                await boq_routes.delete_boq_item(v1["id"], item["id"], None)
            assert exc.value.status_code == 409

            # Non-finance role sees stripped BOQ and cannot export internal XLSX.
            current_user["u"] = viewer
            loaded = await boq_routes.get_project_boq("prj_1", None)
            assert "internal_cost" not in loaded["items"][0]
            with pytest.raises(HTTPException) as e403:
                await boq_routes.export_boq_xlsx(v1["id"], None, audience="internal")
            assert e403.value.status_code == 403

            # Client XLSX works for viewer.
            resp = await boq_routes.export_boq_xlsx(v1["id"], None, audience="client")
            assert resp.body[:2] == b"PK"

            # Cloning creates v2 draft and approving v2 supersedes v1.
            current_user["u"] = user
            v2 = await boq_routes.create_boq_version("prj_1", boq_routes.BOQVersionIn(label="Rev 2"), None)
            assert v2["version"] == 2 and v2["totals"]["item_count"] == 1
            await boq_routes.approve_boq(v2["id"], None)
            old = await sdb.boq_versions.find_one({"id": v1["id"]}, {"_id": 0})
            assert old["status"] == "superseded"
        finally:
            clear_scope()
            for name in ("boq_versions", "boq_items", "audit_log"):
                await db[name].delete_many({"org_id": org})
            client.close()

    asyncio.run(main())
