"""Wave 5 tests: personal .ics calendar feed helpers, rate limits & bank rec guard."""
import asyncio
import hashlib
import pytest
from fastapi import HTTPException

from core import http_security
from routes import calendar as cal
from routes import finance_extras as fe


def test_ics_hash_is_sha256_not_plaintext():
    token = "secret-token-value-1234567890"
    hashed = cal._ics_hash(token)
    assert hashed == hashlib.sha256(token.encode("utf-8")).hexdigest()
    assert hashed != token


def test_ics_escape_and_fold():
    raw = "Client; Site, Visit\\1\nLine 2 " + ("A" * 100)
    esc = cal._ics_escape(raw)
    assert "\\;" in esc and "\\," in esc and "\\\\" in esc and "\\n" in esc
    folded = cal._ics_fold(f"SUMMARY:{esc}")
    for line in folded.split("\r\n"):
        assert len(line.encode("utf-8")) <= 74


def test_ics_event_timed_converts_ist_to_utc_and_emits_valarm():
    lines = cal._ics_event(
        "evt-1-2027-01-10",
        "Client review",
        "2027-01-10",
        start_time="10:30",
        end_time="11:30",
        description="Bring material board",
        location="Studio",
        reminder_minutes=30,
    )
    body = "\r\n".join(lines)
    # 10:30 IST = 05:00 UTC, 11:30 IST = 06:00 UTC
    assert "DTSTART:20270110T050000Z" in body
    assert "DTEND:20270110T060000Z" in body
    assert "BEGIN:VALARM" in body
    assert "TRIGGER:-PT30M" in body
    assert "LOCATION:Studio" in body


def test_ics_event_all_day_uses_exclusive_end_date():
    lines = cal._ics_event("task-1", "PO Follow-up", "2027-01-10", reminder_minutes=1440)
    body = "\r\n".join(lines)
    assert "DTSTART;VALUE=DATE:20270110" in body
    assert "DTEND;VALUE=DATE:20270111" in body
    assert "TRIGGER:-PT1440M" in body


def test_ics_feed_endpoint_is_rate_limited():
    matched = [
        (method, rx, bucket, limit) for method, rx, bucket, limit, _win in http_security.RATE_RULES
        if bucket == "calendar_ics" and method == "GET" and rx.match("/api/calendar/ics/abcdef123456789012345678")
    ]
    assert len(matched) == 1
    assert matched[0][3] <= 60


def test_bank_create_je_refuses_ignored_row(monkeypatch):
    async def fake_user(*_a, **_k):
        return {"user_id": "u1", "org_id": "org_1", "role": "Admin", "effective_permissions": ["*.*"]}

    class FakeRows:
        async def find_one(self, *_a, **_k):
            return {"id": "brow_1", "account_id": "bank_1", "status": "ignored", "amount": -1000.0, "date": "2027-01-05"}

    class FakeSdb:
        bank_statement_rows = FakeRows()

    monkeypatch.setattr(fe, "require_user", fake_user)
    monkeypatch.setattr(fe, "sdb", FakeSdb())
    payload = fe.BankCreateJEIn(counterpart_account_id="acc_1", narration="test")
    with pytest.raises(HTTPException) as exc:
        asyncio.run(fe.create_je_from_bank_row("brow_1", payload, None))
    assert exc.value.status_code == 409


def test_serve_ics_feed_imports_real_resolve_permissions():
    """Guard against ImportError inside serve_ics_feed (caught by Wave 8 E2E)."""
    import inspect
    from core.deps import resolve_permissions
    src = inspect.getsource(cal.serve_ics_feed)
    assert "resolve_permissions" in src
    assert callable(resolve_permissions)
