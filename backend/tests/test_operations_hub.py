"""Unit tests for the cross-project Studio Operations Hub (/api/operations/overview)."""
import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from starlette.requests import Request

import routes.operations as ops


def _req():
    return Request({
        "type": "http", "method": "GET", "path": "/api/operations/overview",
        "headers": [], "client": ("127.0.0.1", 1234), "scheme": "http", "server": ("test", 80),
    })


class _Cursor:
    def __init__(self, rows):
        self._rows = list(rows)

    def sort(self, field, direction):
        self._rows.sort(key=lambda r: str(r.get(field) or ""), reverse=(direction < 0))
        return self

    async def to_list(self, limit):
        return self._rows[:limit]


class _Coll:
    def __init__(self, rows):
        self.rows = [dict(r) for r in rows]

    def find(self, query=None, _proj=None):
        query = query or {}
        out = []
        for r in self.rows:
            if "$and" in query:
                if query["$and"][1].get("archived") == {"$ne": True} and r.get("archived") is True:
                    continue
                out.append(r)
                continue
            ok = True
            for k, v in query.items():
                if isinstance(v, dict) and "$in" in v:
                    if r.get(k) not in v["$in"]:
                        ok = False
                elif isinstance(v, dict) and "$ne" in v:
                    if r.get(k) == v["$ne"]:
                        ok = False
                elif r.get(k) != v:
                    ok = False
            if ok:
                out.append(r)
        return _Cursor(out)


def _patch_ops(monkeypatch, user, projects, snags, approvals, drawings):
    async def fake_require_user(*_a, **_kw):
        return user

    async def fake_require_module(_u, _m):
        return None

    async def fake_vis(_u):
        return {}

    fake_sdb = SimpleNamespace(
        projects=_Coll(projects),
        snags=_Coll(snags),
        approvals=_Coll(approvals),
        drawings=_Coll(drawings),
    )
    monkeypatch.setattr(ops, "require_user", fake_require_user)
    monkeypatch.setattr(ops, "require_module", fake_require_module)
    monkeypatch.setattr(ops, "project_visibility_query", fake_vis)
    monkeypatch.setattr(ops, "sdb", fake_sdb)


def test_operations_requires_projects_read(monkeypatch):
    _patch_ops(monkeypatch, {"user_id": "u1", "permissions": []}, [], [], [], [])
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ops.operations_overview(_req()))
    assert exc.value.status_code == 403


def test_operations_aggregates_and_hides_drawings_without_files_read(monkeypatch):
    _patch_ops(
        monkeypatch,
        {"user_id": "u1", "permissions": ["projects.read"]},
        projects=[{"id": "p1", "name": "Villa A"}, {"id": "p2", "name": "Archived", "archived": True}],
        snags=[
            {"id": "s1", "project_id": "p1", "title": "Chip", "status": "open", "created_at": "2026-12-01"},
            {"id": "s2", "project_id": "p1", "title": "Done", "status": "closed", "created_at": "2026-12-02"},
            {"id": "s3", "project_id": "p2", "title": "Old", "status": "open", "created_at": "2026-12-03"},
        ],
        approvals=[{"id": "a1", "project_id": "p1", "title": "Marble", "status": "pending", "requested_at": "2026-12-01"}],
        drawings=[{"id": "d1", "project_id": "p1", "number": "A-01", "revisions": [{"rev": "R1", "status": "issued"}]}],
    )
    res = asyncio.run(ops.operations_overview(_req()))
    assert res["summary"] == {"open_snags": 1, "pending_approvals": 1, "awaiting_drawings": 0, "projects": 1}
    assert res["snags"][0]["project_name"] == "Villa A"
    assert res["can_view_drawings"] is False and res["drawings"] == []


def test_operations_includes_drawings_with_files_read(monkeypatch):
    _patch_ops(
        monkeypatch,
        {"user_id": "u1", "permissions": ["projects.read", "files.read"]},
        projects=[{"id": "p1", "name": "Villa A"}],
        snags=[],
        approvals=[],
        drawings=[{"id": "d1", "project_id": "p1", "number": "A-01", "title": "Plan",
                   "revisions": [{"rev": "R0", "status": "draft"}, {"rev": "R1", "status": "issued"}],
                   "updated_at": "2026-12-01"}],
    )
    res = asyncio.run(ops.operations_overview(_req()))
    assert res["can_view_drawings"] is True
    assert res["summary"]["awaiting_drawings"] == 1
    assert res["drawings"][0]["rev"] == "R1"
    assert res["drawings"][0]["project_name"] == "Villa A"
