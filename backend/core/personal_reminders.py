"""Reminders for people: through the bell, and by email when email is on.

* Calendar reminders. An event's reminder (reminder_minutes) fires once, at the
  right minute, for the people on it: the creator, attendees and invited staff.
  It is "starting in N min", or "starting now" within a few minutes of the start.
* Daily reminders, from REMINDER_DIGEST_HOUR_IST (default 08:00) in business time:
  - tasks due today or tomorrow, to whoever the task is assigned to;
  - staff documents that expire within 30 days (reminded at 30, 14, 7, 1 and 0
    days before) and, once expired, one nudge a week.

Every reminder has a dedup key, so the scheduler can run these often and nothing
is sent twice. Each reminder goes through core.notifications.emit, so the bell,
the person's notification settings and the email outbox all apply to it.
"""
from __future__ import annotations

import logging
import os
from datetime import date, datetime, timedelta
from typing import Optional

from core.access_control import task_assignee_user_ids
from core.attendance_engine import now_ist
from core.db import db
from core.email_outbox import prune
from core.notifications import emit
from core.scoped_db import clear_scope, sdb, set_scope_from_user

logger = logging.getLogger("personal_reminders")

EVENT_LOOKBACK_MINUTES = 5
DOC_THRESHOLDS = (30, 14, 7, 1, 0)
DEFAULT_DIGEST_HOUR = 8


def digest_hour() -> int:
    try:
        return min(23, max(0, int(os.environ.get("REMINDER_DIGEST_HOUR_IST") or DEFAULT_DIGEST_HOUR)))
    except ValueError:
        return DEFAULT_DIGEST_HOUR


def _dmy(value: str) -> str:
    v = str(value or "")[:10]
    return f"{v[8:10]}/{v[5:7]}/{v[0:4]}" if len(v) == 10 else v


def event_reminder_due(start_time: Optional[str], reminder_minutes: Optional[int],
                       now: datetime) -> Optional[int]:
    """Minutes until the event if its reminder is due at `now` (IST), else None.
    Due from `reminder_minutes` before the start until a few minutes after it."""
    if reminder_minutes is None or not start_time or ":" not in str(start_time):
        return None
    try:
        hh, mm = int(str(start_time)[:2]), int(str(start_time)[3:5])
        start = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
    except (TypeError, ValueError):
        return None
    minutes_until = (start - now).total_seconds() / 60.0
    if -EVENT_LOOKBACK_MINUTES <= minutes_until <= reminder_minutes:
        return round(minutes_until)
    return None


def doc_expiry_bucket(expires_on: Optional[str], today: date) -> Optional[str]:
    """The reminder due today for a staff document, or None.
    'd30', 'd14', 'd7', 'd1' or 'd0' before expiry; 'expired-<year>-W<week>' weekly after."""
    try:
        expiry = date.fromisoformat(str(expires_on or "")[:10])
    except ValueError:
        return None
    days_left = (expiry - today).days
    if days_left < 0:
        year, week, _ = today.isocalendar()
        return f"expired-{year}-W{week:02d}"
    if days_left in DOC_THRESHOLDS:
        return f"d{days_left}"
    return None


async def _active_org_ids() -> list[str]:
    return [o["org_id"] async for o in db.organizations.find(
        {"is_active": {"$ne": False}, "is_suspended": {"$ne": True}}, {"_id": 0, "org_id": 1})
        if o.get("org_id")]


async def _event_recipients(org_id: str, event: dict) -> list[str]:
    ids = set(event.get("attendee_ids") or [])
    creator = str(event.get("created_by") or "")
    if creator and not creator.startswith("system"):
        ids.add(creator)
    employee_ids = event.get("employee_ids") or []
    if employee_ids:
        async for emp in sdb.employees.find({"id": {"$in": employee_ids}}, {"_id": 0, "user_id": 1}):
            if emp.get("user_id"):
                ids.add(emp["user_id"])
    return sorted(ids)


async def run_event_reminders(now: Optional[datetime] = None) -> dict:
    """Fire calendar reminders that are due now, for every workspace."""
    now = now or now_ist()
    today = now.date().isoformat()
    sent = 0
    for org_id in await _active_org_ids():
        set_scope_from_user({"org_id": org_id, "email": "", "is_super_admin": False})
        try:
            events = await sdb.calendar_events.find(
                {"date": today, "start_time": {"$nin": [None, ""]}, "reminder_minutes": {"$ne": None},
                 "collection_reminder": {"$ne": True}},
                {"_id": 0, "id": 1, "title": 1, "date": 1, "start_time": 1, "reminder_minutes": 1,
                 "location": 1, "created_by": 1, "attendee_ids": 1, "employee_ids": 1},
            ).to_list(500)
            for event in events:
                minutes = event_reminder_due(event.get("start_time"), event.get("reminder_minutes"), now)
                if minutes is None:
                    continue
                recipients = await _event_recipients(org_id, event)
                if not recipients:
                    continue
                name = (event.get("title") or "Event")[:80]
                title = f"Starting now · {name}" if minutes <= 0 else f"Starting in {minutes} min · {name}"
                body = f"Starts at {event['start_time']}" + (f" · {event['location']}" if event.get("location") else "")
                sent += await emit(
                    recipients, "reminder", title, body, link="/calendar", priority="normal",
                    dedup_key=f"event-reminder:{event['id']}:{today}:{event['start_time']}:{event.get('reminder_minutes')}")
        except Exception as exc:  # noqa: BLE001 - one workspace must not stop the others
            logger.warning("[reminders] event reminders failed for one workspace: %s", type(exc).__name__)
        finally:
            clear_scope()
    return {"date": today, "reminders": sent}


async def _emit_task_due(org_id: str, today: date) -> int:
    tomorrow = today + timedelta(days=1)
    labels = {today.isoformat(): "today", tomorrow.isoformat(): "tomorrow"}
    sent = 0
    async for task in sdb.tasks.find(
            {"status": {"$ne": "done"}, "due_date": {"$in": list(labels)}},
            {"_id": 0, "id": 1, "title": 1, "due_date": 1, "assignee_id": 1, "assignees": 1,
             "assignee_name": 1}):
        # Assignees may be employee ids (the Tasks board), user ids or a legacy name.
        recipients = await task_assignee_user_ids(
            org_id, task.get("assignee_id"), task.get("assignees"), task.get("assignee_name"))
        if not recipients:
            continue
        due, when = task["due_date"], labels[task["due_date"]]
        sent += await emit(
            sorted(recipients), "task_due",
            f"Task due {when} · {(task.get('title') or 'Task')[:60]}", f"Due {_dmy(due)}",
            link=f"/tasks/{task['id']}", priority="high" if when == "today" else "normal",
            meta={"task_id": task["id"]}, dedup_key=f"task-due:{task['id']}:{due}:{when}")
    return sent


async def _emit_doc_expiry(org_id: str, today: date) -> int:
    sent = 0
    async for emp in sdb.employees.find(
            {"documents": {"$exists": True, "$ne": []}},
            {"_id": 0, "id": 1, "name": 1, "first_name": 1, "last_name": 1, "user_id": 1,
             "email": 1, "documents.id": 1, "documents.label": 1, "documents.expires_on": 1,
             "documents.registration_number": 1}):
        uid = emp.get("user_id")
        if not uid and emp.get("email"):
            found = await db.users.find_one({"org_id": org_id, "email": emp["email"]}, {"_id": 0, "user_id": 1})
            uid = (found or {}).get("user_id")
        if not uid:
            continue
        name = (emp.get("name") or f"{emp.get('first_name') or ''} {emp.get('last_name') or ''}").strip() \
            or "Staff member"
        for doc in emp.get("documents") or []:
            bucket = doc_expiry_bucket(doc.get("expires_on"), today)
            if not bucket:
                continue
            label = (doc.get("label") or "Document")[:80]
            if bucket.startswith("expired"):
                title, priority = f"Document expired · {label}", "high"
            else:
                days = int(bucket[1:])
                if days == 0:
                    title = f"Document expires today · {label}"
                else:
                    title = f"Document expires in {days} day{'s' if days != 1 else ''} · {label}"
                priority = "high" if days <= 7 else "normal"
            number = doc.get("registration_number")
            body = " · ".join(filter(None, [
                name, f"No. {number}" if number else None, f"expires {_dmy(doc.get('expires_on'))}"]))
            sent += await emit(
                [uid], "doc_expiry", title, body,
                link=f"/employees/{emp['id']}", priority=priority,
                meta={"employee_id": emp["id"], "doc_id": doc.get("id")},
                dedup_key=f"doc-expiry:{emp['id']}:{doc.get('id') or label}:{doc.get('expires_on')}:{bucket}")
    return sent


async def run_daily(now: Optional[datetime] = None) -> dict:
    """Tasks due soon and staff documents, for every workspace, from the digest hour."""
    now = now or now_ist()
    if now.hour < digest_hour():
        return {"skipped": "before the digest hour"}
    today = now.date()
    pruned = 0
    if now.hour == digest_hour() and now.minute < 15:
        # Once a day: drop finished reminder-email rows past the retention period.
        pruned = await prune()
    totals = {"task_due": 0, "doc_expiry": 0}
    for org_id in await _active_org_ids():
        set_scope_from_user({"org_id": org_id, "email": "", "is_super_admin": False})
        try:
            totals["task_due"] += await _emit_task_due(org_id, today)
            totals["doc_expiry"] += await _emit_doc_expiry(org_id, today)
        except Exception as exc:  # noqa: BLE001 - one workspace must not stop the others
            logger.warning("[reminders] daily reminders failed for one workspace: %s", type(exc).__name__)
        finally:
            clear_scope()
    return {"date": today.isoformat(), "emitted": totals, "pruned_email_rows": pruned}
