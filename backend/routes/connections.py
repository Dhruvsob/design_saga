"""Connections (2026-12-04): one page that says whether each outside service and
automatic job is working, and what to do when one is not. Admin only.

  GET /system/connections -> {"checked_at", "cards": [...], "jobs": [...]}

Each card has a status ("ok", "attention" or "off"), one plain sentence and a
few facts. Read-only, and it never returns a host, user name, password, token
or stored error text. It reuses what the services already record:
email_outbox, google_calendar_connections, job_status and office_locations.
"""
from datetime import timedelta
from typing import Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request

from core import email_outbox, mailer
from core.db import db
from core.deps import require_user
from core.google_calendar import authorization_summary, is_configured as google_configured
from core.helpers import iso, now_utc
from core.rbac import has_permission
from core.scoped_db import sdb
from core.tenancy import user_org_id

router = APIRouter()

# Jobs run by core.jobs.run_job (server.py schedulers), with how often each
# runs. A job is late when it has not succeeded for twice that long plus a margin.
JOBS = (
    ("event_reminders", "Meeting and event reminders", timedelta(minutes=1)),
    ("email_outbox", "Reminder emails", timedelta(minutes=1)),
    ("daily_person_reminders", "Daily task and document reminders", timedelta(minutes=15)),
    ("checkout_reminders", "Check-out reminders", timedelta(minutes=15)),
    ("notification_scan", "Due and overdue checks", timedelta(hours=6)),
    ("recurring_expense_scan", "Recurring expenses", timedelta(hours=6)),
)
LATE_MARGIN = timedelta(minutes=20)


def _plural(n: int, word: str) -> str:
    if n == 1:
        return f"{n} {word}"
    return f"{n} people" if word == "person" else f"{n} {word}s"


def _has(n: int) -> str:
    return "has" if n == 1 else "have"


def job_state(row: Optional[dict], every: timedelta, now) -> str:
    """'ok', 'late', 'failing' or 'not_run' for one job_status row."""
    if not row or not row.get("last_success_at") and not row.get("last_failure_at"):
        return "not_run"
    if int(row.get("consecutive_failures") or 0) > 0:
        return "failing"
    last = str(row.get("last_success_at") or "")
    if not last or last < iso(now - (every * 2 + LATE_MARGIN)):
        return "late"
    return "ok"


async def _email_card(org_id: str, since: str) -> dict:
    status = email_outbox.status()
    counts = {}
    async for row in db.email_outbox.aggregate([
        {"$match": {"org_id": org_id, "created_at": {"$gte": since}}},
        {"$group": {"_id": "$status", "n": {"$sum": 1}}},
    ]):
        counts[row["_id"]] = row["n"]
    people = await db.users.count_documents({"org_id": org_id, "is_active": {"$ne": False}})
    with_email = 0
    async for u in db.users.find({"org_id": org_id, "is_active": {"$ne": False}}, {"_id": 0, "email": 1}):
        if mailer.valid_address(str(u.get("email") or "")):
            with_email += 1
    sent, failed = counts.get("sent", 0), counts.get("failed", 0)
    if not status["configured"]:
        state, summary = "off", ("Not set up. Reminders still appear in the bell; once an email account is "
                                 "added on the server, they are emailed to each person too.")
    elif not status["enabled"]:
        state, summary = "attention", "Set up, but switched off on the server, so no reminder emails go out."
    elif failed:
        state, summary = "attention", f"{_plural(failed, 'email')} could not be sent in the last 7 days."
    else:
        state, summary = "ok", f"Working. {_plural(sent, 'reminder email')} sent in the last 7 days."
    return {
        "key": "email", "title": "Email", "state": state, "summary": summary,
        "facts": [
            {"label": "Sent, last 7 days", "value": sent},
            {"label": "Waiting to send", "value": counts.get("pending", 0)},
            {"label": "Could not send, last 7 days", "value": failed},
            {"label": "People with an email address", "value": f"{with_email} of {people}"},
            {"label": "Limit per person per day", "value": status["daily_limit"]},
        ],
        "can_test": bool(status["configured"]),
        "how": "Free: uses an email account the studio already has (for example Gmail with an app password).",
    }


async def _google_card(org_id: str) -> dict:
    configured = google_configured()
    rows = await db.google_calendar_connections.find(
        {"org_id": org_id},
        {"_id": 0, "status": 1, "last_sync_at": 1, "authorized_at": 1, "created_at": 1,
         "reconnect_required_at": 1}).to_list(500)
    connected = [r for r in rows if r.get("status") == "connected"]
    paused = [r for r in rows if r.get("status") == "reconnect_required"]
    waiting = await db.google_calendar_sync_queue.count_documents({"org_id": org_id, "status": "pending"})
    last_sync = max((str(r.get("last_sync_at") or "") for r in connected), default="") or None
    testing_limit = any(authorization_summary(r).get("testing_limit_likely") for r in paused)
    if not configured:
        state, summary = "off", "Not set up on the server, so calendars stay inside the ERP."
    elif paused:
        state = "attention"
        summary = f"{_plural(len(paused), 'person')} must reconnect Google Calendar from the Calendar page."
        if testing_limit:
            summary += (" Google stops these connections after 7 days while the studio's Google app is in "
                        "Testing mode; publishing the app in Google Cloud ends that.")
    elif not connected:
        state, summary = "off", "Ready. Each person connects their own Google Calendar from the Calendar page."
    else:
        state, summary = "ok", f"Working for {_plural(len(connected), 'person')}."
    return {
        "key": "google_calendar", "title": "Google Calendar", "state": state, "summary": summary,
        "facts": [
            {"label": "People connected", "value": len(connected)},
            {"label": "Need to reconnect", "value": len(paused)},
            {"label": "Changes waiting to sync", "value": waiting},
            {"label": "Last sync", "value": last_sync, "kind": "datetime"},
        ],
        "link": "/calendar",
        "how": "Free: Google Calendar API within Google's free limits.",
    }


async def _whatsapp_card() -> dict:
    clients = await sdb.clients.count_documents({"archived": {"$ne": True}})
    with_phone = await sdb.clients.count_documents(
        {"archived": {"$ne": True}, "phone": {"$nin": [None, ""]}})
    vendors = await sdb.vendors_acc.count_documents({"active": {"$ne": False}})
    vendors_phone = await sdb.vendors_acc.count_documents(
        {"active": {"$ne": False}, "phone": {"$nin": [None, ""]}})
    missing = clients - with_phone
    summary = "Ready. Reminder buttons open WhatsApp with the message written; you press Send."
    if missing:
        summary += (f" {_plural(missing, 'client')} {_has(missing)} no phone number yet, so "
                    f"{'that reminder cannot' if missing == 1 else 'their reminders cannot'} open WhatsApp.")
    return {
        "key": "whatsapp", "title": "WhatsApp", "state": "attention" if missing else "ok", "summary": summary,
        "facts": [
            {"label": "Clients with a phone number", "value": f"{with_phone} of {clients}"},
            {"label": "Vendors with a phone number", "value": f"{vendors_phone} of {vendors}"},
        ],
        "link": "/clients",
        "how": "Free: click-to-chat from your own WhatsApp. Nothing is sent without you.",
    }


async def _maps_card() -> dict:
    offices = await sdb.office_locations.count_documents({"is_active": True, "kind": "office"})
    sites = await sdb.office_locations.count_documents({"is_active": True, "kind": "site"})
    if offices:
        state, summary = "ok", "Check-in confirms that people are at the office or a project site."
    else:
        state, summary = "attention", ("No office location yet, so check-in cannot confirm that people are "
                                       "at the office. Add it under Attendance.")
    return {
        "key": "maps", "title": "Attendance map", "state": state, "summary": summary,
        "facts": [
            {"label": "Office locations", "value": offices},
            {"label": "Project site locations", "value": sites},
        ],
        "link": "/attendance",
        "how": "Free: the phone's location and an open map. No paid map service.",
    }


async def _security_card(org_id: str, since: str) -> dict:
    people = [u["user_id"] async for u in db.users.find(
        {"org_id": org_id, "is_active": {"$ne": False}}, {"_id": 0, "user_id": 1})]
    with_pin = await db.user_app_locks.count_documents({"user_id": {"$in": people}, "enabled": True}) if people else 0
    two_step = await db.user_two_factor.count_documents({"user_id": {"$in": people}, "enabled": True}) if people else 0
    org_doc = await db.organizations.find_one({"org_id": org_id}, {"_id": 0, "security_policy": 1}) or {}
    admins_must = bool((org_doc.get("security_policy") or {}).get("admins_must_use_two_step"))
    audited = await db.audit_log.count_documents({"org_id": org_id, "at": {"$gte": since}})
    no_pin = len(people) - with_pin
    summary = "Every change is recorded in the Audit Log, and each person has a personal App PIN."
    if no_pin:
        summary = (f"{_plural(no_pin, 'person')} {_has(no_pin)} not set an App PIN yet and will be asked at "
                   "the next sign-in. Every change is recorded in the Audit Log.")
    return {
        "key": "security", "title": "Security", "state": "ok", "summary": summary,
        "facts": [
            {"label": "People with an App PIN", "value": f"{with_pin} of {len(people)}"},
            {"label": "People with two-step sign-in", "value": f"{two_step} of {len(people)}"},
            {"label": "Admins must use two-step", "value": "Yes" if admins_must else "No"},
            {"label": "Changes recorded, last 30 days", "value": audited},
        ],
        "link": "/settings/audit",
        "how": "Each person turns on two-step sign-in and signs out their own devices from Security "
               "(the shield next to their name).",
    }


@router.get("/system/connections")
async def system_connections(request: Request,
                             session_token: Optional[str] = Cookie(default=None),
                             authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "*.*"):
        raise HTTPException(status_code=403, detail="Only an Admin can see the connections")
    org_id = user_org_id(user)
    if not org_id:
        raise HTTPException(status_code=400, detail="Switch into an organisation first")
    now = now_utc()
    week = iso(now - timedelta(days=7))
    month = iso(now - timedelta(days=30))

    status_rows = {r["name"]: r async for r in db.job_status.find(
        {"name": {"$in": [name for name, _label, _every in JOBS]}}, {"_id": 0})}
    jobs = []
    for name, label, every in JOBS:
        row = status_rows.get(name)
        jobs.append({
            "key": name, "label": label, "every_minutes": int(every.total_seconds() // 60),
            "state": job_state(row, every, now),
            "last_success_at": (row or {}).get("last_success_at"),
            "last_failure_at": (row or {}).get("last_failure_at"),
        })
    troubled = [j for j in jobs if j["state"] in ("failing", "late")]
    automation = {
        "key": "automation", "title": "Automatic jobs",
        "state": "attention" if troubled else "ok",
        "summary": (f"{_plural(len(troubled), 'job')} did not run as planned: "
                    + ", ".join(j["label"].lower() for j in troubled) + ". They retry by themselves; "
                    "if this stays, restart the server or tell support.") if troubled else
                   "Reminders, emails and daily checks run by themselves on schedule.",
        "facts": [], "how": "Built in. No outside automation service needed.",
    }
    cards = [
        await _email_card(org_id, week),
        await _google_card(org_id),
        await _whatsapp_card(),
        await _maps_card(),
        automation,
        await _security_card(org_id, month),
    ]
    return {"checked_at": iso(now), "cards": cards, "jobs": jobs}
