"""Notification Center — the single toast bus for the entire ERP.

Design goals
------------
* One collection: `notifications` — every module writes here via `emit()`.
* Poll-based delivery (frontend hits GET /notifications every 30s).
  Architected so WebSockets can be added later WITHOUT touching call sites —
  emit() just needs to also push to a channel.
* Idempotent per-day dedup keys so the daily scanner can safely be re-run.

Notification schema
-------------------
{
  id, user_id,           # recipient
  kind,                  # task_assigned | task_due | task_overdue | task_escalation |
                         # vendor_bill_due | vendor_bill_overdue |
                         # invoice_due | invoice_overdue |
                         # milestone_due | milestone_overdue |
                         # leave_request | leave_decided |
                         # attendance_pending | attendance_correction |
                         # late_decided | checkout_reminder | payroll_due |
                         # account_approved | account_rejected
  title, body,           # short user-facing strings
  link,                  # relative frontend path e.g. "/tasks/tsk_xxx"
  priority,              # low | normal | high | urgent
  read,                  # bool
  meta,                  # dict — free-form context (amount, project_id, …)
  dedup_key,             # optional; unique per (org_id, user_id, dedup_key)
  created_at, expires_at (optional)
}

Approval asks
-------------
A notice that asks someone to decide (leave_request, attendance_pending,
attendance_correction) carries the id of the item it is about in `meta`.
Those notices are closed as soon as the item is decided, and the daily scan
closes any whose item is no longer waiting, so the bell only keeps asks that
still need an answer.
"""
import logging
from typing import List, Optional
from datetime import datetime, timezone, timedelta

from core.db import db
from core.email_outbox import queue_notifications
from core.helpers import iso_now, new_id

_log = logging.getLogger("notifications")


VALID_KINDS = {
    "task_assigned", "task_due", "task_overdue", "task_escalation",
    "vendor_bill_due", "vendor_bill_overdue",
    "invoice_due", "invoice_overdue",
    "milestone_due", "milestone_overdue",
    "leave_request", "leave_decided",
    "attendance_pending", "attendance_decided", "attendance_correction",
    "late_decided", "checkout_reminder", "payroll_due",
    "rfi_assigned", "rfi_answered", "rfi_overdue",
    "account_approved", "account_rejected",
    "meeting", "reminder",
    "collection_reminder", "collection_due", "collection_overdue",
    "client_decision",
    "calendar_sync",
    "doc_expiry",
    "info",
}

NOTIFICATION_CATEGORY_BY_KIND = {
    "task_assigned": "tasks", "task_due": "tasks", "task_overdue": "tasks",
    "task_escalation": "tasks",
    "vendor_bill_due": "finance", "vendor_bill_overdue": "finance",
    "invoice_due": "finance", "invoice_overdue": "finance",
    "milestone_due": "finance", "milestone_overdue": "finance",
    "payroll_due": "finance",
    "leave_request": "attendance", "leave_decided": "attendance",
    "attendance_pending": "attendance", "attendance_decided": "attendance",
    "attendance_correction": "attendance", "late_decided": "attendance",
    "checkout_reminder": "attendance",
    "rfi_assigned": "tasks", "rfi_answered": "tasks", "rfi_overdue": "tasks",
    "meeting": "calendar", "reminder": "calendar", "calendar_sync": "calendar",
    "collection_reminder": "finance", "collection_due": "finance", "collection_overdue": "finance",
    "doc_expiry": "attendance",
}

# Account state messages must always reach the affected user.
MANDATORY_KINDS = {"account_approved", "account_rejected", "info"}


async def emit(user_ids: List[str], kind: str, title: str, body: str = "",
               link: Optional[str] = None, priority: str = "normal",
               meta: Optional[dict] = None, dedup_key: Optional[str] = None,
               expires_at: Optional[str] = None) -> int:
    """Fan-out a notification to N users. Returns number of docs inserted."""
    if not user_ids:
        return 0
    if kind not in VALID_KINDS:
        kind = "info"
    now_iso = iso_now()
    # Resolve each recipient's org so notifications stay tenant-tagged.
    org_by_uid = {}
    async for u in db.users.find({
            "user_id": {"$in": [x for x in set(user_ids) if x]},
            "is_active": {"$ne": False},
            "approval_status": {"$nin": ["pending", "rejected"]},
        },
                                 {"_id": 0, "user_id": 1, "org_id": 1}):
        org_by_uid[u["user_id"]] = u.get("org_id") or "org_default"
    # Tenant isolation: inside a tenant request, recipients from any other
    # organisation (or unknown users) are silently dropped.
    from core.scoped_db import current_org_id
    scope_org = current_org_id()
    preferences = {}
    candidate_ids = list(org_by_uid)
    if kind not in MANDATORY_KINDS and candidate_ids:
        preference_keys = [
            {"user_id": uid, "org_id": org_by_uid[uid]}
            for uid in candidate_ids
        ]
        async for pref in db.notification_preferences.find(
                {"$or": preference_keys}, {"_id": 0}):
            preferences[(pref.get("user_id"), pref.get("org_id"))] = pref
    category = NOTIFICATION_CATEGORY_BY_KIND.get(kind)
    docs = []
    for uid in set(user_ids):
        if not uid:
            continue
        if uid not in org_by_uid:
            continue
        if scope_org and org_by_uid[uid] != scope_org:
            continue
        pref_key = (uid, org_by_uid[uid])
        if category and preferences.get(pref_key, {}).get(category) is False:
            continue
        doc = {
            "id": new_id("ntf_"),
            "user_id": uid,
            "org_id": org_by_uid[uid],
            "kind": kind,
            "title": title,
            "body": body,
            "link": link,
            "priority": priority,
            "meta": meta or {},
            "read": False,
            "dedup_key": dedup_key,
            "created_at": now_iso,
            "expires_at": expires_at,
        }
        if dedup_key:
            # Include tenant ownership so reassignment cannot let a stale row
            # in the previous company suppress a valid notification in the
            # user's new company.
            doc["dedup_id"] = f"{doc['org_id'] or 'org_default'}:{uid}:{dedup_key}"
        docs.append(doc)
    if not docs:
        return 0
    if not dedup_key:
        await db.notifications.insert_many(docs)
        await _queue_email(docs)
        return len(docs)
    inserted = 0
    created = []
    for doc in docs:
        result = await db.notifications.update_one(
            {"dedup_id": doc["dedup_id"]}, {"$setOnInsert": doc}, upsert=True)
        if getattr(result, "upserted_id", None) is not None:
            inserted += 1
            created.append(doc)
    await _queue_email(created)
    return inserted


async def _queue_email(docs: list) -> None:
    """Mirror new reminders into the email outbox. Email never blocks the bell."""
    if not docs:
        return
    try:
        await queue_notifications(docs)
    except Exception as exc:  # noqa: BLE001 - the in-app notice has already been written
        _log.warning("email outbox write failed: %s", type(exc).__name__)


async def emit_admins(kind: str, title: str, body: str = "",
                      link: Optional[str] = None, priority: str = "normal",
                      meta: Optional[dict] = None, dedup_key: Optional[str] = None,
                      org_id: Optional[str] = None) -> int:
    """Broadcast to active Admin / Director users. Pass `org_id` to keep the
    fan-out tenant-scoped (REQUIRED for anything triggered inside an org)."""
    q = {"role": {"$in": ["Admin", "Director"]}, "is_active": {"$ne": False}}
    if not org_id:
        from core.scoped_db import current_org_id
        org_id = current_org_id()
    if org_id:
        q["org_id"] = org_id
    ids = []
    async for u in db.users.find(q, {"_id": 0, "user_id": 1}):
        ids.append(u["user_id"])
    return await emit(ids, kind, title, body, link, priority, meta, dedup_key)


async def emit_finance(kind: str, title: str, body: str = "",
                       link: Optional[str] = None, priority: str = "normal",
                       meta: Optional[dict] = None, dedup_key: Optional[str] = None,
                       org_id: Optional[str] = None) -> int:
    """Broadcast to Admin / Director / Accountant (tenant-scoped via org_id)."""
    q = {"role": {"$in": ["Admin", "Director", "Accountant"]}, "is_active": {"$ne": False}}
    if not org_id:
        from core.scoped_db import current_org_id
        org_id = current_org_id()
    if org_id:
        q["org_id"] = org_id
    ids = []
    async for u in db.users.find(q, {"_id": 0, "user_id": 1}):
        ids.append(u["user_id"])
    return await emit(ids, kind, title, body, link, priority, meta, dedup_key)


async def emit_hr(kind: str, title: str, body: str = "",
                  link: Optional[str] = None, priority: str = "normal",
                  meta: Optional[dict] = None, dedup_key: Optional[str] = None,
                  org_id: Optional[str] = None) -> int:
    q = {"role": {"$in": ["Admin", "Director", "HR"]}, "is_active": {"$ne": False}}
    if not org_id:
        from core.scoped_db import current_org_id
        org_id = current_org_id()
    if org_id:
        q["org_id"] = org_id
    ids = []
    async for u in db.users.find(q, {"_id": 0, "user_id": 1}):
        ids.append(u["user_id"])
    return await emit(ids, kind, title, body, link, priority, meta, dedup_key)


# ---------------------------------------------------------------- closing asks
def _closed() -> dict:
    return {"$set": {"read": True, "read_at": iso_now(), "resolved": True}}


async def close_approval_notices(org_id: Optional[str], *, leave_id: Optional[str] = None,
                                 attendance_id: Optional[str] = None,
                                 correction_id: Optional[str] = None) -> int:
    """Close the unread asks about one decided item, for every approver in the
    workspace. Only ask kinds are touched, so e.g. `leave_decided` stays."""
    clauses = []
    if leave_id:
        clauses.append({"kind": "leave_request", "meta.leave_id": leave_id})
    if attendance_id:
        clauses.append({"kind": "attendance_pending", "meta.attendance_id": attendance_id})
    if correction_id:
        clauses.append({"kind": "attendance_correction", "meta.correction_id": correction_id})
    if not clauses or not org_id:
        return 0
    res = await db.notifications.update_many(
        {"org_id": org_id, "read": False, "$or": clauses}, _closed())
    return res.modified_count


async def close_user_notice(org_id: Optional[str], user_id: Optional[str],
                            dedup_key: Optional[str]) -> int:
    """Close one person's reminder, e.g. the check-out reminder once they punch out."""
    if not (org_id and user_id and dedup_key):
        return 0
    res = await db.notifications.update_many(
        {"org_id": org_id, "user_id": user_id, "dedup_key": dedup_key, "read": False},
        _closed())
    return res.modified_count


async def reconcile_approval_notices(org_id: Optional[str], *, pending_leave_ids,
                                     pending_attendance_ids, pending_correction_ids,
                                     today: str) -> int:
    """Close unread asks whose item is no longer waiting, and yesterday's
    check-out reminders. Idempotent; run by the daily scan."""
    if not org_id:
        return 0
    closed = 0
    for kind, field, live in (
        ("leave_request", "meta.leave_id", pending_leave_ids),
        ("attendance_pending", "meta.attendance_id", pending_attendance_ids),
        ("attendance_correction", "meta.correction_id", pending_correction_ids),
    ):
        res = await db.notifications.update_many(
            {"org_id": org_id, "read": False, "kind": kind,
             field: {"$exists": True, "$nin": sorted(set(live))}},
            _closed())
        closed += res.modified_count
    res = await db.notifications.update_many(
        {"org_id": org_id, "read": False,
         "dedup_key": {"$regex": "^checkout-reminder:"},
         "meta.date": {"$ne": today}},
        _closed())
    return closed + res.modified_count
