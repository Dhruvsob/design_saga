"""Regression tests for the personal inactivity PIN lock."""
import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

import routes.auth as auth
from core.helpers import now_utc
from core.session_lock import (
    PIN_TIMEOUT_SECONDS,
    app_pin_length,
    enforce_session_pin,
    session_is_recent,
    session_pin_locked,
)
from routes.auth import _validate_app_pin, _validate_new_app_pin


NOW = datetime(2026, 10, 25, 12, 0, tzinfo=timezone.utc)


def test_pin_inactivity_timeout_is_five_minutes():
    assert PIN_TIMEOUT_SECONDS == 300


def test_pin_lock_is_fail_closed_when_unlock_lease_is_missing_or_expired():
    assert session_pin_locked({"pin_required": True}, at=NOW) is True
    assert session_pin_locked({
        "pin_required": True,
        "pin_unlocked_until": NOW - timedelta(seconds=1),
    }, at=NOW) is True


def test_pin_lock_allows_only_a_live_unlock_lease():
    assert session_pin_locked({
        "pin_required": True,
        "pin_unlocked_until": NOW + timedelta(seconds=1),
    }, at=NOW) is False
    assert session_pin_locked({"pin_required": False}, at=NOW) is False
    assert session_pin_locked({}, at=NOW) is False


def test_pin_lock_accepts_iso_dates_and_rejects_invalid_dates():
    assert session_pin_locked({
        "pin_required": True,
        "pin_unlocked_until": (NOW + timedelta(seconds=1)).isoformat(),
    }, at=NOW) is False
    assert session_pin_locked({
        "pin_required": True,
        "pin_unlocked_until": "not-a-date",
    }, at=NOW) is True


def test_pin_must_be_four_or_six_numeric_digits():
    assert _validate_app_pin("0123") == "0123"
    assert _validate_app_pin("012345") == "012345"
    for invalid in ("123", "12345", "1234567", "12a456", "", None):
        with pytest.raises(HTTPException) as exc:
            _validate_app_pin(invalid)
        assert exc.value.status_code == 400


def test_new_pin_rejects_shared_or_predictable_defaults_without_breaking_unlock_validation():
    assert _validate_app_pin("1234") == "1234"
    assert _validate_app_pin("123456") == "123456"
    for weak in ("1234", "123456", "0000", "999999"):
        with pytest.raises(HTTPException) as exc:
            _validate_new_app_pin(weak)
        assert exc.value.status_code == 400
    assert _validate_new_app_pin("4826") == "4826"
    assert _validate_new_app_pin("482615") == "482615"


def test_recent_login_window_is_bounded_and_rejects_future_timestamps():
    assert session_is_recent({"created_at": NOW - timedelta(minutes=9)}, at=NOW)
    assert session_is_recent({"created_at": NOW - timedelta(minutes=11)}, at=NOW) is False
    assert session_is_recent({"created_at": NOW + timedelta(seconds=1)}, at=NOW) is False
    assert session_is_recent({}, at=NOW) is False


def test_server_guard_blocks_expired_pin_session():
    request = SimpleNamespace(state=SimpleNamespace(auth_session={
        "pin_required": True,
        "pin_unlocked_until": datetime.now(timezone.utc) - timedelta(seconds=1),
    }))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(enforce_session_pin(request))
    assert exc.value.status_code == 423


def test_server_guard_requires_pin_setup_before_business_access():
    request = SimpleNamespace(state=SimpleNamespace(auth_session={
        "pin_required": True,
        "pin_setup_required": True,
    }))
    with pytest.raises(HTTPException) as exc:
        asyncio.run(enforce_session_pin(request))
    assert exc.value.status_code == 428
    assert "personal App PIN" in exc.value.detail


def test_server_guard_allows_unlocked_or_non_pin_session():
    unlocked = SimpleNamespace(state=SimpleNamespace(auth_session={
        "pin_required": True,
        "pin_unlocked_until": datetime.now(timezone.utc) + timedelta(seconds=30),
    }))
    ordinary = SimpleNamespace(state=SimpleNamespace(auth_session={}))
    asyncio.run(enforce_session_pin(unlocked))
    asyncio.run(enforce_session_pin(ordinary))


def test_incorrect_pin_attempts_are_counted_and_lock_after_five(monkeypatch):
    class Locks:
        def __init__(self):
            self.doc = {
                "user_id": "user_a", "enabled": True,
                "pin_hash": auth.hash_password("654321"), "failed_attempts": 0,
            }

        async def find_one(self, query, _projection=None):
            if query.get("user_id") != self.doc["user_id"]:
                return None
            return dict(self.doc)

        async def update_one(self, _query, update):
            for key, amount in update.get("$inc", {}).items():
                self.doc[key] = int(self.doc.get(key) or 0) + amount
            self.doc.update(update.get("$set", {}))
            for key in update.get("$unset", {}):
                self.doc.pop(key, None)

    locks = Locks()
    monkeypatch.setattr(auth, "db", SimpleNamespace(user_app_locks=locks))
    user = {"user_id": "user_a"}

    for remaining in (4, 3, 2, 1):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(auth._verify_app_pin(user, "000000"))
        assert exc.value.status_code == 400   # wrong PIN must not look like a lost session
        assert f"{remaining} attempt(s) remaining" in exc.value.detail

    with pytest.raises(HTTPException) as exc:
        asyncio.run(auth._verify_app_pin(user, "000000"))
    assert exc.value.status_code == 429
    assert locks.doc["failed_attempts"] == 5
    assert locks.doc.get("locked_until") is not None


def test_admin_password_reset_revokes_sessions_lockout_and_app_pin(monkeypatch):
    class Collection:
        def __init__(self, deleted_count=0):
            self.queries = []
            self.deleted_count = deleted_count

        async def delete_many(self, query):
            self.queries.append(query)
            return SimpleNamespace(deleted_count=self.deleted_count)

        async def delete_one(self, query):
            self.queries.append(query)
            return SimpleNamespace(deleted_count=self.deleted_count)

    sessions = Collection(2)
    attempts = Collection(3)
    locks = Collection(1)
    monkeypatch.setattr(auth, "db", SimpleNamespace(
        user_sessions=sessions,
        login_attempts=attempts,
        user_app_locks=locks,
    ))

    reset = asyncio.run(auth.reset_user_security_after_admin_password_change({
        "user_id": "user_a",
        "email": "Person@Example.com",
        "employee_id": "DS0007",
    }))

    assert reset is True
    assert sessions.queries == [{"user_id": "user_a"}]
    assert attempts.queries == [{"identifier": {"$in": ["person@example.com", "ds0007", "2fa:user_a"]}}]
    assert locks.queries == [{"user_id": "user_a"}]


def test_stored_pin_length_is_reported_only_for_four_or_six_digits():
    assert app_pin_length({"pin_length": 4}) == 4
    assert app_pin_length({"pin_length": 6}) == 6
    assert app_pin_length({"pin_length": 5}) is None
    assert app_pin_length({"pin_length": "6"}) is None
    assert app_pin_length({}) is None
    assert app_pin_length(None) is None


def test_correct_pin_teaches_length_to_a_pin_saved_before_it_was_recorded(monkeypatch):
    class Locks:
        def __init__(self):
            self.doc = {"user_id": "user_a", "enabled": True,
                        "pin_hash": auth.hash_password("654321"), "failed_attempts": 2}

        async def find_one(self, query, _projection=None):
            return dict(self.doc) if query.get("user_id") == "user_a" else None

        async def update_one(self, _query, update):
            self.doc.update(update.get("$set", {}))
            for key in update.get("$unset", {}):
                self.doc.pop(key, None)

    locks = Locks()
    monkeypatch.setattr(auth, "db", SimpleNamespace(user_app_locks=locks))
    asyncio.run(auth._verify_app_pin({"user_id": "user_a"}, "654321"))
    assert locks.doc["pin_length"] == 6
    assert locks.doc["failed_attempts"] == 0


def test_setup_stores_and_reports_the_length_of_the_new_pin(monkeypatch):
    saved = {}

    class Locks:
        async def find_one(self, _query, _projection=None):
            return None

        async def update_one(self, _query, update, upsert=False):
            saved.update(update["$set"])

    class Sessions:
        async def update_many(self, *_args, **_kwargs):
            return None

        async def update_one(self, *_args, **_kwargs):
            return None

    async def current_user(*_args, **_kwargs):
        return {"user_id": "user_a", "org_id": "org_a"}

    async def no_op(*_args, **_kwargs):
        return None

    request = SimpleNamespace(state=SimpleNamespace(auth_session={
        "session_token": "session_a", "created_at": now_utc(),
    }))
    monkeypatch.setattr(auth, "db", SimpleNamespace(user_app_locks=Locks(), user_sessions=Sessions()))
    monkeypatch.setattr(auth, "get_current_user", current_user)
    monkeypatch.setattr(auth, "ensure_user_access", no_op)
    monkeypatch.setattr(auth, "audit", no_op)

    result = asyncio.run(auth.setup_app_pin(auth.AppPinSetupIn(pin="482615"), request))

    assert saved["pin_length"] == 6
    assert result["app_pin_length"] == 6


def test_unlock_response_carries_the_verified_pin_length(monkeypatch):
    class Locks:
        def __init__(self):
            self.doc = {"user_id": "user_a", "enabled": True,
                        "pin_hash": auth.hash_password("654321"), "pin_length": 6,
                        "failed_attempts": 0}

        async def find_one(self, _query, _projection=None):
            return dict(self.doc)

        async def update_one(self, _query, update):
            self.doc.update(update.get("$set", {}))
            for key in update.get("$unset", {}):
                self.doc.pop(key, None)

    class Sessions:
        async def update_one(self, *_args, **_kwargs):
            return None

    async def current_user(*_args, **_kwargs):
        return {"user_id": "user_a", "org_id": "org_a"}

    async def no_op(*_args, **_kwargs):
        return None

    request = SimpleNamespace(state=SimpleNamespace(auth_session={"session_token": "session_a"}))
    monkeypatch.setattr(auth, "db", SimpleNamespace(user_app_locks=Locks(), user_sessions=Sessions()))
    monkeypatch.setattr(auth, "get_current_user", current_user)
    monkeypatch.setattr(auth, "ensure_user_access", no_op)
    monkeypatch.setattr(auth, "audit", no_op)

    result = asyncio.run(auth.unlock_app_pin(auth.AppPinIn(pin="654321"), request))

    assert result["app_pin_length"] == 6
