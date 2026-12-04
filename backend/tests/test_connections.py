"""Connections page (2026-12-04): one place that says whether email, Google
Calendar, WhatsApp, the attendance map, the automatic jobs and security are
working. Real test database, like test_plan_sent_invoices.py."""
import asyncio
import json
import os
import uuid
from datetime import timedelta

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

from core.helpers import iso, now_utc
from routes import connections


def test_job_state_reads_late_and_failing_jobs():
    now = now_utc()
    every = timedelta(minutes=1)
    assert connections.job_state(None, every, now) == "not_run"
    assert connections.job_state({"last_success_at": iso(now - timedelta(minutes=2))}, every, now) == "ok"
    assert connections.job_state({"last_success_at": iso(now - timedelta(hours=2))}, every, now) == "late"
    assert connections.job_state({"last_success_at": iso(now), "consecutive_failures": 2}, every, now) == "failing"
    assert connections.job_state({"last_failure_at": iso(now)}, every, now) == "late"


def test_connections_page(monkeypatch):
    import core.db as db_module
    import core.scoped_db as scoped_db_module
    from core.scoped_db import clear_scope, set_scope_from_user

    org = f"org_test_{uuid.uuid4().hex[:8]}"
    admin = {"org_id": org, "role": "Admin", "user_id": f"adm_{org}", "name": "Admin", "permissions": ["*.*"]}
    staff = {"org_id": org, "role": "Employee", "user_id": f"emp_{org}", "name": "Staff",
             "permissions": ["tasks.read"]}
    current = {"user": admin}

    async def as_user(*_a, **_k):
        return current["user"]

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, scoped_db_module, connections):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(connections, "require_user", as_user)
        monkeypatch.setattr(connections, "has_permission", lambda user, perm: perm in user["permissions"])
        monkeypatch.setattr(connections.email_outbox, "status",
                            lambda: {"configured": True, "enabled": True, "daily_limit": 40})
        monkeypatch.setattr(connections, "google_configured", lambda: True)
        set_scope_from_user(admin)
        now = now_utc()
        try:
            await db.users.insert_many([
                {"user_id": admin["user_id"], "org_id": org, "email": "owner@example.com", "is_active": True},
                {"user_id": staff["user_id"], "org_id": org, "email": "", "is_active": True},
            ])
            await db.user_app_locks.insert_one({"user_id": admin["user_id"], "enabled": True})
            await db.user_two_factor.insert_one({"user_id": staff["user_id"], "enabled": True})
            await db.email_outbox.insert_many([
                {"id": f"e1_{org}", "org_id": org, "status": "sent", "created_at": iso(now)},
                {"id": f"e2_{org}", "org_id": org, "status": "sent", "created_at": iso(now)},
                {"id": f"e3_{org}", "org_id": org, "status": "failed", "created_at": iso(now),
                 "error": "535 bad password for owner@example.com on smtp.example.com"},
                {"id": f"e4_{org}", "org_id": org, "status": "failed",
                 "created_at": iso(now - timedelta(days=9))},                       # older than a week
            ])
            authorized = now - timedelta(days=8)
            await db.google_calendar_connections.insert_many([
                {"org_id": org, "user_id": admin["user_id"], "status": "connected", "last_sync_at": iso(now)},
                {"org_id": org, "user_id": staff["user_id"], "status": "reconnect_required",
                 "authorized_at": iso(authorized), "reconnect_required_at": iso(authorized + timedelta(days=7)),
                 "refresh_token": "secret-token"},
            ])
            await db.clients.insert_many([
                {"id": f"c1_{org}", "org_id": org, "name": "With Phone", "phone": "9825012345"},
                {"id": f"c2_{org}", "org_id": org, "name": "No Phone"},
            ])

            out = await connections.system_connections(None, None, None)
            cards = {c["key"]: c for c in out["cards"]}
            assert list(cards) == ["email", "google_calendar", "whatsapp", "maps", "automation", "security"]

            email = cards["email"]
            assert email["state"] == "attention" and "1 email could not be sent" in email["summary"]
            facts = {f["label"]: f["value"] for f in email["facts"]}
            assert facts["Sent, last 7 days"] == 2 and facts["Could not send, last 7 days"] == 1
            assert facts["People with an email address"] == "1 of 2"

            google = cards["google_calendar"]
            assert google["state"] == "attention" and "Testing mode" in google["summary"]
            assert {f["label"]: f["value"] for f in google["facts"]}["People connected"] == 1

            assert cards["whatsapp"]["state"] == "attention" and "1 client has no phone number" in cards["whatsapp"]["summary"]
            assert "1 person has not set an App PIN" in cards["security"]["summary"]
            assert cards["maps"]["state"] == "attention"                        # no office location yet
            security_facts = {f["label"]: f["value"] for f in cards["security"]["facts"]}
            assert security_facts["People with an App PIN"] == "1 of 2"
            assert security_facts["People with two-step sign-in"] == "1 of 2"
            assert [j["key"] for j in out["jobs"]][:2] == ["event_reminders", "email_outbox"]

            # Nothing secret leaves the server: no stored error text, address or token.
            text = json.dumps(out)
            for secret in ("smtp.example.com", "535", "secret-token", "owner@example.com"):
                assert secret not in text

            await db.office_locations.insert_one({"id": f"loc_{org}", "org_id": org, "kind": "office",
                                                  "is_active": True})
            again = {c["key"]: c for c in (await connections.system_connections(None, None, None))["cards"]}
            assert again["maps"]["state"] == "ok"

            current["user"] = staff
            with pytest.raises(HTTPException) as refused:
                await connections.system_connections(None, None, None)
            assert refused.value.status_code == 403
        finally:
            clear_scope()
            await db.users.delete_many({"org_id": org})
            await db.user_app_locks.delete_many({"user_id": {"$in": [admin["user_id"], staff["user_id"]]}})
            await db.user_two_factor.delete_many({"user_id": {"$in": [admin["user_id"], staff["user_id"]]}})
            for name in ("email_outbox", "google_calendar_connections", "clients", "office_locations"):
                await db[name].delete_many({"org_id": org})
            client.close()

    asyncio.run(main())
