"""Unified ERP Calendar.

Two parts:
1. `calendar_events` — tenant-scoped manual events (meetings / reminders)
   with full CRUD. Creator or Admin can edit/delete.
2. `GET /calendar/feed` — a read-only aggregator that merges, for a given
   date window:
     - tasks (due dates)
     - payment milestones
     - project deadlines (end_date)
     - holidays (incl. recurring, expanded per-year)
     - approved leaves
     - unpaid invoice due dates (permission-gated)
     - manual events (meetings / reminders)

Every item is normalised to:
  {id, kind, date, end_date?, time?, title, subtitle?, link?, meta{}}
so the frontend calendar can render any source uniformly.
"""
from fastapi import APIRouter, HTTPException, Request, Cookie, Header
from fastapi.responses import Response
from pydantic import BaseModel, Field
from typing import Optional, List
import hashlib
import os
import re
import secrets
from datetime import date as _date, datetime, timezone, timedelta

from core.limits import MAX_LIST_ROWS
from core.scoped_db import sdb
from core.helpers import iso_now, new_id
from core.deps import require_user
from core.rbac import has_permission
from core.tenancy import user_org_id
from core.notifications import emit
from core.audit import audit
from core.db import db
from core.google_calendar import sync_source
from core.access_control import (
    merge_query, personal_task_visibility_query, project_visibility_query,
    user_identity_ids,
    visible_project_ids,
)

router = APIRouter()

EVENT_KINDS = ["meeting", "reminder", "deadline", "other"]
IST = timezone(timedelta(hours=5, minutes=30))   # calendar times are entered/displayed in IST


# ==================================================
# Models
# ==================================================
class EventIn(BaseModel):
    title: str = Field(min_length=1, max_length=300)
    kind: str = "meeting"                      # meeting | reminder | deadline | other
    date: str                                  # YYYY-MM-DD
    end_date: Optional[str] = None
    start_time: Optional[str] = None           # HH:MM
    end_time: Optional[str] = None
    project_id: Optional[str] = None
    client_id: Optional[str] = None
    vendor_id: Optional[str] = None            # tag a vendor / agency (vendors incl. agency_type)
    employee_ids: Optional[List[str]] = None   # tag employees (also notified if they have a login)
    attendee_ids: Optional[List[str]] = None   # user_ids to notify directly
    visibility: Optional[str] = None           # private | org  (default: private)
    reminder_minutes: Optional[int] = None     # minutes before start to remind (None = no reminder)
    location: Optional[str] = None
    notes: Optional[str] = None


class EventUpdate(BaseModel):
    title: Optional[str] = None
    kind: Optional[str] = None
    date: Optional[str] = None
    end_date: Optional[str] = None
    start_time: Optional[str] = None
    end_time: Optional[str] = None
    project_id: Optional[str] = None
    client_id: Optional[str] = None
    vendor_id: Optional[str] = None
    employee_ids: Optional[List[str]] = None
    attendee_ids: Optional[List[str]] = None
    visibility: Optional[str] = None
    reminder_minutes: Optional[int] = None
    location: Optional[str] = None
    notes: Optional[str] = None


def _valid_date(s: str) -> bool:
    try:
        _date.fromisoformat((s or "")[:10])
        return True
    except Exception:
        return False


def _valid_time(value: Optional[str]) -> bool:
    if value in (None, ""):
        return True
    try:
        parsed = datetime.strptime(value, "%H:%M")
        return parsed.strftime("%H:%M") == value
    except (TypeError, ValueError):
        return False


def _validate_event_timing(day: str, end_day: Optional[str], start_time: Optional[str],
                           end_time: Optional[str]) -> None:
    if not _valid_date(day):
        raise HTTPException(400, "Invalid date (expected YYYY-MM-DD)")
    if end_day and not _valid_date(end_day):
        raise HTTPException(400, "Invalid end_date (expected YYYY-MM-DD)")
    if end_day and end_day[:10] < day[:10]:
        raise HTTPException(400, "end_date cannot be before date")
    if not (_valid_time(start_time) and _valid_time(end_time)):
        raise HTTPException(400, "Times must use HH:MM")
    if end_time and not start_time:
        raise HTTPException(400, "start_time is required when end_time is set")


VISIBILITIES = ["private", "org"]


def _date_window(start: str, end: str, max_days: int = 366) -> tuple[str, str]:
    if not (_valid_date(start) and _valid_date(end)):
        raise HTTPException(400, "start and end must be YYYY-MM-DD")
    start, end = start[:10], end[:10]
    start_date, end_date = _date.fromisoformat(start), _date.fromisoformat(end)
    if start_date > end_date:
        raise HTTPException(400, "start must be <= end")
    if (end_date - start_date).days > max_days:
        raise HTTPException(400, f"date range cannot exceed {max_days} days")
    return start, end


async def event_visibility_query(user: dict) -> dict:
    """Private events stay private even from tenant administrators."""
    uid = user["user_id"]
    identity_ids = list(await user_identity_ids(user))
    return {"$or": [
        {"visibility": "org"},
        {"created_by": uid},
        {"attendee_ids": {"$in": identity_ids}},
        {"employee_ids": {"$in": identity_ids}},
    ]}


async def _resolve_notify_ids(user: dict, attendee_ids, employee_ids) -> list:
    """Union of directly-invited user_ids and the login user_ids of tagged
    employees, minus the creator (who doesn't need to notify themselves)."""
    requested_ids = {a for a in (attendee_ids or []) if a}
    ids = set()
    if requested_ids:
        org_id = user_org_id(user)
        org_filter = ({"$or": [{"org_id": org_id}, {"org_id": {"$exists": False}}, {"org_id": None}]}
                      if org_id == "org_default" else {"org_id": org_id})
        query = {"$and": [{"user_id": {"$in": list(requested_ids)}}, org_filter]}
        async for target in db.users.find(query, {"_id": 0, "user_id": 1}):
            ids.add(target["user_id"])
    emp_ids = [e for e in (employee_ids or []) if e]
    if emp_ids:
        async for emp in sdb.employees.find({"id": {"$in": emp_ids}}, {"_id": 0, "user_id": 1}):
            if emp.get("user_id"):
                ids.add(emp["user_id"])
    ids.discard(user["user_id"])
    return list(ids)


# ==================================================
# Manual events CRUD
# ==================================================
@router.get("/calendar/events")
async def list_events(request: Request, start: Optional[str] = None, end: Optional[str] = None,
                      session_token: Optional[str] = Cookie(default=None),
                      authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "calendar.read"):
        raise HTTPException(403, "Missing permission: calendar.read")
    q: dict = {}
    if start and end:
        start, end = _date_window(start, end)
        q["date"] = {"$gte": start, "$lte": end}
    elif start or end:
        raise HTTPException(400, "start and end must be provided together")
    vis = await event_visibility_query(user)
    if vis:
        q = {"$and": [q, vis]} if q else vis
    rows = await sdb.calendar_events.find(q, {"_id": 0}).sort("date", 1).to_list(MAX_LIST_ROWS)
    return rows


async def _check_event_project(user: dict, project_id: Optional[str]) -> None:
    """A project event may only be linked to a project the user can see."""
    if not project_id:
        return
    if project_id not in set(await visible_project_ids(user)):
        raise HTTPException(404, "Project not found")


async def _check_event_links(client_id: Optional[str], vendor_id: Optional[str]) -> None:
    """Tagged clients/vendors must exist in this company (sdb is tenant-scoped)."""
    if client_id and not await sdb.clients.find_one({"id": client_id}, {"_id": 0, "id": 1}):
        raise HTTPException(404, "Client not found")
    if vendor_id and not await sdb.vendors.find_one({"id": vendor_id}, {"_id": 0, "id": 1}):
        raise HTTPException(404, "Vendor not found")


@router.post("/calendar/events")
async def create_event(payload: EventIn, request: Request,
                       session_token: Optional[str] = Cookie(default=None),
                       authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "calendar.read"):
        raise HTTPException(403, "Missing permission: calendar.read")
    _validate_event_timing(payload.date, payload.end_date, payload.start_time, payload.end_time)
    await _check_event_project(user, payload.project_id)
    await _check_event_links(payload.client_id, payload.vendor_id)
    kind = payload.kind if payload.kind in EVENT_KINDS else "other"
    visibility = payload.visibility if payload.visibility in VISIBILITIES else "private"
    reminder = payload.reminder_minutes
    if reminder is not None and (reminder < 0 or reminder > 40320):   # Google caps at 4 weeks
        reminder = None
    doc = payload.model_dump()
    doc.update({
        "id": new_id("evt_"),
        "kind": kind,
        "date": payload.date[:10],
        "visibility": visibility,
        "reminder_minutes": reminder,
        "employee_ids": [e for e in (payload.employee_ids or []) if e],
        "created_at": iso_now(),
        "created_by": user["user_id"],
        "created_by_name": user.get("name"),
        "org_id": user_org_id(user),
    })
    await sdb.calendar_events.insert_one(dict(doc))
    await audit(user, "calendar_event.create", target=doc["id"], target_type="calendar_event",
                meta={"title": doc["title"], "date": doc["date"], "kind": kind})
    # Notify tagged people (invited users + tagged employees), excluding creator
    notify_ids = await _resolve_notify_ids(user, payload.attendee_ids, payload.employee_ids)
    if notify_ids:
        label = "Meeting" if kind == "meeting" else "Reminder" if kind == "reminder" else "Event"
        await emit(notify_ids, "meeting" if kind == "meeting" else "reminder",
                   f"{label}: {doc['title']}",
                   body=f"{doc['date']}" + (f" · {doc.get('start_time')}" if doc.get("start_time") else ""),
                   link="/calendar", priority="normal",
                   meta={"event_id": doc["id"]}, dedup_key=f"evt_invite_{doc['id']}")
    await sync_source(doc["org_id"], "calendar_event", doc["id"])
    return await sdb.calendar_events.find_one({"id": doc["id"]}, {"_id": 0})


@router.patch("/calendar/events/{event_id}")
async def update_event(event_id: str, payload: EventUpdate, request: Request,
                       session_token: Optional[str] = Cookie(default=None),
                       authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "calendar.read"):
        raise HTTPException(403, "Missing permission: calendar.read")
    row = await sdb.calendar_events.find_one({"id": event_id}, {"_id": 0})
    if not row:
        raise HTTPException(404, "Event not found")
    if row.get("collection_reminder"):
        raise HTTPException(409, "This reminder comes from Collections Due. Change or remove it there (Accounting > Collections Due).")
    admin_shared = row.get("visibility") == "org" and has_permission(user, "*.*")
    if row.get("created_by") != user["user_id"] and not admin_shared:
        raise HTTPException(403, "Only the creator or an Admin can edit this event")
    # Preserve explicitly supplied nulls so a user can clear reminders, links,
    # tags, dates and times instead of leaving stale Google Calendar fields.
    upd = {k: getattr(payload, k) for k in payload.model_fields_set}
    if "title" in upd and not (upd["title"] or "").strip():
        raise HTTPException(400, "Title cannot be empty")
    merged = {**row, **upd}
    _validate_event_timing(merged.get("date"), merged.get("end_date"),
                           merged.get("start_time"), merged.get("end_time"))
    if upd.get("project_id"):
        await _check_event_project(user, upd["project_id"])
    await _check_event_links(upd.get("client_id"), upd.get("vendor_id"))
    if "kind" in upd and upd["kind"] not in EVENT_KINDS:
        upd["kind"] = "other"
    if "visibility" in upd and upd["visibility"] not in VISIBILITIES:
        upd.pop("visibility")
    if ("reminder_minutes" in upd and upd["reminder_minutes"] is not None
            and (upd["reminder_minutes"] < 0 or upd["reminder_minutes"] > 40320)):
        upd.pop("reminder_minutes")
    upd["updated_at"] = iso_now()
    await sdb.calendar_events.update_one({"id": event_id}, {"$set": upd})
    await sync_source(user_org_id(user), "calendar_event", event_id)
    return await sdb.calendar_events.find_one({"id": event_id}, {"_id": 0})


@router.delete("/calendar/events/{event_id}")
async def delete_event(event_id: str, request: Request,
                       session_token: Optional[str] = Cookie(default=None),
                       authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "calendar.read"):
        raise HTTPException(403, "Missing permission: calendar.read")
    row = await sdb.calendar_events.find_one({"id": event_id}, {"_id": 0})
    if not row:
        raise HTTPException(404, "Event not found")
    if row.get("collection_reminder"):
        raise HTTPException(409, "This reminder comes from Collections Due. Change or remove it there (Accounting > Collections Due).")
    admin_shared = row.get("visibility") == "org" and has_permission(user, "*.*")
    if row.get("created_by") != user["user_id"] and not admin_shared:
        raise HTTPException(403, "Only the creator or an Admin can delete this event")
    await sdb.calendar_events.delete_one({"id": event_id})
    await sync_source(user_org_id(user), "calendar_event", event_id, "delete")
    await audit(user, "calendar_event.delete", target=event_id, target_type="calendar_event",
                meta={"title": row.get("title")})
    return {"ok": True}


_RRULE = re.compile(r"FREQ=(DAILY|WEEKLY);COUNT=(\d+)")


def _occurrence_dates(event: dict, start: str, end: str) -> list:
    """Days (within start..end) on which a stored event happens.

    Recurrence is stored the same way it is sent to Google (DAILY/WEEKLY with a
    COUNT), so the studio calendar matches the Google copy day for day.
    """
    base = (event.get("date") or "")[:10]
    if not _valid_date(base):
        return []
    rule = next((r for r in (event.get("recurrence") or []) if "RRULE:" in str(r)), None)
    match = _RRULE.search(str(rule or ""))
    if not match:
        return [base] if start <= base <= end else []
    step = timedelta(days=1 if match.group(1) == "DAILY" else 7)
    first = _date.fromisoformat(base)
    days = []
    for i in range(min(int(match.group(2)), 400)):
        day = (first + step * i).isoformat()
        if start <= day <= end:
            days.append(day)
    return days


# ==================================================
# Aggregated feed
# ==================================================
@router.get("/calendar/feed")
async def calendar_feed(start: str, end: str, request: Request,
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "calendar.read"):
        raise HTTPException(403, "Missing permission: calendar.read")
    start, end = _date_window(start, end)
    end_hi = end + "\uffff"     # include full-ISO datetimes on the end day

    items: List[dict] = []

    # ---- 1) Tasks (due dates) ----
    tasks = []
    if has_permission(user, "tasks.read"):
        task_query = merge_query(
            {"due_date": {"$gte": start, "$lte": end_hi}},
            await personal_task_visibility_query(user),
        )
        tasks = await sdb.tasks.find(
            task_query,
            {"_id": 0, "id": 1, "title": 1, "due_date": 1, "status": 1,
             "priority": 1, "assignee_name": 1, "project_id": 1},
        ).to_list(MAX_LIST_ROWS)
    proj_ids = {t["project_id"] for t in tasks if t.get("project_id")}
    proj_names = {}
    if proj_ids:
        async for p in sdb.projects.find({"id": {"$in": list(proj_ids)}}, {"_id": 0, "id": 1, "name": 1}):
            proj_names[p["id"]] = p.get("name")
    for t in tasks:
        items.append({
            "id": f"task:{t['id']}",
            "kind": "task",
            "date": (t.get("due_date") or "")[:10],
            "title": t.get("title") or "Task",
            "subtitle": " · ".join(x for x in [proj_names.get(t.get("project_id")), t.get("assignee_name")] if x),
            "link": f"/tasks/{t['id']}",
            "project_id": t.get("project_id"),
            "meta": {"status": t.get("status"), "priority": t.get("priority")},
        })

    # ---- 2) Payment milestones ----
    ms = []
    if has_permission(user, "finance.read") or has_permission(user, "invoices.read"):
        milestone_query = merge_query(
            {"due_date": {"$gte": start, "$lte": end_hi}},
            {"project_id": {"$in": await visible_project_ids(user)}},
        )
        ms = await sdb.payment_milestones.find(
            milestone_query,
            {"_id": 0, "id": 1, "name": 1, "due_date": 1, "amount": 1, "status": 1, "project_id": 1},
        ).to_list(MAX_LIST_ROWS)
    ms_proj = {m["project_id"] for m in ms if m.get("project_id")}
    if ms_proj:
        async for p in sdb.projects.find({"id": {"$in": list(ms_proj)}}, {"_id": 0, "id": 1, "name": 1}):
            proj_names[p["id"]] = p.get("name")
    for m in ms:
        items.append({
            "id": f"milestone:{m['id']}",
            "kind": "milestone",
            "date": (m.get("due_date") or "")[:10],
            "title": m.get("name") or "Milestone",
            "subtitle": proj_names.get(m.get("project_id")) or "",
            "link": f"/projects/{m['project_id']}" if m.get("project_id") else None,
            "project_id": m.get("project_id"),
            "meta": {"amount": m.get("amount"), "status": m.get("status")},
        })

    # ---- 3) Project deadlines ----
    projs = []
    if has_permission(user, "projects.read"):
        project_query = merge_query(
            {"end_date": {"$gte": start, "$lte": end_hi}, "archived": {"$ne": True}},
            await project_visibility_query(user),
        )
        projs = await sdb.projects.find(
            project_query,
            {"_id": 0, "id": 1, "name": 1, "end_date": 1, "stage": 1},
        ).to_list(MAX_LIST_ROWS)
    for p in projs:
        items.append({
            "id": f"project:{p['id']}",
            "kind": "project_deadline",
            "date": (p.get("end_date") or "")[:10],
            "title": f"{p.get('name')} — deadline",
            "subtitle": p.get("stage") or "",
            "link": f"/projects/{p['id']}",
            "project_id": p["id"],
            "meta": {},
        })

    # ---- 4) Holidays (exact + recurring expansion) ----
    y0, y1 = int(start[:4]), int(end[:4])
    holiday_rows = (await sdb.holidays.find(
        {"active": {"$ne": False}}, {"_id": 0}).to_list(MAX_LIST_ROWS)
                    if has_permission(user, "holidays.read") else [])
    for h in holiday_rows:
        hd = (h.get("date") or "")[:10]
        if not _valid_date(hd):
            continue
        dates = []
        if h.get("recurring"):
            for y in range(y0, y1 + 1):
                try:
                    cand = _date(y, int(hd[5:7]), int(hd[8:10])).isoformat()
                    dates.append(cand)
                except ValueError:
                    continue
        else:
            dates.append(hd)
        for d in dates:
            if start <= d <= end:
                items.append({
                    "id": f"holiday:{h.get('id') or hd}:{d}",
                    "kind": "holiday",
                    "date": d,
                    "title": h.get("name") or "Holiday",
                    "subtitle": (h.get("kind") or "company").title(),
                    "link": "/holidays",
                    "meta": {},
                })

    # ---- 5) Approved leaves overlapping window ----
    leaves = []
    if has_permission(user, "attendance.read"):
        leave_query = {"status": "approved", "from_date": {"$lte": end}, "to_date": {"$gte": start}}
        if not (has_permission(user, "attendance.approve")
                or has_permission(user, "attendance.update")
                or has_permission(user, "*.*")):
            leave_query["employee_id"] = {"$in": list(await user_identity_ids(user))}
        leaves = await sdb.leaves.find(
            leave_query,
            {"_id": 0, "id": 1, "employee_name": 1, "leave_type": 1,
             "from_date": 1, "to_date": 1},
        ).to_list(MAX_LIST_ROWS)
    for l in leaves:
        items.append({
            "id": f"leave:{l['id']}",
            "kind": "leave",
            "date": max((l.get("from_date") or start)[:10], start),
            "end_date": min((l.get("to_date") or end)[:10], end),
            "title": f"{l.get('employee_name') or 'Employee'} · {l.get('leave_type') or ''} leave".strip(),
            "subtitle": f"{l.get('from_date')} → {l.get('to_date')}",
            "link": "/attendance",
            "meta": {},
        })

    # ---- 6) Invoice due dates (finance permission gated) ----
    if has_permission(user, "finance.read") or has_permission(user, "invoices.read"):
        invs = await sdb.invoices.find(
            {"due_date": {"$gte": start, "$lte": end_hi},
             "doc_type": {"$ne": "quotation"},
             "status": {"$in": ["sent", "overdue", "partially_paid"]}},   # drafts are not due
            {"_id": 0, "id": 1, "number": 1, "client_name": 1, "due_date": 1, "total": 1, "status": 1},
        ).to_list(MAX_LIST_ROWS)
        for inv in invs:
            items.append({
                "id": f"invoice:{inv['id']}",
                "kind": "invoice_due",
                "date": (inv.get("due_date") or "")[:10],
                "title": f"{inv.get('number') or 'Invoice'} due",
                "subtitle": inv.get("client_name") or "",
                "link": "/invoices",
                "meta": {"amount": inv.get("total"), "status": inv.get("status")},
            })

    # ---- 7) Manual events (privacy-filtered for non-admins) ----
    # A repeating event (e.g. a payment reminder "repeat until received") shows on
    # every day it repeats, as it does in Google Calendar (owner, 2026-12-01).
    evt_q: dict = {"$or": [{"date": {"$gte": start, "$lte": end}},
                           {"recurrence": {"$nin": [None, []]}, "date": {"$lte": end}}]}
    vis = await event_visibility_query(user)
    if vis:
        evt_q = {"$and": [evt_q, vis]}
    evts = await sdb.calendar_events.find(evt_q, {"_id": 0}).to_list(MAX_LIST_ROWS)
    for e in evts:
        for day in _occurrence_dates(e, start, end):
            items.append({
                "id": f"event:{e['id']}" if day == e.get("date") else f"event:{e['id']}:{day}",
                "kind": e.get("kind") or "other",
                "date": day,
                "end_date": e.get("end_date") if day == e.get("date") else None,
                "time": e.get("start_time"),
                "title": e.get("title"),
                "subtitle": " · ".join(x for x in [e.get("location"), e.get("created_by_name")] if x),
                "link": f"/projects/{e['project_id']}" if e.get("project_id") else None,
                "project_id": e.get("project_id"),
                "event": e,          # full doc so UI can edit/delete
                "meta": {"notes": e.get("notes"), "repeats": bool(e.get("recurrence"))},
            })

    # One calendar, two scopes: anything linked to a project is "project",
    # everything else (studio meetings, holidays, leave, office events) is
    # "studio". Project names come from records the user can already see.
    linked = {i["project_id"] for i in items if i.get("project_id")}
    names = {}
    if linked:
        async for p in sdb.projects.find({"id": {"$in": list(linked)}}, {"_id": 0, "id": 1, "name": 1}):
            names[p["id"]] = p.get("name")
    for i in items:
        i["scope"] = "project" if i.get("project_id") else "studio"
        if i.get("project_id"):
            i["project_name"] = names.get(i["project_id"])

    items.sort(key=lambda x: (x.get("date") or "", x.get("time") or "99:99"))
    return {"start": start, "end": end, "count": len(items), "items": items}



# ==================================================
# Reminders — imminent events for the current user
# ==================================================
@router.get("/calendar/reminders/due")
async def calendar_reminders_due(request: Request, window: int = 5,
                                 session_token: Optional[str] = Cookie(default=None),
                                 authorization: Optional[str] = Header(default=None)):
    """Return the current user's events and tasks whose reminder is currently due.

    Includes recurring events happening today and tasks with reminder_date == today
    + reminder_time. Only records visible to this user are returned.
    """
    user = await require_user(request, session_token, authorization)
    now_ist = datetime.now(IST)
    today = now_ist.date().isoformat()
    collection_alerts = []
    if has_permission(user, "finance.read"):
        from core.collection_reminders import recent_alerts_for
        for a in await recent_alerts_for(max(5, window)):
            collection_alerts.append({
                "id": a["id"], "title": a.get("title") or "Payment reminder",
                "date": a["fire_at"][:10], "start_time": a["fire_at"][11:16],
                "kind": "payment_reminder", "location": a.get("project_name"),
                "minutes_until": 0, "reminder_minutes": 0, "link": "/invoices/reminders",
            })
    q = merge_query({
        "$or": [
            {"date": today},
            {"recurrence": {"$nin": [None, []]}, "date": {"$lte": today}},
        ],
        "start_time": {"$nin": [None, ""]},
        "$and": [{"$or": [
            {"reminder_minutes": {"$ne": None}},
            {"alert_minutes": {"$nin": [None, []]}},
        ]}],
    }, await event_visibility_query(user))
    rows = await sdb.calendar_events.find(q, {"_id": 0}).to_list(200)
    due = []
    for e in rows:
        if today not in _occurrence_dates(e, today, today):
            continue
        rm_raw = e.get("reminder_minutes")
        rm_list = [int(rm_raw)] if rm_raw is not None else [int(x) for x in (e.get("alert_minutes") or []) if x is not None]
        if not rm_list:
            continue
        rm = max(rm_list)
        st = (e.get("start_time") or "").strip()
        if ":" not in st:
            continue
        try:
            hh, mm = int(st[:2]), int(st[3:5])
            start_dt = now_ist.replace(hour=hh, minute=mm, second=0, microsecond=0)
        except Exception:
            continue
        minutes_until = (start_dt - now_ist).total_seconds() / 60.0
        if -abs(window) <= minutes_until <= rm:
            due.append({
                "id": e["id"] if e.get("date") == today else f"{e['id']}:{today}",
                "title": e.get("title"),
                "date": today,
                "start_time": st,
                "kind": e.get("kind"),
                "location": e.get("location"),
                "minutes_until": round(minutes_until),
                "reminder_minutes": rm,
            })
    if has_permission(user, "tasks.read"):
        task_q = merge_query({
            "status": {"$ne": "done"},
            "reminder_date": today,
            "reminder_time": {"$nin": [None, ""]},
        }, await personal_task_visibility_query(user))
        async for t in sdb.tasks.find(task_q, {"_id": 0, "id": 1, "title": 1, "reminder_date": 1, "reminder_time": 1}):
            st = (t.get("reminder_time") or "").strip()
            if ":" not in st:
                continue
            try:
                hh, mm = int(st[:2]), int(st[3:5])
                start_dt = now_ist.replace(hour=hh, minute=mm, second=0, microsecond=0)
            except Exception:
                continue
            minutes_until = (start_dt - now_ist).total_seconds() / 60.0
            if -abs(window) <= minutes_until <= 15:
                due.append({
                    "id": f"task:{t['id']}",
                    "title": t.get("title") or "Task reminder",
                    "date": today,
                    "start_time": st,
                    "kind": "task",
                    "location": None,
                    "minutes_until": round(minutes_until),
                    "reminder_minutes": 15,
                    "link": f"/tasks/{t['id']}",
                })
    due.sort(key=lambda x: x["minutes_until"])
    return {"count": len(due) + len(collection_alerts), "reminders": due + collection_alerts}


# ==================================================
# Personal .ics Calendar Subscription Feed (Apple Watch / iPhone / Android / Outlook / Google)
# ==================================================
def _ics_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _ics_escape(value: str) -> str:
    s = str(value or "").replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,")
    return s.replace("\r\n", "\\n").replace("\n", "\\n").replace("\r", "\\n")


def _ics_fold(line: str) -> str:
    """RFC 5545 folding at 74 chars to keep iOS/Watch/Outlook parsers happy."""
    out = []
    cur = line
    while len(cur.encode("utf-8")) > 74:
        cut = 70
        while cut > 1 and len(cur[:cut].encode("utf-8")) > 74:
            cut -= 1
        out.append(cur[:cut])
        cur = " " + cur[cut:]
    out.append(cur)
    return "\r\n".join(out)


def _ics_event(uid: str, summary: str, day: str, start_time: Optional[str] = None,
               end_day: Optional[str] = None, end_time: Optional[str] = None,
               description: str = "", location: str = "", reminder_minutes: Optional[int] = None) -> list[str]:
    lines = ["BEGIN:VEVENT", f"UID:{uid}@gamaa.in", f"DTSTAMP:{datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}"]
    d = _date.fromisoformat(day[:10])
    if start_time and ":" in start_time:
        hh, mm = int(start_time[:2]), int(start_time[3:5])
        dt_start = datetime(d.year, d.month, d.day, hh, mm, tzinfo=IST)
        if end_time and ":" in end_time:
            ed = _date.fromisoformat((end_day or day)[:10])
            eh, em = int(end_time[:2]), int(end_time[3:5])
            dt_end = datetime(ed.year, ed.month, ed.day, eh, em, tzinfo=IST)
            if dt_end <= dt_start:
                dt_end = dt_start + timedelta(hours=1)
        else:
            dt_end = dt_start + timedelta(hours=1)
        lines.append(f"DTSTART:{dt_start.astimezone(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}")
        lines.append(f"DTEND:{dt_end.astimezone(timezone.utc).strftime('%Y%m%dT%H%M%SZ')}")
    else:
        end_d = _date.fromisoformat((end_day or day)[:10]) + timedelta(days=1)
        lines.append(f"DTSTART;VALUE=DATE:{d.strftime('%Y%m%d')}")
        lines.append(f"DTEND;VALUE=DATE:{end_d.strftime('%Y%m%d')}")
    lines.append(_ics_fold(f"SUMMARY:{_ics_escape(summary)}"))
    if description:
        lines.append(_ics_fold(f"DESCRIPTION:{_ics_escape(description[:1500])}"))
    if location:
        lines.append(_ics_fold(f"LOCATION:{_ics_escape(location[:300])}"))
    if reminder_minutes is not None:
        rm = max(0, min(40320, int(reminder_minutes)))
        lines.extend([
            "BEGIN:VALARM",
            "ACTION:DISPLAY",
            _ics_fold(f"DESCRIPTION:{_ics_escape(summary)}"),
            f"TRIGGER:-PT{rm}M",
            "END:VALARM",
        ])
    lines.append("END:VEVENT")
    return lines


@router.get("/calendar/ics/token")
async def get_ics_status(request: Request,
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    """Check whether this user has an active personal .ics calendar subscription link."""
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "calendar.read"):
        raise HTTPException(403, "Missing permission: calendar.read")
    doc = await db.users.find_one({"user_id": user["user_id"]}, {"_id": 0, "ics_token_hash": 1, "ics_token_created_at": 1})
    return {
        "enabled": bool(doc and doc.get("ics_token_hash")),
        "created_at": (doc or {}).get("ics_token_created_at"),
        "email": user.get("email"),
    }


@router.post("/calendar/ics/token")
async def create_ics_token(request: Request,
                           session_token: Optional[str] = Cookie(default=None),
                           authorization: Optional[str] = Header(default=None)):
    """Create or rotate a private, revocable .ics feed link for the signed-in user."""
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "calendar.read"):
        raise HTTPException(403, "Missing permission: calendar.read")
    token = secrets.token_urlsafe(32)
    created_at = iso_now()
    await db.users.update_one(
        {"user_id": user["user_id"]},
        {"$set": {"ics_token_hash": _ics_hash(token), "ics_token_created_at": created_at}},
    )
    base = os.environ.get("APP_BASE_URL", "https://gamaa.in").rstrip("/")
    feed_url = f"{base}/api/calendar/ics/{token}"
    webcal_url = re.sub(r"^https?://", "webcal://", feed_url)
    await audit(user, "calendar.ics_token_rotate", target=user["user_id"], target_type="user")
    return {"enabled": True, "created_at": created_at, "url": feed_url, "webcal_url": webcal_url}


@router.delete("/calendar/ics/token")
async def revoke_ics_token(request: Request,
                           session_token: Optional[str] = Cookie(default=None),
                           authorization: Optional[str] = Header(default=None)):
    """Revoke the signed-in user's personal .ics feed link immediately."""
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "calendar.read"):
        raise HTTPException(403, "Missing permission: calendar.read")
    await db.users.update_one(
        {"user_id": user["user_id"]},
        {"$unset": {"ics_token_hash": "", "ics_token_created_at": ""}},
    )
    await audit(user, "calendar.ics_token_revoke", target=user["user_id"], target_type="user")
    return {"enabled": False}


@router.get("/calendar/ics/{token}")
async def serve_ics_feed(token: str):
    """Serve a read-only personal RFC 5545 calendar feed for phone/watch/desktop apps.

    Authenticated by the unguessable 256-bit token (stored hashed in db.users).
    Only returns this user's own, assigned, or studio-shared items — never private
    records of other users or other tenants.
    """
    if not token or len(token) < 20 or len(token) > 128:
        raise HTTPException(404, "Calendar feed not found")
    user = await db.users.find_one({
        "ics_token_hash": _ics_hash(token),
        "is_active": {"$ne": False},
        "approval_status": {"$nin": ["pending", "rejected"]},
    }, {"_id": 0})
    if not user or not user.get("org_id"):
        raise HTTPException(404, "Calendar feed not found")
    from core.scoped_db import set_scope_from_user, clear_scope
    from core.deps import resolve_permissions
    user["effective_permissions"] = await resolve_permissions(user.get("role"), user.get("org_id"))
    if not has_permission(user, "calendar.read"):
        raise HTTPException(404, "Calendar feed not found")
    set_scope_from_user(user)
    try:
        today_d = datetime.now(IST).date()
        start = (today_d - timedelta(days=30)).isoformat()
        end = (today_d + timedelta(days=90)).isoformat()
        base = os.environ.get("APP_BASE_URL", "https://gamaa.in").rstrip("/")
        lines = [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "PRODID:-//Gamaa ERP//Personal Calendar//EN",
            "CALSCALE:GREGORIAN",
            "METHOD:PUBLISH",
            _ics_fold(f"X-WR-CALNAME:{_ics_escape('Gamaa ERP · ' + (user.get('name') or user.get('email') or 'My Calendar'))}"),
            "X-WR-TIMEZONE:Asia/Kolkata",
        ]
        # Manual events visible to this user (own, invited, or org-shared)
        evt_q = merge_query({
            "$or": [
                {"date": {"$gte": start, "$lte": end}},
                {"recurrence": {"$nin": [None, []]}, "date": {"$lte": end}},
            ],
        }, await event_visibility_query(user))
        evts = await sdb.calendar_events.find(evt_q, {"_id": 0}).to_list(MAX_LIST_ROWS)
        for e in evts:
            rm_raw = e.get("reminder_minutes")
            if rm_raw is None and e.get("alert_minutes"):
                rm_raw = max([int(x) for x in e["alert_minutes"] if x is not None], default=None)
            desc = "\n".join(filter(None, [e.get("notes"), f"Open in Gamaa ERP: {base}/calendar"]))
            for day in _occurrence_dates(e, start, end):
                uid = f"evt-{e['id']}-{day}"
                lines.extend(_ics_event(
                    uid, e.get("title") or "Event", day,
                    start_time=e.get("start_time"), end_day=e.get("end_date") if day == e.get("date") else None,
                    end_time=e.get("end_time"), description=desc,
                    location=e.get("location") or "", reminder_minutes=rm_raw,
                ))
        # Tasks assigned to / created by this user with due_date or reminder_date
        if has_permission(user, "tasks.read"):
            task_q = merge_query({
                "status": {"$ne": "done"},
                "$or": [
                    {"due_date": {"$gte": start, "$lte": end}},
                    {"reminder_date": {"$gte": start, "$lte": end}},
                ],
            }, await personal_task_visibility_query(user))
            tasks = await sdb.tasks.find(task_q, {"_id": 0, "id": 1, "title": 1, "description": 1, "due_date": 1, "reminder_date": 1, "reminder_time": 1}).to_list(MAX_LIST_ROWS)
            for t in tasks:
                day = (t.get("reminder_date") or t.get("due_date") or "")[:10]
                if not day or not _valid_date(day):
                    continue
                st = (t.get("reminder_time") or "").strip() or None
                desc = "\n".join(filter(None, [t.get("description"), f"Open in Gamaa ERP: {base}/tasks/{t['id']}"]))
                lines.extend(_ics_event(
                    f"task-{t['id']}", f"Task: {t.get('title') or 'Untitled task'}", day,
                    start_time=st, description=desc,
                    reminder_minutes=15 if st else 1440,
                ))
        lines.append("END:VCALENDAR")
        body = ("\r\n".join(lines) + "\r\n").encode("utf-8")
        return Response(
            content=body,
            media_type="text/calendar; charset=utf-8",
            headers={
                "Content-Disposition": 'inline; filename="gamaa-calendar.ics"',
                "Cache-Control": "private, max-age=300",
                "X-Content-Type-Options": "nosniff",
            },
        )
    finally:
        clear_scope()
