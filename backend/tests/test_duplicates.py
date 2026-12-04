"""Possible-duplicate warning before a client, vendor or lead is added (2026-12-04).

Rules in core/duplicates.py; the endpoint in routes/duplicates.py runs against a
real test database, like test_plan_sent_invoices.py.
"""
import asyncio
import os
import uuid

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

from core.duplicates import find_matches, norm_email, norm_name, norm_phone
from routes import duplicates


def test_phone_email_and_name_are_compared_the_way_people_type_them():
    assert norm_phone("+91 98250 12345") == norm_phone("098250-12345") == "9825012345"
    assert norm_phone("12-34") is None                       # too short to be a phone number
    assert norm_email(" KPR@Example.COM ") == "kpr@example.com"
    assert norm_email("not an email") is None
    assert norm_name("K.P.R. Associates Pvt. Ltd.") == norm_name("KPR Associates") == "kpr associates"
    assert norm_name("M/s Shah & Sons") == norm_name("Shah and Sons Private Limited") == "shah sons"
    assert norm_name("k p r") == "kpr"
    assert norm_name("The Company") is None                  # only noise words: no name to compare


def test_matches_name_what_matched_and_never_the_stored_values():
    rows = [
        {"id": "a", "name": "KPR Associates", "phone": "+91 98250 12345", "email": "kpr@example.com"},
        {"id": "b", "name": "Someone Else", "phone": "9825012345"},
        {"id": "c", "name": "Unrelated", "phone": "9000000000", "active": False},
        {"id": "d", "name": "Different", "gstin": "24ABCDE1234F1Z5"},
    ]
    found = find_matches({"name": "K.P.R. Associates", "phone": "98250 12345"}, rows, kind="client")
    assert [(m["id"], m["matched_on"]) for m in found] == [("a", ["name", "phone"]), ("b", ["phone"])]
    assert all("phone" not in m and "email" not in m for m in found)
    # Without access to contacts, only the name can match.
    assert [m["id"] for m in find_matches({"name": "Nobody", "phone": "9825012345"}, rows,
                                          use_contacts=False)] == []
    assert [m["id"] for m in find_matches({"gstin": "24abcde1234f1z5"}, rows)] == ["d"]
    assert find_matches({"gstin": "24abcde1234f1z5"}, rows, use_contacts=False) == []
    # The record being edited does not match itself.
    assert [m["id"] for m in find_matches({"name": "KPR Associates"}, rows, exclude_id="a")] == []


def test_duplicate_check_endpoint(monkeypatch):
    import core.db as db_module
    import core.scoped_db as scoped_db_module
    from core.scoped_db import clear_scope, set_scope_from_user

    org = f"org_test_{uuid.uuid4().hex[:8]}"
    admin = {"org_id": org, "role": "Admin", "user_id": f"adm_{org}", "name": "Admin",
             "permissions": ["clients.read", "leads.read", "vendors.read", "vendors.update"]}
    designer = {"org_id": org, "role": "Designer", "user_id": f"des_{org}", "name": "Designer",
                "permissions": ["vendors.read", "leads.read"]}
    current = {"user": admin}

    async def as_user(*_a, **_k):
        return current["user"]

    async def check(**body):
        return (await duplicates.check_duplicates(duplicates.DuplicateCheckIn(**body), None, None, None))["matches"]

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, scoped_db_module):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(duplicates, "require_user", as_user)
        monkeypatch.setattr(duplicates, "has_permission", lambda user, perm: perm in user["permissions"])
        import routes.vendors as vendors_module
        monkeypatch.setattr(vendors_module, "has_permission", lambda user, perm: perm in user["permissions"])
        set_scope_from_user(admin)
        try:
            await db.clients.insert_many([
                {"id": "cli_kpr", "org_id": org, "name": "K.P.R. Associates", "phone": "+91 98250 12345"},
                {"id": "cli_old", "org_id": org, "name": "Old Studio", "archived": True},
            ])
            await db.leads.insert_many([
                {"id": "lead_1", "org_id": org, "name": "Meet Patel", "email": "meet@example.com", "stage": "New"},
                # Closed enquiries: the client's earlier, converted lead and a lost one.
                {"id": "lead_won", "org_id": org, "name": "K.P.R. Associates", "phone": "9825012345",
                 "stage": "Won", "converted_project_id": "prj_kpr"},
                {"id": "lead_lost", "org_id": org, "name": "Nisha Rao", "email": "nisha@example.com",
                 "stage": "Lost"},
            ])
            await db.vendors_acc.insert_one({"id": "vnd_1", "org_id": org, "name": "Light House",
                                             "phone": "9000011111", "gstin": "24ABCDE1234F1Z5"})
            # Another workspace's client with the same phone is never offered.
            await db.clients.insert_one({"id": "cli_other", "org_id": f"{org}_x", "name": "KPR Associates",
                                         "phone": "9825012345"})

            found = await check(kind="client", name="KPR Associates Pvt Ltd")
            assert [(m["id"], m["matched_on"]) for m in found] == [("cli_kpr", ["name"])]
            found = await check(kind="client", name="Old Studio")
            assert found[0]["archived"] is True

            # A new lead from an existing client is a returning client; their earlier,
            # converted lead is a closed enquiry and is not offered as a duplicate.
            found = await check(kind="lead", name="Ritika", phone="9825012345")
            assert [(m["id"], m["kind"]) for m in found] == [("cli_kpr", "client")]
            found = await check(kind="lead", name="Someone", email="MEET@example.com")
            assert [(m["id"], m["kind"]) for m in found] == [("lead_1", "lead")]
            # Someone who was a lost lead and asks again is new business.
            assert await check(kind="lead", name="Nisha Rao", email="nisha@example.com") == []

            found = await check(kind="vendor", name="New Supplier", gstin="24abcde1234f1z5")
            assert [(m["id"], m["matched_on"]) for m in found] == [("vnd_1", ["gstin"])]

            # A designer cannot see vendor phone numbers or GSTINs, so cannot match on them,
            # and cannot ask about clients at all.
            current["user"] = designer
            set_scope_from_user(designer)
            assert await check(kind="vendor", name="New Supplier", phone="9000011111",
                               gstin="24ABCDE1234F1Z5") == []
            assert [m["id"] for m in await check(kind="vendor", name="Light House")] == ["vnd_1"]
            with pytest.raises(HTTPException) as refused:
                await check(kind="client", name="KPR Associates")
            assert refused.value.status_code == 403
            # A lead check without client access only looks at leads.
            assert await check(kind="lead", name="Ritika", phone="9825012345") == []
        finally:
            clear_scope()
            for name in ("clients", "leads", "vendors_acc"):
                await db[name].delete_many({"org_id": {"$in": [org, f"{org}_x"]}})
            client.close()

    asyncio.run(main())
