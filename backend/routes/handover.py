"""Project Handover, Warranty Register, Defect Liability Period (DLP) & After-Sales.

Reuses existing `snags` and `drawings` collections for live closure checks:
  - Marking a project handed over refuses HTTP 409 while unresolved snags
    ("open" or "fixed" awaiting verification) remain, unless a manager records
    an explicit override reason (audited).
  - Warranty manual URLs accept http:// or https:// only.
"""
from datetime import date as _date
from typing import Literal, Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request
from pydantic import Field

from core.access_control import get_visible_project
from core.audit import audit
from core.deps import require_user
from core.helpers import business_today, iso_now, new_id
from core.limits import MAX_LIST_ROWS
from core.rbac import has_any_permission, has_permission
from core.scoped_db import sdb
from models.base import FiniteModel

router = APIRouter()

DEFAULT_CHECKLIST = (
    ("final_walk", "Final inspection walk completed with client"),
    ("snags", "All snags rectified and verified closed"),
    ("as_built", "As-built drawings issued and archived"),
    ("manuals", "Product warranties and maintenance manuals shared"),
    ("billing", "Final invoice / settlement reconciled"),
    ("keys", "Keys, remotes and site access handed over"),
)


def _clean_opt(val: Optional[str]) -> Optional[str]:
    s = str(val or "").strip()
    return s or None


def _clean_url(val: Optional[str]) -> Optional[str]:
    s = str(val or "").strip()
    if not s:
        return None
    if not (s.startswith("https://") or s.startswith("http://")):
        raise HTTPException(status_code=400, detail="Manual URL must start with http:// or https://")
    return s[:500]


def _add_months(iso_day: str, months: int) -> Optional[str]:
    try:
        d = _date.fromisoformat(iso_day[:10])
    except ValueError:
        return None
    month_idx = (d.month - 1) + max(0, months)
    year = d.year + month_idx // 12
    month = month_idx % 12 + 1
    # Clamp day safely for shorter months (e.g. Jan 31 + 1 month -> Feb 28/29).
    for day in (d.day, 30, 29, 28):
        try:
            return _date(year, month, day).isoformat()
        except ValueError:
            continue
    return None


class ChecklistItemIn(FiniteModel):
    key: str = Field(min_length=1, max_length=40)
    label: str = Field(min_length=1, max_length=200)
    done: bool = False
    note: Optional[str] = Field(default=None, max_length=300)


class HandoverUpdateIn(FiniteModel):
    final_inspection_date: Optional[str] = None
    completion_certificate_date: Optional[str] = None
    dlp_months: Optional[int] = Field(default=None, ge=0, le=120)
    as_built_notes: Optional[str] = Field(default=None, max_length=2000)
    client_feedback_rating: Optional[int] = Field(default=None, ge=1, le=5)
    client_feedback_notes: Optional[str] = Field(default=None, max_length=2000)
    checklist: Optional[list[ChecklistItemIn]] = None


class HandoverCompleteIn(FiniteModel):
    override_open_snags: bool = False
    override_reason: Optional[str] = Field(default=None, max_length=500)


class WarrantyIn(FiniteModel):
    item_name: str = Field(min_length=1, max_length=160)
    vendor_name: Optional[str] = Field(default=None, max_length=120)
    model_or_serial: Optional[str] = Field(default=None, max_length=120)
    start_date: Optional[str] = None
    end_date: Optional[str] = None
    manual_url: Optional[str] = Field(default=None, max_length=500)
    notes: Optional[str] = Field(default=None, max_length=500)


class AfterSalesIn(FiniteModel):
    title: str = Field(min_length=2, max_length=200)
    description: Optional[str] = Field(default=None, max_length=2000)
    room: Optional[str] = Field(default=None, max_length=80)
    priority: Literal["low", "medium", "high"] = "medium"
    warranty_id: Optional[str] = None
    assigned_to_name: Optional[str] = Field(default=None, max_length=120)


class AfterSalesUpdateIn(FiniteModel):
    status: Optional[Literal["open", "in_progress", "resolved", "closed"]] = None
    priority: Optional[Literal["low", "medium", "high"]] = None
    assigned_to_name: Optional[str] = Field(default=None, max_length=120)
    resolution_note: Optional[str] = Field(default=None, max_length=1000)


def _default_package(project_id: str) -> dict:
    return {
        "project_id": project_id,
        "status": "in_progress",
        "final_inspection_date": None,
        "completion_certificate_date": None,
        "dlp_months": 12,
        "dlp_end_date": None,
        "as_built_notes": None,
        "client_feedback_rating": None,
        "client_feedback_notes": None,
        "checklist": [{"key": k, "label": label, "done": False, "note": None}
                      for k, label in DEFAULT_CHECKLIST],
        "warranties": [],
    }


async def _live_counts(project_id: str) -> dict:
    open_snags = await sdb.snags.count_documents(
        {"project_id": project_id, "status": {"$in": ["open", "fixed"]}})
    as_built_count = 0
    async for d in sdb.drawings.find({"project_id": project_id, "archived": {"$ne": True}},
                                     {"_id": 0, "revisions": 1}):
        if any(r.get("purpose") == "as_built" for r in (d.get("revisions") or [])):
            as_built_count += 1
    return {"unresolved_snags": open_snags, "as_built_drawings": as_built_count}


@router.get("/projects/{project_id}/handover")
async def get_handover(project_id: str, request: Request,
                       session_token: Optional[str] = Cookie(default=None),
                       authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1, "name": 1})
    pkg = await sdb.handover_packages.find_one({"project_id": project_id}, {"_id": 0})
    tickets = await sdb.after_sales_requests.find({"project_id": project_id}, {"_id": 0}) \
        .sort("created_at", -1).to_list(MAX_LIST_ROWS)
    return {
        "package": pkg or _default_package(project_id),
        "live": await _live_counts(project_id),
        "after_sales": tickets,
        "can_edit": has_permission(user, "projects.update"),
        "can_log_ticket": has_any_permission(user, "projects.update", "tasks.create", "tasks.update"),
    }


@router.put("/projects/{project_id}/handover")
async def save_handover(project_id: str, payload: HandoverUpdateIn, request: Request,
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "projects.update"):
        raise HTTPException(status_code=403, detail="Missing permission: projects.update")
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1})
    existing = await sdb.handover_packages.find_one({"project_id": project_id}, {"_id": 0})
    base = existing or _default_package(project_id)
    patch = payload.model_dump(exclude_unset=True)
    for dk in ("final_inspection_date", "completion_certificate_date"):
        if dk in patch and patch[dk]:
            try:
                _date.fromisoformat(str(patch[dk])[:10])
            except ValueError:
                raise HTTPException(status_code=400, detail=f"{dk} must be YYYY-MM-DD")
    if "checklist" in patch and patch["checklist"] is not None:
        patch["checklist"] = [
            {"key": item["key"], "label": item["label"].strip(),
             "done": bool(item["done"]), "note": _clean_opt(item.get("note"))}
            for item in patch["checklist"][:30]
        ]
    for tk in ("as_built_notes", "client_feedback_notes"):
        if tk in patch:
            patch[tk] = _clean_opt(patch[tk])
    merged = {**base, **patch}
    cert = merged.get("completion_certificate_date") or merged.get("final_inspection_date")
    months = int(merged.get("dlp_months") if merged.get("dlp_months") is not None else 12)
    merged["dlp_months"] = months
    merged["dlp_end_date"] = _add_months(cert, months) if cert else None
    merged["updated_at"] = iso_now()
    merged["updated_by"] = user["user_id"]
    merged["updated_by_name"] = user.get("name")
    if not existing:
        merged["id"] = new_id("hnd_")
        merged["created_at"] = merged["updated_at"]
    await sdb.handover_packages.update_one(
        {"project_id": project_id}, {"$set": merged}, upsert=True)
    await audit(user, "handover.update", target=project_id, target_type="project",
                meta={"status": merged.get("status"), "dlp_months": months})
    return await sdb.handover_packages.find_one({"project_id": project_id}, {"_id": 0})


@router.post("/projects/{project_id}/handover/complete")
async def complete_handover(project_id: str, payload: HandoverCompleteIn, request: Request,
                            session_token: Optional[str] = Cookie(default=None),
                            authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "projects.update"):
        raise HTTPException(status_code=403, detail="Missing permission: projects.update")
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1})
    live = await _live_counts(project_id)
    reason = _clean_opt(payload.override_reason)
    if live["unresolved_snags"] > 0:
        if not (payload.override_open_snags and reason and len(reason) >= 5):
            raise HTTPException(
                status_code=409,
                detail=f"{live['unresolved_snags']} unresolved snag(s) remain. Close them first, or record a manager override reason (min 5 characters).",
            )
    now = iso_now()
    existing = await sdb.handover_packages.find_one({"project_id": project_id}, {"_id": 0})
    base = existing or _default_package(project_id)
    cert_date = base.get("completion_certificate_date") or business_today().isoformat()
    months = int(base.get("dlp_months") if base.get("dlp_months") is not None else 12)
    updates = {
        **base,
        "id": base.get("id") or new_id("hnd_"),
        "status": "handed_over",
        "completion_certificate_date": cert_date,
        "dlp_end_date": _add_months(cert_date, months),
        "handed_over_at": now,
        "handed_over_by": user["user_id"],
        "handed_over_by_name": user.get("name"),
        "updated_at": now,
        **({"snag_override": {"unresolved_snags": live["unresolved_snags"], "reason": reason,
                              "by": user["user_id"], "at": now}} if live["unresolved_snags"] > 0 else {}),
    }
    await sdb.handover_packages.update_one(
        {"project_id": project_id}, {"$set": updates}, upsert=True)
    await audit(user, "handover.complete", target=project_id, target_type="project",
                meta={"unresolved_snags": live["unresolved_snags"], "override": bool(reason)})
    return await sdb.handover_packages.find_one({"project_id": project_id}, {"_id": 0})


@router.post("/projects/{project_id}/handover/warranties")
async def add_warranty(project_id: str, payload: WarrantyIn, request: Request,
                       session_token: Optional[str] = Cookie(default=None),
                       authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "projects.update"):
        raise HTTPException(status_code=403, detail="Missing permission: projects.update")
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1})
    entry = {
        "id": new_id("war_"),
        "item_name": payload.item_name.strip(),
        "vendor_name": _clean_opt(payload.vendor_name),
        "model_or_serial": _clean_opt(payload.model_or_serial),
        "start_date": _clean_opt(payload.start_date),
        "end_date": _clean_opt(payload.end_date),
        "manual_url": _clean_url(payload.manual_url),
        "notes": _clean_opt(payload.notes),
        "created_at": iso_now(),
    }
    existing = await sdb.handover_packages.find_one({"project_id": project_id}, {"_id": 0, "id": 1})
    if not existing:
        doc = {**_default_package(project_id), "id": new_id("hnd_"), "warranties": [entry],
               "created_at": entry["created_at"], "updated_at": entry["created_at"]}
        await sdb.handover_packages.insert_one(dict(doc))
    else:
        await sdb.handover_packages.update_one(
            {"project_id": project_id},
            {"$push": {"warranties": entry}, "$set": {"updated_at": entry["created_at"]}})
    await audit(user, "handover.warranty.add", target=project_id, target_type="project",
                meta={"warranty_id": entry["id"], "item": entry["item_name"]})
    return entry


@router.delete("/projects/{project_id}/handover/warranties/{warranty_id}")
async def remove_warranty(project_id: str, warranty_id: str, request: Request,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "projects.update"):
        raise HTTPException(status_code=403, detail="Missing permission: projects.update")
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1})
    res = await sdb.handover_packages.update_one(
        {"project_id": project_id},
        {"$pull": {"warranties": {"id": warranty_id}}, "$set": {"updated_at": iso_now()}})
    if not res.modified_count:
        raise HTTPException(status_code=404, detail="Warranty not found")
    await audit(user, "handover.warranty.delete", target=project_id, target_type="project",
                meta={"warranty_id": warranty_id})
    return {"ok": True}


@router.post("/projects/{project_id}/after-sales")
async def create_after_sales(project_id: str, payload: AfterSalesIn, request: Request,
                             session_token: Optional[str] = Cookie(default=None),
                             authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_any_permission(user, "projects.update", "tasks.create", "tasks.update"):
        raise HTTPException(status_code=403, detail="You cannot create after-sales tickets")
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1})
    now = iso_now()
    doc = {
        "id": new_id("afs_"),
        "project_id": project_id,
        "title": payload.title.strip(),
        "description": _clean_opt(payload.description),
        "room": _clean_opt(payload.room),
        "priority": payload.priority,
        "warranty_id": _clean_opt(payload.warranty_id),
        "assigned_to_name": _clean_opt(payload.assigned_to_name),
        "status": "open",
        "resolution_note": None,
        "created_at": now,
        "created_by": user["user_id"],
        "created_by_name": user.get("name"),
        "updated_at": now,
    }
    await sdb.after_sales_requests.insert_one(dict(doc))
    await audit(user, "after_sales.create", target=doc["id"], target_type="after_sales",
                meta={"project_id": project_id, "priority": doc["priority"]})
    return doc


@router.patch("/after-sales/{ticket_id}")
async def update_after_sales(ticket_id: str, payload: AfterSalesUpdateIn, request: Request,
                             session_token: Optional[str] = Cookie(default=None),
                             authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_any_permission(user, "projects.update", "tasks.update"):
        raise HTTPException(status_code=403, detail="You cannot update after-sales tickets")
    row = await sdb.after_sales_requests.find_one({"id": ticket_id}, {"_id": 0})
    if not row:
        raise HTTPException(status_code=404, detail="After-sales request not found")
    await get_visible_project(user, row["project_id"], projection={"_id": 0, "id": 1})
    patch = payload.model_dump(exclude_unset=True)
    for k in ("assigned_to_name", "resolution_note"):
        if k in patch:
            patch[k] = _clean_opt(patch[k])
    if patch.get("status") in ("resolved", "closed") and not row.get("resolved_at"):
        patch["resolved_at"] = iso_now()
    patch["updated_at"] = iso_now()
    await sdb.after_sales_requests.update_one({"id": ticket_id}, {"$set": patch})
    await audit(user, "after_sales.update", target=ticket_id, target_type="after_sales",
                meta={"status": patch.get("status")})
    return await sdb.after_sales_requests.find_one({"id": ticket_id}, {"_id": 0})


@router.delete("/after-sales/{ticket_id}")
async def delete_after_sales(ticket_id: str, request: Request,
                             session_token: Optional[str] = Cookie(default=None),
                             authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    row = await sdb.after_sales_requests.find_one({"id": ticket_id}, {"_id": 0})
    if not row:
        raise HTTPException(status_code=404, detail="After-sales request not found")
    await get_visible_project(user, row["project_id"], projection={"_id": 0, "id": 1})
    if row.get("created_by") != user["user_id"] and not has_permission(user, "projects.update"):
        raise HTTPException(status_code=403, detail="Only the creator or a manager can delete this request")
    await sdb.after_sales_requests.delete_one({"id": ticket_id})
    await audit(user, "after_sales.delete", target=ticket_id, target_type="after_sales",
                meta={"project_id": row["project_id"]})
    return {"ok": True}
