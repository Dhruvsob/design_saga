"""Signed-in devices (2026-12-04): see where the account is signed in, sign out one
device or every other device. Real test database, like test_plan_sent_invoices.py."""
import asyncio
import os
import uuid
from datetime import timedelta

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient
from starlette.requests import Request

from core.devices import device_label, is_phone, session_public_id
from core.helpers import now_utc

CHROME_WIN = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
              "(KHTML, like Gecko) Chrome/131.0 Safari/537.36")
SAFARI_IPHONE = ("Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 "
                 "(KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1")
EDGE = CHROME_WIN + " Edg/131.0"
SAMSUNG = ("Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) "
           "SamsungBrowser/25.0 Chrome/121.0 Mobile Safari/537.36")


def test_device_names_people_recognise():
    assert device_label(CHROME_WIN) == "Chrome on Windows"
    assert device_label(SAFARI_IPHONE) == "Safari on iPhone"
    assert device_label(EDGE) == "Edge on Windows"
    assert device_label(SAMSUNG) == "Samsung Internet on Android"
    assert device_label("python-httpx/0.27") == "Other device"
    assert device_label(None) == "Unknown device"
    assert is_phone(SAFARI_IPHONE) and is_phone(SAMSUNG) and not is_phone(CHROME_WIN)
    assert session_public_id("abc") == session_public_id("abc") != session_public_id("abd")
    assert "abc" not in session_public_id("abc")


def _request(path="/api/auth/sessions", method="GET", agent=CHROME_WIN):
    return Request({"type": "http", "method": method, "path": path,
                    "headers": [(b"user-agent", agent.encode())] if agent else [],
                    "client": ("203.0.113.10", 1234), "scheme": "https", "server": ("gamaa.in", 443)})


def test_list_and_sign_out_devices(monkeypatch):
    import core.audit as audit_module
    import core.db as db_module
    import core.deps as deps_module
    import routes.auth as auth_routes

    org = f"org_test_{uuid.uuid4().hex[:8]}"
    me = {"org_id": org, "role": "Admin", "user_id": f"me_{org}", "name": "Me", "permissions": ["*.*"]}

    async def as_me(*_a, **_k):
        return me

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, audit_module, auth_routes, deps_module):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(auth_routes, "require_user", as_me)
        now = now_utc()
        rows = [
            {"user_id": me["user_id"], "session_token": f"cur_{org}", "created_at": now - timedelta(hours=1),
             "expires_at": now + timedelta(days=6), "user_agent": CHROME_WIN, "last_seen_at": now},
            {"user_id": me["user_id"], "session_token": f"phone_{org}", "created_at": now - timedelta(days=2),
             "expires_at": now + timedelta(days=5), "user_agent": SAFARI_IPHONE,
             "last_seen_at": now - timedelta(days=1)},
            {"user_id": me["user_id"], "session_token": f"old_{org}", "created_at": now - timedelta(days=3),
             "expires_at": now + timedelta(days=4)},                         # signed in before this update
            {"user_id": me["user_id"], "session_token": f"gone_{org}", "created_at": now - timedelta(days=9),
             "expires_at": now - timedelta(days=2), "user_agent": EDGE},     # expired: not listed
            {"user_id": f"other_{org}", "session_token": f"theirs_{org}", "created_at": now,
             "expires_at": now + timedelta(days=7), "user_agent": EDGE},     # someone else's
        ]
        await db.user_sessions.insert_many([dict(r) for r in rows])
        try:
            def req(path="/api/auth/sessions", method="GET"):
                r = _request(path, method)
                r.state.auth_session = {"session_token": f"cur_{org}"}
                return r

            listed = (await auth_routes.list_my_sessions(req(), None, None))["sessions"]
            assert [(s["device"], s["current"]) for s in listed] == [
                ("Chrome on Windows", True), ("Safari on iPhone", False), ("Unknown device", False)]
            assert listed[1]["phone"] is True
            assert all("session_token" not in s and f"_{org}" not in s["id"] for s in listed)

            # The device in use cannot be removed here, and an unknown id is already gone.
            with pytest.raises(HTTPException) as own:
                await auth_routes.sign_out_device(listed[0]["id"], req(method="DELETE"), None, None)
            assert own.value.status_code == 400
            with pytest.raises(HTTPException) as unknown:
                await auth_routes.sign_out_device(session_public_id(f"theirs_{org}"), req(method="DELETE"), None, None)
            assert unknown.value.status_code == 404                           # another person's session

            await auth_routes.sign_out_device(listed[1]["id"], req(method="DELETE"), None, None)
            assert await db.user_sessions.count_documents({"session_token": f"phone_{org}"}) == 0

            out = await auth_routes.sign_out_other_devices(req(method="POST"), None, None)
            assert out["signed_out"] == 2                                     # the old and the expired one
            left = {r["session_token"] for r in await db.user_sessions.find(
                {"session_token": {"$regex": f"_{org}$"}}, {"_id": 0}).to_list(None)}
            assert left == {f"cur_{org}", f"theirs_{org}"}
            actions = [a["action"] async for a in db.audit_log.find({"org_id": org}, {"_id": 0})]
            assert sorted(actions) == ["auth.session.sign_out_device", "auth.session.sign_out_others"]
        finally:
            await db.user_sessions.delete_many({"session_token": {"$regex": f"_{org}$"}})
            await db.audit_log.delete_many({"org_id": org})
            await db.audit_chain.delete_many({"chain": org})
            client.close()

    asyncio.run(main())


def test_session_use_is_noted_at_most_every_few_minutes(monkeypatch):
    import core.deps as deps_module

    writes = []

    class Sessions:
        async def update_one(self, query, update):
            writes.append(update["$set"])

    class FakeDb:
        user_sessions = Sessions()

    monkeypatch.setattr(deps_module, "db", FakeDb())
    session = {"session_token": "tok"}

    async def main():
        await deps_module._note_session_use(session, _request(agent=SAFARI_IPHONE))
        await deps_module._note_session_use(session, _request(agent=SAFARI_IPHONE))
        session["last_seen_at"] = now_utc() - timedelta(minutes=6)
        await deps_module._note_session_use(session, _request(agent=CHROME_WIN))

    asyncio.run(main())
    assert len(writes) == 2                                      # the second call was within 5 minutes
    assert writes[0]["user_agent"] == SAFARI_IPHONE
    assert "user_agent" not in writes[1]                         # the browser is noted once

    # A client that sends no browser description is not written on every request either.
    writes.clear()
    bare = {"session_token": "tok2"}

    async def bare_calls():
        await deps_module._note_session_use(bare, _request(agent=None))
        await deps_module._note_session_use(bare, _request(agent=None))

    asyncio.run(bare_calls())
    assert writes == [{"last_seen_at": bare["last_seen_at"]}]


def test_a_failed_note_never_blocks_the_request(monkeypatch):
    import core.deps as deps_module

    class Broken:
        async def update_one(self, *_a, **_k):
            raise RuntimeError("database busy")

    class FakeDb:
        user_sessions = Broken()

    monkeypatch.setattr(deps_module, "db", FakeDb())
    asyncio.run(deps_module._note_session_use({"session_token": "tok"}, _request()))
