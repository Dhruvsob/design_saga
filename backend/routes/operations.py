"""Cross-project Studio Operations overview — Open Snags, Pending Client
Approvals, and Latest Issued Drawings in one tenant- and permission-scoped hub.
"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request

from core.access_control import project_visibility_query
from core.deps import require_user
from core.features import require_module
from core.rbac import has_permission
from core.scoped_db import sdb

router = APIRouter()


@router.get("/operations/overview")
async def operations_overview(
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "projects")
    if not has_permission(user, "projects.read"):
        raise HTTPException(status_code=403, detail="Missing permission: projects.read")

    vis_query = await project_visibility_query(user)
    projects = await sdb.projects.find(
        {"$and": [vis_query, {"archived": {"$ne": True}}]},
        {"_id": 0, "id": 1, "name": 1, "client_name": 1, "stage": 1},
    ).to_list(300)
    pmap = {p["id"]: p for p in projects if p.get("id")}
    pids = list(pmap.keys())
    if not pids:
        return {
            "summary": {"open_snags": 0, "pending_approvals": 0, "awaiting_drawings": 0, "projects": 0},
            "snags": [],
            "approvals": [],
            "drawings": [],
        }

    snag_rows = await sdb.snags.find(
        {"project_id": {"$in": pids}, "status": {"$in": ["open", "fixed"]}},
        {"_id": 0, "id": 1, "number": 1, "project_id": 1, "title": 1, "area": 1,
         "priority": 1, "status": 1, "due_date": 1, "assignee_name": 1, "vendor_name": 1,
         "created_at": 1},
    ).sort("created_at", -1).to_list(200)

    approval_rows = await sdb.approvals.find(
        {"project_id": {"$in": pids}, "status": "pending"},
        {"_id": 0, "id": 1, "project_id": 1, "kind": 1, "title": 1, "rev": 1,
         "requested_at": 1, "requested_by_name": 1, "amount": 1, "days": 1},
    ).sort("requested_at", -1).to_list(200)

    can_drawings = has_permission(user, "files.read")
    drawing_rows = []
    awaiting_drawings = 0
    if can_drawings:
        raw_drawings = await sdb.drawings.find(
            {"project_id": {"$in": pids}, "archived": {"$ne": True}},
            {"_id": 0, "id": 1, "project_id": 1, "number": 1, "title": 1,
             "discipline": 1, "revisions": 1, "updated_at": 1},
        ).sort("updated_at", -1).to_list(200)
        for d in raw_drawings:
            revs = d.get("revisions") or []
            cur = revs[-1] if revs else None
            if not cur:
                continue
            status = cur.get("status")
            if status == "issued":
                awaiting_drawings += 1
            drawing_rows.append({
                "id": d.get("id"),
                "project_id": d.get("project_id"),
                "project_name": (pmap.get(d.get("project_id")) or {}).get("name") or "Project",
                "number": d.get("number"),
                "title": d.get("title"),
                "discipline": d.get("discipline"),
                "rev": cur.get("rev"),
                "purpose": cur.get("purpose"),
                "status": status,
                "issued_on": cur.get("issued_on"),
            })

    snags = [
        {**s, "project_name": (pmap.get(s.get("project_id")) or {}).get("name") or "Project"}
        for s in snag_rows
    ]
    approvals = [
        {**a, "project_name": (pmap.get(a.get("project_id")) or {}).get("name") or "Project"}
        for a in approval_rows
    ]

    return {
        "summary": {
            "open_snags": len(snags),
            "pending_approvals": len(approvals),
            "awaiting_drawings": awaiting_drawings,
            "projects": len(pids),
        },
        "snags": snags,
        "approvals": approvals,
        "drawings": drawing_rows[:120],
        "can_view_drawings": can_drawings,
    }
