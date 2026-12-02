"""Meeting minutes: record a project meeting, then issue it.

Flow: the organiser records a draft (who attended, what was decided, and action items
with an owner and a date). Issuing the minutes locks them, turns every action item that
has an owner into a task in the Tasks module (the owner is told), and tells the attendees
who use the system. Ticking an action on issued minutes marks its linked task done (or
reopens it), so the Tasks module and the minutes never disagree.
"""
import re
from typing import List, Literal, Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request
from pydantic import Field

from core.access_control import get_visible_project, user_identity_ids
from core.audit import audit
from core.deps import require_user
from core.helpers import iso_now, new_id, next_sequence
from core.limits import MAX_LIST_ROWS
from core.notifications import emit
from core.rbac import has_any_permission, has_permission
from core.scoped_db import sdb
from core.tenancy import user_org_id
from models.base import FiniteModel
from models.task import LANE_TO_DEFAULT_STATUS, TIMELINE_EVENTS

router = APIRouter()

MeetingType = Literal["Client review", "Design coordination", "Consultant coordination",
                      "Site meeting", "Internal review", "Other"]
_TIME = re.compile(r"([01]\d|2[0-3]):[0-5]\d")


class AttendeeIn(FiniteModel):
    name: str = Field(min_length=2, max_length=120)
    user_id: Optional[str] = None
    organisation: Optional[str] = Field(default=None, max_length=120)


class DecisionIn(FiniteModel):
    text: str = Field(min_length=3, max_length=500)


class ActionIn(FiniteModel):
    text: str = Field(min_length=3, max_length=300)
    owner_user_id: Optional[str] = None
    due_date: Optional[str] = None


class MeetingIn(FiniteModel):
    title: str = Field(min_length=3, max_length=160)
    meeting_type: MeetingType = "Design coordination"
    meeting_date: str = Field(min_length=10, max_length=10)
    start_time: Optional[str] = None
    location: Optional[str] = Field(default=None, max_length=160)
    agenda: Optional[str] = Field(default=None, max_length=4000)
    attendees: List[AttendeeIn] = Field(default_factory=list, max_length=60)
    decisions: List[DecisionIn] = Field(default_factory=list, max_length=60)
    actions: List[ActionIn] = Field(default_factory=list, max_length=80)


class MeetingUpdate(FiniteModel):
    title: Optional[str] = Field(default=None, min_length=3, max_length=160)
    meeting_type: Optional[MeetingType] = None
    meeting_date: Optional[str] = None
    start_time: Optional[str] = None
    location: Optional[str] = Field(default=None, max_length=160)
    agenda: Optional[str] = Field(default=None, max_length=4000)
    attendees: Optional[List[AttendeeIn]] = Field(default=None, max_length=60)
    decisions: Optional[List[DecisionIn]] = Field(default=None, max_length=60)
    actions: Optional[List[ActionIn]] = Field(default=None, max_length=80)


class ActionStatusIn(FiniteModel):
    status: Literal["open", "done"]


def _can_record(user: dict) -> bool:
    return has_any_permission(user, "tasks.create", "tasks.update", "projects.update")


def _can_manage(user: dict) -> bool:
    return has_permission(user, "projects.update")


def _check_time(value: Optional[str]) -> None:
    if value and not _TIME.fullmatch(value):
        raise HTTPException(status_code=400, detail="Start time must look like 14:30")


def _text(value: Optional[str]) -> Optional[str]:
    return (value or "").strip() or None


def _event(user: dict, action: str, note: Optional[str] = None) -> dict:
    return {"at": iso_now(), "by": user["user_id"], "by_name": user.get("name"),
            "action": action, "note": _text(note)}


async def _member_name(user_id: str) -> Optional[str]:
    """Attendees and action owners must belong to this company (users, else employees)."""
    u = await sdb.users.find_one({"user_id": user_id}, {"_id": 0, "name": 1}) \
        or await sdb.employees.find_one({"user_id": user_id}, {"_id": 0, "first_name": 1, "last_name": 1})
    if not u:
        raise HTTPException(status_code=400, detail="Choose a team member from this company")
    return u.get("name") or " ".join(x for x in [u.get("first_name"), u.get("last_name")] if x) or None


async def _clean_attendees(items) -> list:
    out = []
    for a in items:
        uid = a.user_id or None
        name = a.name.strip()
        if uid:
            name = await _member_name(uid) or name
        out.append({"name": name, "user_id": uid, "organisation": _text(a.organisation), "present": True})
    return out


def _clean_decisions(items) -> list:
    return [{"id": new_id("dec_"), "text": d.text.strip()} for d in items]


async def _clean_actions(items) -> list:
    out = []
    for a in items:
        owner = a.owner_user_id or None
        owner_name = await _member_name(owner) if owner else None
        out.append({"id": new_id("act_"), "text": a.text.strip(), "owner_user_id": owner,
                    "owner_name": owner_name, "due_date": a.due_date or None,
                    "status": "open", "task_id": None})
    return out


async def _load(user: dict, meeting_id: str) -> dict:
    m = await sdb.meetings.find_one({"id": meeting_id}, {"_id": 0})
    if not m:
        raise HTTPException(status_code=404, detail="Minutes not found")
    await get_visible_project(user, m["project_id"])
    return m


async def _with_task_state(meetings: list) -> list:
    """An action that became a task shows the task's live lane, so ticking a task in the
    Tasks module is reflected in the minutes too."""
    task_ids = [a["task_id"] for m in meetings for a in m.get("actions", []) if a.get("task_id")]
    lanes = {}
    if task_ids:
        async for t in sdb.tasks.find({"id": {"$in": task_ids}}, {"_id": 0, "id": 1, "status": 1}):
            lanes[t["id"]] = t.get("status")
    for m in meetings:
        for a in m.get("actions", []):
            if a.get("task_id"):
                lane = lanes.get(a["task_id"]) or "removed"
                a["task_lane"] = lane
                a["status"] = "done" if lane == "done" else "open"
    return meetings


async def _present(m: dict) -> dict:
    return (await _with_task_state([m]))[0]


async def _tell(user_ids: list, kind: str, title: str, body: str, link: str, meeting_id: str) -> None:
    """A failed notice must never undo the minutes it reports."""
    try:
        await emit([u for u in user_ids if u], kind, title, body=body, link=link, meta={"meeting_id": meeting_id})
    except Exception:  # noqa: BLE001
        pass


def _task_for_action(user: dict, meeting: dict, action: dict, project_name: Optional[str]) -> dict:
    """The task an action item becomes. Same fields and first timeline entry the Tasks module writes."""
    now = iso_now()
    return {
        "id": new_id("tsk_"), "title": action["text"][:160],
        "description": f"Action item from {meeting['number']} · {meeting['title']}",
        "project_id": meeting["project_id"], "project_name": project_name,
        "task_type": "employee", "priority": "medium",
        "status": "todo", "status_detail": LANE_TO_DEFAULT_STATUS["todo"],
        "assignee_id": action["owner_user_id"], "assignee_name": action.get("owner_name"), "assignees": [],
        "follow_ups": [], "attachments": [], "reference_links": [],
        "start_date": None, "due_date": action.get("due_date"),
        "source": {"type": "meeting", "meeting_id": meeting["id"], "number": meeting["number"],
                   "action_id": action["id"]},
        "assigned_by": user["user_id"], "assigned_by_name": user.get("name"),
        "created_by": user["user_id"], "created_by_name": user.get("name"),
        "created_at": now, "updated_at": now,
        "timeline": [{"id": new_id("evt_"), "event": TIMELINE_EVENTS["CREATED"],
                      "details": f"Created from {meeting['number']}", "actor": user["user_id"],
                      "actor_name": user.get("name"), "at": now}],
    }


@router.get("/projects/{project_id}/meetings")
async def list_meetings(project_id: str, request: Request,
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await get_visible_project(user, project_id)
    rows = await sdb.meetings.find({"project_id": project_id}, {"_id": 0}) \
        .sort("meeting_date", -1).to_list(MAX_LIST_ROWS)
    rows = await _with_task_state(rows)
    counts = {"draft": 0, "issued": 0, "open_actions": 0}
    for m in rows:
        counts[m["status"]] = counts.get(m["status"], 0) + 1
        if m["status"] == "issued":
            counts["open_actions"] += sum(1 for a in m.get("actions", []) if a.get("status") == "open")
    ids = await user_identity_ids(user)
    return {"meetings": rows, "counts": counts, "can_create": _can_record(user),
            "can_manage": _can_manage(user), "my_ids": sorted(i for i in ids if i)}


@router.post("/projects/{project_id}/meetings")
async def create_meeting(project_id: str, payload: MeetingIn, request: Request,
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    """Record a draft. Nothing is sent or turned into tasks until the minutes are issued."""
    user = await require_user(request, session_token, authorization)
    if not _can_record(user):
        raise HTTPException(status_code=403, detail="You cannot record meetings")
    await get_visible_project(user, project_id)
    _check_time(payload.start_time)
    attendees = await _clean_attendees(payload.attendees)   # people are checked before a number is used
    actions = await _clean_actions(payload.actions)
    seq = await next_sequence(user_org_id(user) or "org_default", f"meeting:{project_id}", 0)
    now = iso_now()
    doc = {
        "id": new_id("mtg_"), "number": f"MOM-{seq - 1000:03d}", "project_id": project_id,
        "title": payload.title.strip(), "meeting_type": payload.meeting_type,
        "meeting_date": payload.meeting_date, "start_time": payload.start_time or None,
        "location": _text(payload.location), "agenda": _text(payload.agenda),
        "attendees": attendees,
        "decisions": _clean_decisions(payload.decisions),
        "actions": actions,
        "status": "draft", "issued_at": None, "issued_by_name": None,
        "created_by": user["user_id"], "created_by_name": user.get("name"),
        "created_at": now, "updated_at": now,
        "history": [_event(user, "recorded")],
    }
    await sdb.meetings.insert_one(dict(doc))
    await audit(user, "meeting.record", target=doc["id"], target_type="meeting",
                meta={"project_id": project_id, "number": doc["number"]})
    return doc


@router.patch("/meetings/{meeting_id}")
async def edit_meeting(meeting_id: str, payload: MeetingUpdate, request: Request,
                       session_token: Optional[str] = Cookie(default=None),
                       authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    m = await _load(user, meeting_id)
    if m["status"] != "draft":
        raise HTTPException(status_code=409, detail="Issued minutes are locked and stay on record")
    if m.get("created_by") != user["user_id"] and not _can_manage(user):
        raise HTTPException(status_code=403, detail="Only the organiser or a manager can edit these minutes")
    given = payload.model_fields_set
    patch = {}
    if "title" in given and payload.title:
        patch["title"] = payload.title.strip()
    if "meeting_type" in given and payload.meeting_type:
        patch["meeting_type"] = payload.meeting_type
    if "meeting_date" in given and payload.meeting_date:
        patch["meeting_date"] = payload.meeting_date
    if "start_time" in given:
        _check_time(payload.start_time)
        patch["start_time"] = payload.start_time or None
    if "location" in given:
        patch["location"] = _text(payload.location)
    if "agenda" in given:
        patch["agenda"] = _text(payload.agenda)
    if "attendees" in given:
        patch["attendees"] = await _clean_attendees(payload.attendees or [])
    if "decisions" in given:
        patch["decisions"] = _clean_decisions(payload.decisions or [])
    if "actions" in given:
        patch["actions"] = await _clean_actions(payload.actions or [])
    if patch:
        await sdb.meetings.update_one(
            {"id": meeting_id, "status": "draft"},
            {"$set": {**patch, "updated_at": iso_now()},
             "$push": {"history": _event(user, "edited", ", ".join(sorted(patch)))}})
        await audit(user, "meeting.update", target=meeting_id, target_type="meeting",
                    meta={"fields": sorted(patch)})
    return await _present(await _load(user, meeting_id))


@router.post("/meetings/{meeting_id}/issue")
async def issue_meeting(meeting_id: str, request: Request,
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    """Lock the minutes, turn owned action items into tasks, and tell the owners and attendees."""
    user = await require_user(request, session_token, authorization)
    if not _can_record(user):
        raise HTTPException(status_code=403, detail="You cannot issue minutes")
    m = await _load(user, meeting_id)
    if m.get("created_by") != user["user_id"] and not _can_manage(user):
        raise HTTPException(status_code=403, detail="Only the organiser or a manager can issue these minutes")
    if m["status"] != "draft":
        raise HTTPException(status_code=409, detail="These minutes are already issued")
    project = await get_visible_project(user, m["project_id"])
    actions, created = [], []
    for a in m.get("actions", []):
        if a.get("owner_user_id") and not a.get("task_id"):
            task = _task_for_action(user, m, a, project.get("name"))
            await sdb.tasks.insert_one(dict(task))
            a = {**a, "task_id": task["id"]}
            created.append(a)
        actions.append(a)
    now = iso_now()
    result = await sdb.meetings.update_one(
        {"id": meeting_id, "status": "draft"},
        {"$set": {"status": "issued", "issued_at": now, "issued_by_name": user.get("name"),
                  "actions": actions, "updated_at": now},
         "$push": {"history": _event(user, "issued", f"{len(created)} action item(s) became tasks")}})
    if not result.modified_count:
        raise HTTPException(status_code=409, detail="These minutes changed meanwhile. Refresh and check.")
    await audit(user, "meeting.issue", target=meeting_id, target_type="meeting",
                meta={"number": m["number"], "tasks": len(created)})
    for a in created:
        if a["owner_user_id"] != user["user_id"]:
            await _tell([a["owner_user_id"]], "task_assigned", f"New task · {a['text'][:60]}",
                        f"From {m['number']} · {m['title']}", f"/tasks/{a['task_id']}", meeting_id)
    attendee_ids = [x["user_id"] for x in m.get("attendees", [])
                    if x.get("user_id") and x["user_id"] != user["user_id"]]
    await _tell(attendee_ids, "meeting", f"Minutes issued · {m['number']}", m["title"],
                f"/projects/{m['project_id']}?tab=Meetings", meeting_id)
    return await _present(await _load(user, meeting_id))


@router.post("/meetings/{meeting_id}/actions/{action_id}")
async def set_action_status(meeting_id: str, action_id: str, payload: ActionStatusIn, request: Request,
                            session_token: Optional[str] = Cookie(default=None),
                            authorization: Optional[str] = Header(default=None)):
    """Tick or reopen an action. Its linked task follows, so the Tasks module stays in step."""
    user = await require_user(request, session_token, authorization)
    m = await _load(user, meeting_id)
    if m["status"] != "issued":
        raise HTTPException(status_code=409, detail="Issue the minutes before tracking action items")
    action = next((a for a in m.get("actions", []) if a.get("id") == action_id), None)
    if not action:
        raise HTTPException(status_code=404, detail="Action item not found")
    mine = await user_identity_ids(user)
    if not _can_manage(user) and action.get("owner_user_id") not in mine:
        raise HTTPException(status_code=403, detail="Only the person this action is for, or a manager, can tick it")
    now = iso_now()
    if action.get("task_id"):
        lane = "done" if payload.status == "done" else "todo"
        await sdb.tasks.update_one(
            {"id": action["task_id"]},
            {"$set": {"status": lane, "status_detail": LANE_TO_DEFAULT_STATUS[lane], "updated_at": now},
             "$push": {"timeline": {
                 "id": new_id("evt_"), "event": TIMELINE_EVENTS["STATUS_CHANGED"],
                 "details": f"{m['number']} action {'ticked' if lane == 'done' else 'reopened'}",
                 "actor": user["user_id"], "actor_name": user.get("name"), "at": now}}})
    await sdb.meetings.update_one(
        {"id": meeting_id, "actions.id": action_id},
        {"$set": {"actions.$.status": payload.status, "updated_at": now},
         "$push": {"history": _event(user, "action", f"{payload.status}: {action['text'][:80]}")}})
    return await _present(await _load(user, meeting_id))


@router.delete("/meetings/{meeting_id}")
async def delete_meeting(meeting_id: str, request: Request,
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    """Only a draft can be removed. Issued minutes stay on record."""
    user = await require_user(request, session_token, authorization)
    m = await _load(user, meeting_id)
    if m.get("created_by") != user["user_id"] and not _can_manage(user):
        raise HTTPException(status_code=403, detail="Only the organiser or a manager can delete these minutes")
    if m["status"] != "draft":
        raise HTTPException(status_code=409, detail="Issued minutes stay on record")
    result = await sdb.meetings.delete_one({"id": meeting_id, "status": "draft"})
    if result.deleted_count:
        await audit(user, "meeting.delete", target=meeting_id, target_type="meeting", meta={"number": m["number"]})
    return {"ok": True}
