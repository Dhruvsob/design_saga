"""Two-step sign-in with an authenticator app, and the desktop-alert check
(2026-12-04). Code maths against the RFC 6238 test vectors; the sign-in flow on
the real test database, like test_devices.py."""
import asyncio
import base64
import os
import uuid
from datetime import timedelta

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient
from starlette.requests import Request
from starlette.responses import Response

from core import two_factor as tf
from core.helpers import now_utc

RFC_SECRET = base64.b32encode(b"12345678901234567890").decode()   # RFC 6238 appendix B (SHA1)


def test_codes_match_the_published_test_vectors():
    # The RFC lists 8-digit codes; apps show the last 6.
    for at, eight in ((59, "94287082"), (1111111109, "07081804"), (1111111111, "14050471"),
                      (1234567890, "89005924"), (2000000000, "69279037"), (20000000000, "65353130")):
        assert tf.code_at(RFC_SECRET, tf.current_step(at)) == eight[-6:]


def test_code_window_typing_and_drift():
    at = 1111111111
    code = tf.code_at(RFC_SECRET, tf.current_step(at))
    assert tf.matching_step(RFC_SECRET, code, at) == tf.current_step(at)
    assert tf.matching_step(RFC_SECRET, f"{code[:3]} {code[3:]}", at) == tf.current_step(at)   # typed with a space
    assert tf.matching_step(RFC_SECRET, code, at + 30) == tf.current_step(at)                 # phone 30 s behind
    assert tf.matching_step(RFC_SECRET, code, at + 90) is None                                # too old
    assert tf.matching_step(RFC_SECRET, "12345", at) is None
    assert tf.matching_step(RFC_SECRET, "", at) is None


def test_new_keys_links_and_recovery_codes():
    secret = tf.new_secret()
    assert len(secret) == 32 and set(secret) <= set("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")
    assert tf.new_secret() != secret
    assert tf.code_at(tf.grouped(secret), 1) == tf.code_at(secret, 1)       # the spaced key still works
    uri = tf.otpauth_uri(secret, "asha@studio.in")
    assert uri.startswith("otpauth://totp/Gamaa%20ERP%3Aasha%40studio.in?secret=")
    assert "issuer=Gamaa%20ERP" in uri and "digits=6" in uri and "period=30" in uri
    codes = tf.new_recovery_codes()
    assert len(codes) == 10 and len(set(codes)) == 10
    for c in codes:
        assert len(c) == 9 and c[4] == "-" and set(c.replace("-", "")) <= set(tf.RECOVERY_ALPHABET)
        assert tf.looks_like_recovery(c) and tf.looks_like_recovery(c.upper().replace("-", " "))
        assert tf.recovery_hash(c) == tf.recovery_hash(c.upper().replace("-", ""))
    assert not tf.looks_like_recovery("123456") and not tf.looks_like_recovery("123 456")
    assert tf.looks_like_recovery("2345-6789")                 # an all-digit recovery code still counts


def test_key_is_sealed_with_the_server_key(monkeypatch):
    monkeypatch.setenv("AUDIT_HMAC_KEY", "unit-test-key-0123456789abcdef")
    sealed = tf.seal(RFC_SECRET)
    assert RFC_SECRET not in sealed and tf.unseal(sealed) == RFC_SECRET
    monkeypatch.setenv("AUDIT_HMAC_KEY", "another-key-0123456789abcdef")
    with pytest.raises(tf.TwoFactorUnavailable):
        tf.unseal(sealed)                                  # a copied database alone gives nothing
    monkeypatch.delenv("AUDIT_HMAC_KEY")
    assert tf.available() is False
    with pytest.raises(tf.TwoFactorUnavailable):
        tf.seal(RFC_SECRET)


def _request(path, method="POST"):
    return Request({"type": "http", "method": method, "path": path, "headers": [],
                    "client": ("203.0.113.20", 4321), "scheme": "https", "server": ("gamaa.in", 443)})


def test_sign_in_with_two_step(monkeypatch):
    import core.audit as audit_module
    import core.db as db_module
    import core.deps as deps_module
    import core.notifications as notifications_module
    import routes.auth as auth_routes
    import routes.notifications as notification_routes
    import routes.two_factor as tf_routes
    from models.user import LoginPasswordIn

    monkeypatch.setenv("AUDIT_HMAC_KEY", "unit-test-key-0123456789abcdef")
    monkeypatch.setenv("ENV", "dev")
    org = f"org_test_{uuid.uuid4().hex[:8]}"
    email = f"asha_{org}@studio.test"
    me = {"user_id": f"asha_{org}", "org_id": org, "email": email, "name": "Asha", "role": "Designer",
          "approval_status": "approved", "is_active": True,
          "password_hash": auth_routes.hash_password("Correct-horse-9")}
    admin = {"user_id": f"admin_{org}", "org_id": org, "name": "Ravi", "role": "Admin",
             "approval_status": "approved", "is_active": True, "permissions": ["*.*"]}
    acting = {"as": me}

    async def current(*_a, **_k):
        return dict(acting["as"])

    async def no_email(_docs):
        return None

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, audit_module, auth_routes, deps_module, tf_routes,
                       notifications_module, notification_routes):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(tf_routes, "require_user", current)
        monkeypatch.setattr(notifications_module, "_queue_email", no_email)
        await db.organizations.insert_one({"org_id": org, "name": "Test studio", "is_active": True})
        await db.users.insert_many([dict(me), dict(admin)])

        def req(path, session=None):
            r = _request(path)
            r.state.auth_session = session or {"session_token": "x", "created_at": now_utc() - timedelta(hours=2)}
            return r

        async def sign_in():
            return await auth_routes.login_password(
                LoginPasswordIn(identifier=email, password="Correct-horse-9"), Response(), req("/api/auth/login-password"))

        async def verify(challenge, code):
            return await tf_routes.verify_two_factor(
                tf_routes.TwoFactorVerifyIn(challenge=challenge, code=code), Response(),
                req("/api/auth/two-factor/verify"))

        async def fail(coro, status):
            with pytest.raises(HTTPException) as err:
                await coro
            assert err.value.status_code == status, err.value.detail
            return err.value.detail

        try:
            # Off: the password alone signs in, as before.
            plain = await sign_in()
            assert plain["user"]["user_id"] == me["user_id"] and "password_hash" not in plain["user"]

            # Set up: the password is asked again, then a code from the app turns it on.
            status = await tf_routes.two_factor_status(req("/api/auth/two-factor"))
            assert status["available"] and not status["enabled"] and status["needs_password"]
            await fail(tf_routes.two_factor_setup(tf_routes.TwoFactorSetupIn(password="wrong"),
                                                  req("/api/auth/two-factor/setup")), 400)
            setup = await tf_routes.two_factor_setup(tf_routes.TwoFactorSetupIn(password="Correct-horse-9"),
                                                     req("/api/auth/two-factor/setup"))
            secret = setup["key"].replace(" ", "")
            assert setup["uri"].startswith("otpauth://totp/") and setup["account"] == email
            row = await db.user_two_factor.find_one({"user_id": me["user_id"]})
            assert secret not in str(row)                                   # stored sealed
            await fail(tf_routes.two_factor_enable(tf_routes.TwoFactorCodeIn(code="000000"),
                                                   req("/api/auth/two-factor/enable")), 400)
            step = tf.current_step()
            on = await tf_routes.two_factor_enable(tf_routes.TwoFactorCodeIn(code=tf.code_at(secret, step)),
                                                   req("/api/auth/two-factor/enable"))
            recovery = on["recovery_codes"]
            assert on["enabled"] and len(recovery) == 10
            row = await db.user_two_factor.find_one({"user_id": me["user_id"]})
            assert all(c not in str(row) for c in recovery)                 # only hashes kept

            # Sign in: the password gives a challenge, not a session.
            sessions_before = await db.user_sessions.count_documents({"user_id": me["user_id"]})
            first = await sign_in()
            assert first["two_factor_required"] and "user" not in first and "session_token" not in first
            assert await db.user_sessions.count_documents({"user_id": me["user_id"]}) == sessions_before
            stored = await db.two_factor_challenges.find_one({"user_id": me["user_id"]})
            assert first["challenge"] not in str(stored)                    # only its hash is stored

            # The code used to turn it on cannot be used again (one use per code).
            assert "4 tries left" in await fail(verify(first["challenge"], tf.code_at(secret, step)), 400)
            await fail(verify("x" * 43, tf.code_at(secret, step + 1)), 410)  # unknown challenge
            done = await verify(first["challenge"], tf.code_at(secret, step + 1))
            assert done["user"]["user_id"] == me["user_id"]
            assert await db.user_sessions.count_documents({"user_id": me["user_id"]}) == sessions_before + 1
            await fail(verify(first["challenge"], tf.code_at(secret, step + 1)), 410)  # challenge used up

            # A recovery code works once, and the person is told how many are left.
            second = await sign_in()
            out = await verify(second["challenge"], recovery[0].upper())
            assert out["recovery_codes_left"] == 9
            third = await sign_in()
            await fail(verify(third["challenge"], recovery[0]), 400)

            # Five wrong codes end the challenge and warn the person in the bell.
            for _ in range(3):
                await fail(verify(third["challenge"], "000000"), 400)
            await fail(verify(third["challenge"], "000000"), 410)
            notes = [n["title"] async for n in db.notifications.find({"user_id": me["user_id"]})]
            assert "Wrong sign-in codes for your account" in notes
            # ... and the person is now locked out of codes for 15 minutes, until an admin unlocks.
            fourth = await sign_in()
            await fail(verify(fourth["challenge"], recovery[1]), 429)
            await auth_routes._clear_lockout_for_user(me)
            assert (await verify(fourth["challenge"], recovery[1]))["user"]

            # An expired challenge asks for the password again.
            fifth = await sign_in()
            await db.two_factor_challenges.update_one(
                {"user_id": me["user_id"]}, {"$set": {"expires_at": now_utc() - timedelta(seconds=1)}})
            await fail(verify(fifth["challenge"], recovery[2]), 410)

            # New recovery codes replace the old ones.
            fresh = await tf_routes.two_factor_new_recovery_codes(
                tf_routes.TwoFactorCodeIn(code=recovery[2]), req("/api/auth/two-factor/recovery-codes"))
            sixth = await sign_in()
            await fail(verify(sixth["challenge"], recovery[3]), 400)
            assert (await verify(sixth["challenge"], fresh["recovery_codes"][0]))["user"]

            # Support access can never change it.
            await fail(tf_routes.two_factor_disable(
                tf_routes.TwoFactorCodeIn(code=fresh["recovery_codes"][1], password="Correct-horse-9"),
                req("/api/auth/two-factor/disable", {"session_token": "x", "impersonated_org_id": org,
                                                     "impersonation_mode": "write",
                                                     "impersonation_expires_at": now_utc() + timedelta(hours=1)})), 403)

            # The admin reset: own account refused; someone else's signs them out everywhere.
            acting["as"] = admin
            await fail(tf_routes.admin_reset_two_factor(admin["user_id"], req("/x")), 400)
            assert (await tf_routes.admin_reset_two_factor(me["user_id"], req("/x")))["reset"]
            assert await db.user_sessions.count_documents({"user_id": me["user_id"]}) == 0
            assert not await tf_routes.two_factor_enabled(me["user_id"])
            await fail(tf_routes.admin_reset_two_factor(me["user_id"], req("/x")), 409)
            acting["as"] = me
            assert (await sign_in())["user"]["user_id"] == me["user_id"]   # password alone again

            # Turning it off needs the password and a current code.
            setup = await tf_routes.two_factor_setup(tf_routes.TwoFactorSetupIn(password="Correct-horse-9"),
                                                     req("/api/auth/two-factor/setup"))
            secret = setup["key"].replace(" ", "")
            await tf_routes.two_factor_enable(tf_routes.TwoFactorCodeIn(code=tf.code_at(secret, tf.current_step())),
                                              req("/api/auth/two-factor/enable"))
            await fail(tf_routes.two_factor_disable(
                tf_routes.TwoFactorCodeIn(code=tf.code_at(secret, tf.current_step() + 1), password="nope"),
                req("/api/auth/two-factor/disable")), 400)
            off = await tf_routes.two_factor_disable(
                tf_routes.TwoFactorCodeIn(code=tf.code_at(secret, tf.current_step() + 1), password="Correct-horse-9"),
                req("/api/auth/two-factor/disable"))
            assert off == {"enabled": False}
            actions = {a["action"] async for a in db.audit_log.find({"org_id": org}, {"_id": 0})}
            assert {"auth.two_factor_enabled", "auth.two_factor_disabled", "auth.two_factor_failed",
                    "auth.two_factor_recovery_codes", "user.two_factor_reset", "auth.login"} <= actions
        finally:
            uids = [me["user_id"], admin["user_id"]]
            for coll in ("user_sessions", "user_two_factor", "two_factor_challenges", "notifications"):
                await db[coll].delete_many({"user_id": {"$in": uids}})
            await db.login_attempts.delete_many({"identifier": {"$in": [email, f"2fa:{me['user_id']}".lower()]}})
            await db.users.delete_many({"user_id": {"$in": uids}})
            await db.organizations.delete_many({"org_id": org})
            await db.audit_log.delete_many({"org_id": org})
            await db.audit_chain.delete_many({"chain": org})
            client.close()

    asyncio.run(main())


def test_alert_check_says_nothing_while_locked(monkeypatch):
    import core.db as db_module
    import core.deps as deps_module
    import routes.notifications as notification_routes

    org = f"org_test_{uuid.uuid4().hex[:8]}"
    me = {"user_id": f"me_{org}", "org_id": org, "role": "Designer", "approval_status": "approved",
          "is_active": True}

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, deps_module, notification_routes):
            monkeypatch.setattr(module, "db", db)
        await db.organizations.insert_one({"org_id": org, "name": "Test studio", "is_active": True})
        await db.users.insert_one(dict(me))
        token = f"tok_{org}"
        from core.helpers import session_digest
        await db.user_sessions.insert_one({
            "user_id": me["user_id"], "session_token": session_digest(token), "created_at": now_utc(),
            "expires_at": now_utc() + timedelta(days=1), "pin_required": True,
            "last_seen_at": now_utc(), "user_agent": "test"})
        await db.notifications.insert_many([
            {"id": f"n1_{org}", "user_id": me["user_id"], "org_id": org, "title": "Invoice INV-7 is due",
             "body": "Rs 40,000 from Mehta", "link": "/invoices", "read": False, "created_at": "2026-12-04T10:00:00"},
            {"id": f"n2_{org}", "user_id": me["user_id"], "org_id": org, "title": "Old", "body": "",
             "read": True, "created_at": "2026-12-03T10:00:00"},
            {"id": f"n3_{org}", "user_id": f"someone_{org}", "org_id": org, "title": "Not mine",
             "read": False, "created_at": "2026-12-04T11:00:00"},
        ])
        try:
            def req():
                return Request({"type": "http", "method": "GET", "path": "/api/notifications/alert-check",
                                "headers": [], "client": ("203.0.113.30", 1), "scheme": "https",
                                "server": ("gamaa.in", 443)})
            locked = await notification_routes.alert_check(req(), token, None)
            assert locked == {"unread_count": 1, "newest_unread_at": "2026-12-04T10:00:00",
                              "locked": True, "items": []}                 # no titles behind the PIN
            session = await db.user_sessions.find_one({"session_token": session_digest(token)})
            assert "pin_unlocked_until" not in session                     # checking never unlocks
            await db.user_sessions.update_one({"session_token": session_digest(token)},
                                              {"$set": {"pin_unlocked_until": now_utc() + timedelta(minutes=5)}})
            open_ = await notification_routes.alert_check(req(), token, None)
            assert open_["locked"] is False
            assert [(n["id"], n["title"], n["link"]) for n in open_["items"]] == [
                (f"n1_{org}", "Invoice INV-7 is due", "/invoices")]
            with pytest.raises(HTTPException) as err:
                await notification_routes.alert_check(req(), "wrong-token", None)
            assert err.value.status_code == 401
        finally:
            await db.notifications.delete_many({"org_id": org})
            await db.user_sessions.delete_many({"user_id": me["user_id"]})
            await db.users.delete_many({"org_id": org})
            await db.organizations.delete_many({"org_id": org})
            client.close()

    asyncio.run(main())


def test_google_sign_in_asks_for_the_code_too(monkeypatch):
    """Google confirming the account is the first step only: no session until the code."""
    import core.audit as audit_module
    import core.db as db_module
    import core.deps as deps_module
    import routes.auth as auth_routes
    import routes.two_factor as tf_routes
    import server

    monkeypatch.setenv("AUDIT_HMAC_KEY", "unit-test-key-0123456789abcdef")
    org = f"org_test_{uuid.uuid4().hex[:8]}"
    email = f"g_{org}@studio.test"
    me = {"user_id": f"g_{org}", "org_id": org, "email": email, "name": "Gita", "role": "Designer",
          "approval_status": "approved", "is_active": True, "auth_type": "google"}

    class _Answer:
        status_code = 200

        def json(self):
            return {"email": email, "name": "Gita", "picture": None, "session_token": f"google-token-{org}"}

    class _Client:
        def __init__(self, *_a, **_k):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_a):
            return False

        async def get(self, *_a, **_k):
            return _Answer()

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, audit_module, auth_routes, deps_module, tf_routes, server):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(server.httpx, "AsyncClient", _Client)
        await db.organizations.insert_one({"org_id": org, "name": "Test studio", "is_active": True})
        await db.users.insert_one(dict(me))
        secret = tf.new_secret()
        await db.user_two_factor.insert_one({"user_id": me["user_id"], "enabled": True,
                                             "secret_enc": tf.seal(secret), "recovery_hashes": []})
        try:
            async def body():
                return {"session_id": "abc"}
            request = _request("/api/auth/session")
            monkeypatch.setattr(request, "json", body)
            response = Response()
            out = await server.create_session(request, response)
            assert out["two_factor_required"] and out["method"] == "google" and "user" not in out
            assert await db.user_sessions.count_documents({"user_id": me["user_id"]}) == 0
            assert "set-cookie" not in response.headers                         # no session cookie yet
            assert (await db.users.find_one({"user_id": me["user_id"]})).get("last_login") is None
            done = await tf_routes.verify_two_factor(
                tf_routes.TwoFactorVerifyIn(challenge=out["challenge"], code=tf.code_at(secret, tf.current_step())),
                Response(), _request("/api/auth/two-factor/verify"))
            assert done["user"]["email"] == email
            assert await db.user_sessions.count_documents({"user_id": me["user_id"]}) == 1
            row = await db.audit_log.find_one({"org_id": org, "action": "auth.login"})
            assert row["meta"]["method"] == "google" and row["meta"]["two_factor"] == "authenticator"
        finally:
            for coll in ("user_sessions", "user_two_factor", "two_factor_challenges"):
                await db[coll].delete_many({"user_id": me["user_id"]})
            await db.users.delete_many({"org_id": org})
            await db.organizations.delete_many({"org_id": org})
            await db.audit_log.delete_many({"org_id": org})
            await db.audit_chain.delete_many({"chain": org})
            client.close()

    asyncio.run(main())


def test_studio_can_ask_admins_to_use_two_step(monkeypatch):
    """The admin rule: only an admin who uses two-step can turn it on; admins
    without it are told on every page (nobody is locked out); staff are not affected."""
    import core.audit as audit_module
    import core.db as db_module
    import core.notifications as notifications_module
    import routes.two_factor as tf_routes

    monkeypatch.setenv("AUDIT_HMAC_KEY", "unit-test-key-0123456789abcdef")
    org = f"org_test_{uuid.uuid4().hex[:8]}"
    admin = {"user_id": f"admin_{org}", "org_id": org, "name": "Ravi", "role": "Admin",
             "approval_status": "approved", "is_active": True, "permissions": ["*.*"]}
    other_admin = {"user_id": f"admin2_{org}", "org_id": org, "name": "Meera", "role": "Admin",
                   "approval_status": "approved", "is_active": True, "permissions": ["*.*"]}
    staff = {"user_id": f"staff_{org}", "org_id": org, "name": "Asha", "role": "Designer",
             "approval_status": "approved", "is_active": True}
    acting = {"as": admin}

    async def current(*_a, **_k):
        return dict(acting["as"])

    async def no_email(_docs):
        return None

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, audit_module, tf_routes, notifications_module):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(tf_routes, "require_user", current)
        monkeypatch.setattr(notifications_module, "_queue_email", no_email)
        await db.organizations.insert_one({"org_id": org, "name": "Test studio", "is_active": True})
        await db.users.insert_many([dict(admin), dict(other_admin), dict(staff)])

        def req():
            r = _request("/api/auth/two-factor/policy", "PUT")
            r.state.auth_session = {"session_token": "x", "created_at": now_utc()}
            return r

        async def status():
            return await tf_routes.two_factor_status(req())

        try:
            assert (await status())["required_for_you"] is False
            # Turning it on without using two-step yourself is refused.
            with pytest.raises(HTTPException) as err:
                await tf_routes.set_two_factor_policy(tf_routes.TwoFactorPolicyIn(admins_must_use=True), req())
            assert err.value.status_code == 409
            await db.user_two_factor.insert_one({"user_id": admin["user_id"], "enabled": True,
                                                 "secret_enc": tf.seal(tf.new_secret()), "recovery_hashes": []})
            out = await tf_routes.set_two_factor_policy(tf_routes.TwoFactorPolicyIn(admins_must_use=True), req())
            assert out == {"admins_must_use": True}
            mine = await status()
            assert mine["admins_must_use"] and mine["is_admin"] and not mine["required_for_you"]
            acting["as"] = other_admin
            assert (await status())["required_for_you"] is True          # reminded until set up
            acting["as"] = staff
            assert (await status())["required_for_you"] is False         # staff are not affected
            with pytest.raises(HTTPException) as err:
                await tf_routes.set_two_factor_policy(tf_routes.TwoFactorPolicyIn(admins_must_use=False), req())
            assert err.value.status_code == 403
            notes = [n["user_id"] async for n in db.notifications.find({"org_id": org})]
            assert other_admin["user_id"] in notes
            # Turning it off needs no code, and both changes are recorded.
            acting["as"] = admin
            await tf_routes.set_two_factor_policy(tf_routes.TwoFactorPolicyIn(admins_must_use=False), req())
            acting["as"] = other_admin
            assert (await status())["required_for_you"] is False
            rows = [a["meta"]["admins_must_use"] async for a in
                    db.audit_log.find({"org_id": org, "action": "org.two_factor_policy"})]
            assert rows == [True, False]
        finally:
            uids = [admin["user_id"], other_admin["user_id"], staff["user_id"]]
            for coll in ("user_two_factor", "notifications"):
                await db[coll].delete_many({"user_id": {"$in": uids}})
            await db.notifications.delete_many({"org_id": org})
            await db.users.delete_many({"org_id": org})
            await db.organizations.delete_many({"org_id": org})
            await db.audit_log.delete_many({"org_id": org})
            await db.audit_chain.delete_many({"chain": org})
            client.close()

    asyncio.run(main())
