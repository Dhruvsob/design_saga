"""Unit tests for HolidayUpdate date editing and bulk kind validation."""
import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from starlette.requests import Request

import routes.holidays as hol


def _req(path="/api/holidays"):
    return Request({
        "type": "http", "method": "PATCH", "path": path,
        "headers": [], "client": ("127.0.0.1", 1234), "scheme": "http", "server": ("test", 80),
    })


class _Coll:
    def __init__(self, rows):
        self.rows = [dict(r) for r in rows]

    async def find_one(self, query, _proj=None):
        for r in self.rows:
            if all(r.get(k) == v for k, v in query.items()):
                return dict(r)
        return None

    async def update_one(self, query, update):
        for r in self.rows:
            if all(r.get(k) == v for k, v in query.items()):
                r.update(update.get("$set", {}))
                return SimpleNamespace(matched_count=1)
        return SimpleNamespace(matched_count=0)


def test_holiday_update_accepts_date_change(monkeypatch):
    async def fake_user(*_a, **_kw):
        return {"user_id": "u1", "permissions": ["*.*"]}

    async def fake_audit(*_a, **_kw):
        return None

    coll = _Coll([{"id": "h1", "date": "2026-01-25", "name": "Republic Day", "kind": "national"}])
    monkeypatch.setattr(hol, "require_user", fake_user)
    monkeypatch.setattr(hol, "audit", fake_audit)
    monkeypatch.setattr(hol, "sdb", SimpleNamespace(holidays=coll))

    res = asyncio.run(hol.update_holiday("h1", hol.HolidayUpdate(date="2026-01-26"), _req("/api/holidays/h1")))
    assert res["date"] == "2026-01-26"


def test_holiday_bulk_rejects_invalid_kind(monkeypatch):
    async def fake_user(*_a, **_kw):
        return {"user_id": "u1", "permissions": ["*.*"]}

    monkeypatch.setattr(hol, "require_user", fake_user)
    monkeypatch.setattr(hol, "sdb", SimpleNamespace(holidays=_Coll([])))

    payload = hol.HolidayBulkIn(
        year=2026,
        holidays=[hol.HolidayIn(date="2026-01-26", name="Test", kind="invalid_kind")],
    )
    with pytest.raises(HTTPException) as exc:
        asyncio.run(hol.bulk_create(payload, _req("/api/holidays/bulk")))
    assert exc.value.status_code == 400
