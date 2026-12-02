"""Project RFIs (requests for information): the design team's question log.

Flow: anyone working on a project raises an RFI with the question, the drawing it
concerns and a due date -> it is assigned to the person who must answer (the
architect of record, a consultant or the client) -> that person answers in
writing -> the person who raised it is told -> a manager closes it once the
answer is accepted, or reopens it if the answer is not enough.

Record keeping: an RFI that has been answered is never deleted. Close it instead.
Overdue RFIs (still waiting for an answer past their due date) remind the person
asked once a day through the daily scan.
"""
from datetime import date as _date
from typing import Literal, Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request
from pydantic import Field

from core.access_control import get_visible_project, user_identity_ids
from core.audit import audit
from core.deps import require_user
from core.helpers import business_today, iso_now, new_id, next_sequence
from core.limits import MAX_LIST_ROWS
from core.rbac import has_any_permission, has_permission
from core.scoped_db import sdb
from core.tenancy import user_org_id
from models.base import FiniteModel

router = APIRouter()

Discipline = Literal["Architecture", "Interior", "Structure", "MEP", "Landscape", "Client", "Other"]
Priority = Literal["low", "normal", "high", "urgent"]


class RFIIn(FiniteModel):
    subject: str = Field(min_length=3, max_length=160)
    question: str = Field(min_length=3, max_length=2000)
    discipline: Discipline = "Architecture"
    priority: Priority = "normal"
    due_date: Optional[str] = None
    assignee_user_id: Optional[str] = None
    drawing_ref: Optional[str] = Field(default=None, max_length=120)


class RFIUpdate(FiniteModel):
    subject: Optional[str] = Field(default=None, min_length=3, max_length=160)
    question: Optional[str] = Field(default=None, min_length=3, max_length=2000)
    discipline: Optional[Discipline] = None
    priority: Optional[Priority] = None
    due_date: Optional[str] = None
    assignee_user_id: Optional[str] = None
    drawing_ref: Optional[str] = Field(default=None, max_length=120)


class RFIAnswerIn(FiniteModel):
    answer: str = Field(min_length=2, max_length=4000)


class RFIStatusIn(FiniteModel):
    action: Literal["close", "reopen"]
    note: Optional[str] = Field(default=None, max_length=500)


def _can_raise(user: dict) -> bool:
    return has_any_permission(user, "tasks.create", "tasks.update", "projects.update")


def _can_manage(user: dict) -> bool:
    return has_permission(user, "projects.update")


def _check_date(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    try:
        return _date.fromisoformat(str(value)[:10]).isoformat()
    except ValueError:
        raise HTTPException(status_code=400, detail="Due date must be a date like 2026-11-20")


def _is_overdue(r: dict, today: str) -> bool:
    return r.get("status") == "open" and bool(r.get("due_date")) and r["due_date"] < today


def _public(r: dict, today: str) -> dict:
    return {**r, "overdue": _is_overdue(r, today)}


async def _assignee_name(user_id: Optional[str]) -> Optional[str]:
    """The asked person must be someone in this company (users, else employees)."""
    if not user_id:
        return None
    u = await sdb.users.find_one({"user_id": user_id}, {"_id": 0, "user_id": 1, "name": 1}) \
        or await sdb.employees.find_one({"user_id": user_id}, {"_id": 0, "user_id": 1, "first_name": 1, "last_name": 1})
    if not u:
        raise HTTPException(status_code=400, detail="Choose a team member from this company")
    return u.get("name") or " ".join(x for x in [u.get("first_name"), u.get("last_name")] if x) or None


async def _rfi(user: dict, rfi_id: str) -> dict:
    r = await sdb.rfis.find_one({"id": rfi_id}, {"_id": 0})
    if not r:
        raise HTTPException(status_code=404, detail="RFI not found")
    await get_visible_project(user, r["project_id"])
    return r


async def _event(rfi_id: str, user: dict, action: str, note: Optional[str] = None) -> None:
    await sdb.rfis.update_one({"id": rfi_id}, {"$push": {"history": {
        "at": iso_now(), "by": user["user_id"], "by_name": user.get("name"), "action": action,
        "note": (note or "").strip() or None}}})


async def _tell(user_ids: list, kind: str, title: str, body: str, link: str, rfi_id: str) -> None:
    """Notify people about an RFI. A failed notification must never undo the action it reports."""
    try:
        from core.notifications import emit
        await emit([u for u in user_ids if u], kind, title, body=body, link=link, priority="normal",
                   meta={"rfi_id": rfi_id})
    except Exception:  # noqa: BLE001
        pass


@router.get("/projects/{project_id}/rfis")
async def list_rfis(project_id: str, request: Request,
                    session_token: Optional[str] = Cookie(default=None),
                    authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await get_visible_project(user, project_id)
    today = business_today().isoformat()
    rows = await sdb.rfis.find({"project_id": project_id}, {"_id": 0}) \
        .sort("created_at", -1).to_list(MAX_LIST_ROWS)
    counts = {"open": 0, "answered": 0, "closed": 0, "overdue": 0}
    for r in rows:
        counts[r.get("status", "open")] = counts.get(r.get("status", "open"), 0) + 1
        if _is_overdue(r, today):
            counts["overdue"] += 1
    ids = await user_identity_ids(user)
    return {"rfis": [_public(r, today) for r in rows], "counts": counts,
            "can_raise": _can_raise(user), "can_manage": _can_manage(user),
            "my_ids": sorted(i for i in ids if i)}


@router.post("/projects/{project_id}/rfis")
async def raise_rfi(project_id: str, payload: RFIIn, request: Request,
                    session_token: Optional[str] = Cookie(default=None),
                    authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not _can_raise(user):
        raise HTTPException(status_code=403, detail="You cannot raise RFIs")
    await get_visible_project(user, project_id)
    due = _check_date(payload.due_date)
    assignee_name = await _assignee_name(payload.assignee_user_id)
    seq = await next_sequence(user_org_id(user) or "org_default", f"rfi:{project_id}", 0)
    now = iso_now()
    doc = {"id": new_id("rfi_"), "number": f"RFI-{seq - 1000:03d}", "project_id": project_id,
           "subject": payload.subject.strip(), "question": payload.question.strip(),
           "discipline": payload.discipline, "priority": payload.priority,
           "drawing_ref": (payload.drawing_ref or "").strip() or None, "due_date": due,
           "status": "open", "answer": None, "answered_at": None, "answered_by_name": None,
           "assignee_user_id": payload.assignee_user_id or None, "assignee_name": assignee_name,
           "raised_by_user_id": user["user_id"], "raised_by_name": user.get("name"),
           "reopen_count": 0, "closed_at": None, "created_at": now, "updated_at": now,
           "history": [{"at": now, "by": user["user_id"], "by_name": user.get("name"),
                        "action": "raised", "note": None}]}
    await sdb.rfis.insert_one(dict(doc))
    await audit(user, "rfi.raise", target=doc["id"], target_type="rfi",
                meta={"project_id": project_id, "number": doc["number"], "assignee": doc["assignee_user_id"]})
    if doc["assignee_user_id"]:
        await _tell([doc["assignee_user_id"]], "rfi_assigned", f"RFI for you · {doc['number']}",
                    doc["subject"], f"/projects/{project_id}?tab=RFIs", doc["id"])
    return _public(doc, business_today().isoformat())


@router.patch("/rfis/{rfi_id}")
async def edit_rfi(rfi_id: str, payload: RFIUpdate, request: Request,
                   session_token: Optional[str] = Cookie(default=None),
                   authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    r = await _rfi(user, rfi_id)
    if r.get("raised_by_user_id") != user["user_id"] and not _can_manage(user):
        raise HTTPException(status_code=403, detail="Only the person who raised it or a manager can edit this RFI")
    if r["status"] == "closed":
        raise HTTPException(status_code=409, detail="Reopen the RFI before editing it")
    patch = payload.model_dump(exclude_unset=True)
    for key in ("subject", "question"):
        if key in patch:
            if patch[key] is None:
                patch.pop(key)
            else:
                patch[key] = patch[key].strip()
    if "drawing_ref" in patch:
        patch["drawing_ref"] = (patch["drawing_ref"] or "").strip() or None
    if "due_date" in patch:
        patch["due_date"] = _check_date(patch["due_date"])
    new_assignee = None
    if "assignee_user_id" in patch:
        patch["assignee_user_id"] = patch["assignee_user_id"] or None
        patch["assignee_name"] = await _assignee_name(patch["assignee_user_id"])
        if patch["assignee_user_id"] and patch["assignee_user_id"] != r.get("assignee_user_id"):
            new_assignee = patch["assignee_user_id"]
    if patch:
        await sdb.rfis.update_one({"id": rfi_id, "status": r["status"]},
                                  {"$set": {**patch, "updated_at": iso_now()}})
        await _event(rfi_id, user, "edited", ", ".join(sorted(patch)))
        await audit(user, "rfi.update", target=rfi_id, target_type="rfi", meta={"fields": sorted(patch)})
        if new_assignee:
            await _tell([new_assignee], "rfi_assigned", f"RFI for you · {r['number']}",
                        patch.get("subject") or r["subject"], f"/projects/{r['project_id']}?tab=RFIs", rfi_id)
    fresh = await sdb.rfis.find_one({"id": rfi_id}, {"_id": 0})
    return _public(fresh, business_today().isoformat())


@router.post("/rfis/{rfi_id}/answer")
async def answer_rfi(rfi_id: str, payload: RFIAnswerIn, request: Request,
                     session_token: Optional[str] = Cookie(default=None),
                     authorization: Optional[str] = Header(default=None)):
    """The person asked (or a manager) answers in writing. The raiser is told."""
    user = await require_user(request, session_token, authorization)
    r = await _rfi(user, rfi_id)
    ids = await user_identity_ids(user)
    if r.get("assignee_user_id") not in ids and not _can_manage(user):
        raise HTTPException(status_code=403, detail="Only the person asked or a manager can answer this RFI")
    if r["status"] == "closed":
        raise HTTPException(status_code=409, detail="This RFI is closed. Reopen it to answer again")
    answer = payload.answer.strip()
    now = iso_now()
    result = await sdb.rfis.update_one(
        {"id": rfi_id, "status": r["status"]},
        {"$set": {"status": "answered", "answer": answer, "answered_at": now,
                  "answered_by_name": user.get("name"), "answered_by_user_id": user["user_id"],
                  "updated_at": now}})
    if not result.modified_count:
        raise HTTPException(status_code=409, detail="This RFI changed meanwhile. Refresh and check.")
    await _event(rfi_id, user, "answered", answer[:300])
    await audit(user, "rfi.answer", target=rfi_id, target_type="rfi", meta={"number": r["number"]})
    if r.get("raised_by_user_id") and r["raised_by_user_id"] != user["user_id"]:
        await _tell([r["raised_by_user_id"]], "rfi_answered", f"RFI answered · {r['number']}",
                    answer[:200], f"/projects/{r['project_id']}?tab=RFIs", rfi_id)
    return _public(await sdb.rfis.find_one({"id": rfi_id}, {"_id": 0}), business_today().isoformat())


@router.post("/rfis/{rfi_id}/status")
async def change_rfi_status(rfi_id: str, payload: RFIStatusIn, request: Request,
                            session_token: Optional[str] = Cookie(default=None),
                            authorization: Optional[str] = Header(default=None)):
    """A manager closes an answered RFI (or withdraws an unanswered one with a reason)
    and reopens a closed one when the answer is not enough."""
    user = await require_user(request, session_token, authorization)
    if not _can_manage(user):
        raise HTTPException(status_code=403, detail="Only a project manager can close or reopen an RFI")
    r = await _rfi(user, rfi_id)
    note = (payload.note or "").strip()
    now = iso_now()
    if payload.action == "close":
        if r["status"] == "closed":
            raise HTTPException(status_code=409, detail="This RFI is already closed")
        if r["status"] == "open" and not note:
            raise HTTPException(status_code=400, detail="Say why it is closed without an answer (withdrawn, no longer needed)")
        new_status = "closed"
        update = {"$set": {"status": "closed", "closed_at": now, "closed_by_name": user.get("name"),
                           "updated_at": now}}
        event = "closed" if r["status"] == "answered" else "withdrawn"
    else:
        if r["status"] != "closed":
            raise HTTPException(status_code=409, detail="Only a closed RFI can be reopened")
        if not note:
            raise HTTPException(status_code=400, detail="Say why it is reopened")
        new_status = "answered" if r.get("answer") else "open"
        update = {"$set": {"status": new_status, "closed_at": None, "updated_at": now},
                  "$inc": {"reopen_count": 1}}
        event = "reopened"
    result = await sdb.rfis.update_one({"id": rfi_id, "status": r["status"]}, update)
    if not result.modified_count:
        raise HTTPException(status_code=409, detail="This RFI changed meanwhile. Refresh and check.")
    await _event(rfi_id, user, event, note or None)
    await audit(user, f"rfi.{event}", target=rfi_id, target_type="rfi", meta={"number": r["number"], "note": note})
    return _public(await sdb.rfis.find_one({"id": rfi_id}, {"_id": 0}), business_today().isoformat())


@router.delete("/rfis/{rfi_id}")
async def delete_rfi(rfi_id: str, request: Request,
                     session_token: Optional[str] = Cookie(default=None),
                     authorization: Optional[str] = Header(default=None)):
    """Raised by mistake: only an unanswered RFI can be removed. Anything answered stays on record."""
    user = await require_user(request, session_token, authorization)
    r = await _rfi(user, rfi_id)
    if r.get("raised_by_user_id") != user["user_id"] and not _can_manage(user):
        raise HTTPException(status_code=403, detail="Only the person who raised it or a manager can delete this RFI")
    if r["status"] != "open" or r.get("answer") or int(r.get("reopen_count") or 0):
        raise HTTPException(status_code=409, detail="This RFI has been answered or reopened. Close it instead of deleting it.")
    result = await sdb.rfis.delete_one({"id": rfi_id, "status": "open"})
    if result.deleted_count:
        await audit(user, "rfi.delete", target=rfi_id, target_type="rfi", meta={"number": r["number"]})
    return {"ok": True}
