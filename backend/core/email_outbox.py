"""Reminder emails: an outbox filled from the in-app notification bell.

While email is switched on, each notification written for a person whose kind is in
EMAIL_KINDS also gets one row in `email_outbox` (see core.notifications.emit). The
scheduler drains the outbox about once a minute: it claims pending rows, sends one
email per person (several reminders in one message), and records the result.

* A failed send goes back to pending with a growing delay, and is marked failed
  after MAX_ATTEMPTS.
* Each person gets at most daily_limit() emails a day, so a busy day cannot flood
  an inbox. Reminders over the limit stay in the bell and are marked skipped.
* A person can switch emails off with the bell's "Email me reminders" setting.
* The outbox stores the person's user id, not their address: the address is read
  from the profile at send time.
"""
from __future__ import annotations

import asyncio
import logging
import os
from datetime import datetime, timedelta, timezone
from typing import Callable, Optional

from core import mailer
from core.db import db
from core.helpers import business_today, iso, iso_now, new_id

logger = logging.getLogger("email_outbox")

# Kinds that reach a person by email. Quiet kinds (the evening check-out
# reminder, calendar sync, plain info notices) stay in the bell.
EMAIL_KINDS = frozenset({
    "task_assigned", "task_due", "task_overdue",
    "meeting", "reminder",
    "rfi_assigned", "rfi_overdue",
    "collection_reminder", "collection_due", "collection_overdue",
    "milestone_due", "milestone_overdue", "invoice_due", "invoice_overdue",
    "vendor_bill_due", "vendor_bill_overdue", "payroll_due",
    "leave_request", "leave_decided", "attendance_pending", "attendance_decided",
    "attendance_correction", "late_decided",
    "client_decision", "doc_expiry",
    "account_approved", "account_rejected",
})
MAX_ATTEMPTS = 5
CLAIM_BATCH = 200
STUCK_AFTER = timedelta(minutes=10)
KEEP_FINISHED_DAYS = 60
DEFAULT_DAILY_LIMIT = 40


def daily_limit() -> int:
    try:
        return max(1, int(os.environ.get("EMAIL_DAILY_LIMIT_PER_PERSON") or DEFAULT_DAILY_LIMIT))
    except ValueError:
        return DEFAULT_DAILY_LIMIT


def app_base_url() -> str:
    return (os.environ.get("APP_BASE_URL") or "").strip().rstrip("/")


def status() -> dict:
    """What the bell shows. Booleans and limits only: never a host, user or password."""
    return {"configured": mailer.configured(), "enabled": mailer.enabled(),
            "daily_limit": daily_limit()}


def _first_name(name) -> str:
    parts = mailer.clean_line(name, 80).split()
    return parts[0] if parts else ""


def compose(rows: list[dict], name: str = "") -> tuple[str, str]:
    """Subject and plain-text body for one person's reminders."""
    base = app_base_url()
    subject = rows[0]["title"] if len(rows) == 1 else f"{len(rows)} reminders from Gamaa ERP"
    first = _first_name(name)
    lines = [f"Hello {first}," if first else "Hello,", ""]
    for row in rows:
        lines.append(f"- {row['title']}")
        if row.get("body"):
            lines.append(f"  {row['body']}")
        if row.get("link"):
            lines.append(f"  Open: {base}{row['link']}" if base else f"  Open in Gamaa ERP: {row['link']}")
    lines += [
        "",
        "You get these emails because email reminders are on for your account.",
        'To stop them, open the bell in Gamaa ERP and untick "Email me reminders".',
    ]
    return subject, "\n".join(lines)


async def queue_notifications(docs: list[dict]) -> int:
    """Add outbox rows for notifications just written. Does nothing while email is off."""
    if not mailer.enabled() or not docs:
        return 0
    rows = []
    for doc in docs:
        if doc.get("kind") not in EMAIL_KINDS or not doc.get("user_id"):
            continue
        rows.append({
            "id": new_id("eml_"),
            "notification_id": doc.get("id"),
            "org_id": doc.get("org_id"),
            "user_id": doc["user_id"],
            "kind": doc["kind"],
            "title": str(doc.get("title") or "Reminder")[:200],
            "body": str(doc.get("body") or "")[:600],
            "link": doc.get("link"),
            "status": "pending",
            "attempts": 0,
            "next_attempt_at": None,
            "created_at": iso_now(),
        })
    if not rows:
        return 0
    optouts = {(p["user_id"], p.get("org_id")) async for p in db.notification_preferences.find(
        {"user_id": {"$in": sorted({r["user_id"] for r in rows})}, "email": False},
        {"_id": 0, "user_id": 1, "org_id": 1})}
    rows = [r for r in rows if (r["user_id"], r["org_id"]) not in optouts]
    if rows:
        await db.email_outbox.insert_many([dict(r) for r in rows], ordered=False)
    return len(rows)


async def _set(rows: list[dict], fields: dict) -> None:
    await db.email_outbox.update_many({"id": {"$in": [r["id"] for r in rows]}}, {"$set": fields})


async def _retry_or_fail(rows: list[dict], error: str) -> None:
    now = datetime.now(timezone.utc)
    for row in rows:
        attempts = int(row.get("attempts") or 0) + 1
        fields = {"attempts": attempts, "last_error": error[:200]}
        if attempts >= MAX_ATTEMPTS:
            fields["status"] = "failed"
        else:
            fields["status"] = "pending"
            fields["next_attempt_at"] = iso(now + timedelta(minutes=5 * attempts))
        await db.email_outbox.update_one({"id": row["id"]}, {"$set": fields})


async def _deliver_for_person(user_id: str, rows: list[dict], *, transport=None) -> dict:
    counts = {"sent": 0, "retry": 0, "skipped": 0}
    user = await db.users.find_one(
        {"user_id": user_id},
        {"_id": 0, "email": 1, "name": 1, "is_active": 1, "approval_status": 1}) or {}
    address = str(user.get("email") or "").strip()
    if (user.get("is_active") is False or user.get("approval_status") in ("pending", "rejected")
            or not mailer.valid_address(address)):
        await _set(rows, {"status": "skipped", "reason": "no usable email address", "finished_at": iso_now()})
        counts["skipped"] = len(rows)
        return counts
    sent_on = business_today().isoformat()
    already = await db.email_outbox.count_documents(
        {"user_id": user_id, "status": "sent", "sent_on": sent_on})
    room = max(0, daily_limit() - already)
    allowed, held = rows[:room], rows[room:]
    if held:
        await _set(held, {"status": "skipped", "reason": "daily limit reached", "finished_at": iso_now()})
        counts["skipped"] = len(held)
    if not allowed:
        return counts
    subject, body = compose(allowed, user.get("name") or "")
    try:
        message = mailer.build_message(address, subject, body)
        await asyncio.to_thread(mailer.send, message, transport=transport)
    except mailer.MailError as exc:
        await _retry_or_fail(allowed, str(exc))
        counts["retry"] = len(allowed)
        return counts
    await _set(allowed, {"status": "sent", "sent_at": iso_now(), "sent_on": sent_on,
                         "finished_at": iso_now()})
    counts["sent"] = len(allowed)
    return counts


async def drain(limit: int = CLAIM_BATCH, *, transport: Optional[Callable] = None) -> dict:
    """Send what is due. Called by the scheduler; safe to run on several instances,
    because each row is claimed with one atomic update."""
    if not mailer.enabled():
        return {"enabled": False, "claimed": 0}
    await db.email_outbox.update_many(
        {"status": "sending", "claimed_at": {"$lt": iso(datetime.now(timezone.utc) - STUCK_AFTER)}},
        {"$set": {"status": "pending"}})
    claimed: list[dict] = []
    for _ in range(limit):
        row = await db.email_outbox.find_one_and_update(
            {"status": "pending",
             "$or": [{"next_attempt_at": None}, {"next_attempt_at": {"$lte": iso_now()}}]},
            {"$set": {"status": "sending", "claimed_at": iso_now()}},
            projection={"_id": 0})
        if not row:
            break
        claimed.append(row)
    by_person: dict[str, list[dict]] = {}
    for row in claimed:
        by_person.setdefault(row["user_id"], []).append(row)
    totals = {"enabled": True, "claimed": len(claimed), "sent": 0, "retry": 0, "skipped": 0}
    for user_id, rows in by_person.items():
        counts = await _deliver_for_person(user_id, rows, transport=transport)
        for key, value in counts.items():
            totals[key] += value
    if totals["claimed"]:
        logger.info("[email] claimed=%s sent=%s retry=%s skipped=%s",
                    totals["claimed"], totals["sent"], totals["retry"], totals["skipped"])
    return totals


async def send_test(address: str, name: str = "", *, transport=None) -> None:
    """One test message to the signed-in person. Works as soon as SMTP is set,
    even before reminders are switched on. Raises mailer.MailError on failure."""
    first = _first_name(name)
    greeting = f"Hello {first}," if first else "Hello,"
    body = (f"{greeting}\n\nThis is a test from Gamaa ERP.\n\n"
            "If you can read this, email reminders can reach you. Nothing else changes.")
    message = mailer.build_message(address, "Test email from Gamaa ERP", body)
    await asyncio.to_thread(mailer.send, message, transport=transport)


async def prune(days: int = KEEP_FINISHED_DAYS) -> int:
    """Delete finished rows older than `days`. Sent history is kept for that long."""
    cutoff = iso(datetime.now(timezone.utc) - timedelta(days=days))
    res = await db.email_outbox.delete_many(
        {"status": {"$in": ["sent", "skipped", "failed"]}, "created_at": {"$lt": cutoff}})
    return res.deleted_count
