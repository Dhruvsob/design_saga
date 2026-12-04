"""Notifications API — poll, mark read, dismiss, daily scan.

All emit-side code lives in `core/notifications.py`. This module is
strictly the HTTP surface + the scheduled scanner.
"""
from fastapi import APIRouter, HTTPException, Request, Cookie, Header
from typing import Optional
from datetime import datetime, timezone, timedelta
from pydantic import BaseModel

from core import email_outbox, mailer
from core.limits import MAX_LIST_ROWS
from core.db import db
from core.scoped_db import sdb
from core.helpers import business_today, iso_now, now_utc
from core.deps import require_user
from core.access_control import task_assignee_user_ids
from core.notifications import emit, emit_admins, emit_finance
from core.task_escalation import escalate_overdue_tasks, escalation_level, days_late
from core.tenancy import user_org_id
from core.rbac import has_any_permission


router = APIRouter()


class NotificationPreferencesIn(BaseModel):
    tasks: bool = True
    finance: bool = True
    attendance: bool = True
    calendar: bool = True
    email: bool = True


def _preference_response(row: Optional[dict] = None) -> dict:
    row = row or {}
    return {
        "tasks": row.get("tasks", True),
        "finance": row.get("finance", True),
        "attendance": row.get("attendance", True),
        "calendar": row.get("calendar", True),
        "email": row.get("email", True),
    }


def _require_scan_permission(user: dict) -> None:
    if not has_any_permission(user, "*.*", "finance.read"):
        raise HTTPException(403, "Missing permission: finance.read")


def notification_owner_filter(user: dict, **extra) -> dict:
    """Bind personal notifications to both identity and current tenant.

    User IDs are globally random, but a platform administrator can reassign a
    user to another tenant. Filtering only by user_id would expose stale
    notifications from the previous company after that reassignment.
    """
    return {
        "user_id": user["user_id"],
        "org_id": user_org_id(user),
        **extra,
    }


# ==================================================
# List / count / mark read / dismiss
# ==================================================

def _dmy(value: str) -> str:
    """2026-11-07 -> 07/11/2026 (the ERP's date format)."""
    v = str(value or "")[:10]
    return f"{v[8:10]}/{v[5:7]}/{v[0:4]}" if len(v) == 10 else v

@router.get("/notifications/preferences")
async def get_notification_preferences(
        request: Request,
        session_token: Optional[str] = Cookie(default=None),
        authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    row = await db.notification_preferences.find_one(
        {"user_id": user["user_id"], "org_id": user_org_id(user)}, {"_id": 0})
    return _preference_response(row)


@router.put("/notifications/preferences")
async def update_notification_preferences(
        payload: NotificationPreferencesIn, request: Request,
        session_token: Optional[str] = Cookie(default=None),
        authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    org_id = user_org_id(user)
    values = payload.model_dump()
    await db.notification_preferences.update_one(
        {"user_id": user["user_id"], "org_id": org_id},
        {"$set": {**values, "updated_at": iso_now()},
         "$setOnInsert": {"user_id": user["user_id"], "org_id": org_id}},
        upsert=True,
    )
    return values


@router.get("/notifications/email-status")
async def get_email_status(request: Request,
                           session_token: Optional[str] = Cookie(default=None),
                           authorization: Optional[str] = Header(default=None)):
    """Whether email is set up and switched on. Booleans only; no host or password."""
    await require_user(request, session_token, authorization)
    return email_outbox.status()


@router.post("/notifications/test-email")
async def send_test_email(request: Request,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    """One test email to the signed-in person's own address. Works once SMTP is
    set, even before reminders are switched on. Rate limited in core.http_security."""
    user = await require_user(request, session_token, authorization)
    address = str(user.get("email") or "").strip()
    if not mailer.valid_address(address):
        raise HTTPException(status_code=400, detail="Add a valid email address to your profile first")
    if not mailer.configured():
        raise HTTPException(status_code=503, detail="Email is not set up on this server yet")
    try:
        await email_outbox.send_test(address, user.get("name") or "")
    except mailer.MailError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    return {"ok": True, "sent_to": mailer.masked_address(address)}


@router.get("/notifications")
async def list_notifications(request: Request,
                             unread_only: bool = False,
                             kind: Optional[str] = None,
                             limit: int = 100,
                             session_token: Optional[str] = Cookie(default=None),
                             authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    q = notification_owner_filter(user)
    if unread_only:
        q["read"] = False
    if kind:
        q["kind"] = kind
    rows = await db.notifications.find(q, {"_id": 0}) \
                                 .sort("created_at", -1) \
                                 .limit(min(max(limit, 1), 500)).to_list(MAX_LIST_ROWS)
    unread = await db.notifications.count_documents(
        notification_owner_filter(user, read=False))
    return {"unread_count": unread, "notifications": rows}


@router.get("/notifications/unread-count")
async def unread_count(request: Request,
                       session_token: Optional[str] = Cookie(default=None),
                       authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    n = await db.notifications.count_documents(
        notification_owner_filter(user, read=False))
    return {"unread_count": n}


@router.get("/notifications/alert-check")
async def alert_check(request: Request,
                      session_token: Optional[str] = Cookie(default=None),
                      authorization: Optional[str] = Header(default=None)):
    """What desktop alerts need (owner, 2026-12-04): how many unread and, only
    while the app is unlocked, the newest few. Works behind the App PIN lock so
    a person still hears that something arrived, but then says nothing about
    what it is. Reading it does not count as activity, so it never keeps the
    app unlocked."""
    from core.deps import ensure_user_access, get_current_user
    from core.session_lock import session_pin_locked
    user = await get_current_user(request, session_token, authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    await ensure_user_access(user)
    session = getattr(request.state, "auth_session", None) or {}
    locked = bool(session.get("pin_setup_required")) or session_pin_locked(session)
    unread = notification_owner_filter(user, read=False)
    count = await db.notifications.count_documents(unread)
    newest = await db.notifications.find(
        unread, {"_id": 0, "id": 1, "title": 1, "body": 1, "link": 1, "created_at": 1},
    ).sort("created_at", -1).to_list(5)
    out = {
        "unread_count": count,
        "newest_unread_at": newest[0].get("created_at") if newest else None,
        "locked": locked,
        "items": [],
    }
    if not locked:
        out["items"] = [{
            "id": n.get("id"),
            "title": str(n.get("title") or "")[:120],
            "body": str(n.get("body") or "")[:240],
            "link": n.get("link"),
            "created_at": n.get("created_at"),
        } for n in newest]
    return out


@router.post("/notifications/{ntf_id}/read")
async def mark_read(ntf_id: str, request: Request,
                    session_token: Optional[str] = Cookie(default=None),
                    authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    res = await db.notifications.update_one(
        notification_owner_filter(user, id=ntf_id),
        {"$set": {"read": True, "read_at": iso_now()}},
    )
    if res.matched_count == 0:
        raise HTTPException(status_code=404, detail="Notification not found")
    return {"ok": True}


@router.post("/notifications/mark-all-read")
async def mark_all_read(request: Request,
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    res = await db.notifications.update_many(
        notification_owner_filter(user, read=False),
        {"$set": {"read": True, "read_at": iso_now()}},
    )
    return {"ok": True, "marked": res.modified_count}


@router.delete("/notifications/{ntf_id}")
async def dismiss_notification(ntf_id: str, request: Request,
                               session_token: Optional[str] = Cookie(default=None),
                               authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await db.notifications.delete_one(notification_owner_filter(user, id=ntf_id))
    return {"ok": True}


# ==================================================
# Daily scanner — emits due / overdue notifications.
# Idempotent per day via dedup_key.
# ==================================================
async def run_scan(caller_org):
    """Scan due/overdue bills, invoices, milestones and tasks for ONE org and
    emit idempotent notifications. Callers must have already set the tenant
    scope (request dependency or scheduler's set_scope_from_user)."""
    today = business_today().isoformat()
    counts = {
        "vendor_bill_due": 0, "vendor_bill_overdue": 0,
        "invoice_due": 0, "invoice_overdue": 0,
        "milestone_due": 0, "milestone_overdue": 0,
        "collection_reminder": 0, "collection_due": 0,
        "collection_overdue": 0,
        "task_overdue": 0, "task_escalation": 0, "rfi_overdue": 0,
    }

    # ---- Vendor bills ---------------------------------------------------
    async for b in sdb.vendor_bills.find(
        {"status": {"$in": ["received", "partially_paid", "overdue"]},
         "due_date": {"$ne": None}}, {"_id": 0},
    ):
        due = b.get("due_date") or ""
        vendor_name = b.get("vendor_name", "vendor")
        outstanding = b.get("outstanding") or b.get("total") or 0
        if due < today:
            k = f"vbill_overdue:{b['id']}:{today}"
            counts["vendor_bill_overdue"] += await emit_finance(
                "vendor_bill_overdue",
                f"Vendor bill overdue · {vendor_name}",
                f"₹{outstanding:,.0f} · {b.get('bill_number','')} · due {_dmy(due)}",
                link=f"/vendors/{b['vendor_id']}",
                priority="high",
                meta={"bill_id": b["id"], "amount": outstanding},
                dedup_key=k,
                org_id=caller_org,
            )
        elif due == today:
            k = f"vbill_due:{b['id']}:{today}"
            counts["vendor_bill_due"] += await emit_finance(
                "vendor_bill_due",
                f"Vendor bill due today · {vendor_name}",
                f"₹{outstanding:,.0f} · {b.get('bill_number','')}",
                link=f"/vendors/{b['vendor_id']}",
                meta={"bill_id": b["id"], "amount": outstanding},
                dedup_key=k,
                org_id=caller_org,
            )

    # ---- Invoices -------------------------------------------------------
    async for inv in sdb.invoices.find(
        {"status": {"$in": ["sent", "overdue", "partially_paid"]},
         "doc_type": {"$ne": "quotation"}},
        {"_id": 0},
    ):
        due = inv.get("due_date") or ""
        if not due:
            continue
        client_name = inv.get("client_name", "client")
        amt = max(0.0, float(inv.get("total") or 0)
                  - float(inv.get("paid_amount") or 0))
        if amt <= 0:
            continue
        if due < today:
            k = f"inv_overdue:{inv['id']}:{today}"
            counts["invoice_overdue"] += await emit_finance(
                "invoice_overdue",
                f"Invoice overdue · {client_name}",
                f"₹{amt:,.0f} · {inv.get('number','')} · due {_dmy(due)}",
                link="/invoices",
                priority="high",
                meta={"invoice_id": inv["id"], "amount": amt},
                dedup_key=k,
                org_id=caller_org,
            )
        elif due == today:
            k = f"inv_due:{inv['id']}:{today}"
            counts["invoice_due"] += await emit_finance(
                "invoice_due",
                f"Invoice due today · {client_name}",
                f"₹{amt:,.0f} · {inv.get('number','')}",
                link="/invoices",
                meta={"invoice_id": inv["id"], "amount": amt},
                dedup_key=k,
                org_id=caller_org,
            )

    # ---- Payment milestones ---------------------------------------------
    async for m in sdb.payment_milestones.find(
        {"status": {"$nin": ["paid", "cancelled"]}}, {"_id": 0},
    ):
        due = m.get("due_date") or ""
        if not due:
            continue
        amt = max(0.0, float(m.get("amount") or 0)
                  - float(m.get("paid_amount") or 0))
        if amt <= 0:
            continue
        proj = m.get("project_id")
        if due < today:
            k = f"ms_overdue:{m.get('id')}:{today}"
            counts["milestone_overdue"] += await emit_finance(
                "milestone_overdue",
                f"Milestone overdue · {m.get('title','Payment')}",
                f"₹{amt:,.0f} · due {_dmy(due)}",
                link=f"/projects/{proj}" if proj else "/accounting",
                priority="high",
                meta={"milestone_id": m.get("id"), "amount": amt},
                dedup_key=k,
                org_id=caller_org,
            )
        elif due == today:
            k = f"ms_due:{m.get('id')}:{today}"
            counts["milestone_due"] += await emit_finance(
                "milestone_due",
                f"Milestone due today · {m.get('title','Payment')}",
                f"₹{amt:,.0f}",
                link=f"/projects/{proj}" if proj else "/accounting",
                meta={"milestone_id": m.get("id"), "amount": amt},
                dedup_key=k,
                org_id=caller_org,
            )

    # ---- Planned commissions and other receivables ---------------------
    collection_sources = (
        (sdb.vendor_commissions,
         {"status": {"$in": ["pending", "invoiced"]}}, "vendor_commission"),
        (sdb.collection_receivables,
         {"status": {"$in": ["pending", "partially_received"]}}, "other_receivable"),
    )
    for collection, query, source_type in collection_sources:
        async for row in collection.find(query, {"_id": 0}):
            amount = max(0.0, float(row.get("amount") or 0)
                         - float(row.get("received_amount") or 0))
            if amount <= 0:
                continue
            due = row.get("due_date") or ""
            reminder = row.get("reminder_date") or ""
            party = (row.get("vendor_name") or row.get("name")
                     or row.get("reference") or "Expected collection")
            # Reminders fire at their own date/time from core.collection_reminders.
            if due and due < today:
                key = f"collection_overdue:{source_type}:{row['id']}:{today}"
                counts["collection_overdue"] += await emit_finance(
                    "collection_overdue",
                    f"Collection overdue · {party}",
                    f"₹{amount:,.0f} · due {_dmy(due)}",
                    link="/accounting", priority="high",
                    meta={"source_type": source_type, "source_id": row["id"],
                          "amount": amount},
                    dedup_key=key, org_id=caller_org,
                )
            elif due == today:
                key = f"collection_due:{source_type}:{row['id']}:{today}"
                counts["collection_due"] += await emit_finance(
                    "collection_due",
                    f"Collection due today · {party}",
                    f"₹{amount:,.0f}", link="/accounting",
                    meta={"source_type": source_type, "source_id": row["id"],
                          "amount": amount},
                    dedup_key=key, org_id=caller_org,
                )

    # Keep calendar events, alerts and reminder documents in step with
    # collections changed by other paths (reversals, older records).
    try:
        from core.collection_reminders import refresh_all_open
        await refresh_all_open()
    except Exception:  # noqa: BLE001 - a reminder refresh must not stop the scan
        pass

    # ---- Overdue tasks (per assignee) -----------------------------------
    # Assignees may be employee ids (the Tasks board), user ids or a legacy
    # name; each resolves to the people to notify.
    escalate = []
    async for t in sdb.tasks.find(
        {"status": {"$ne": "done"},
         "due_date": {"$lt": today, "$ne": None}}, {"_id": 0},
    ):
        assignee_uids = await task_assignee_user_ids(
            caller_org, t.get("assignee_id"), t.get("assignees"), t.get("assignee_name"))
        if escalation_level(days_late(t.get("due_date"), today)):
            escalate.append((t, assignee_uids))
        if not assignee_uids:
            continue
        k = f"task_overdue:{t['id']}:{today}"
        counts["task_overdue"] += await emit(
            assignee_uids, "task_overdue",
            f"Task overdue · {t.get('title','Task')[:60]}",
            f"Was due {_dmy(t.get('due_date'))}",
            link=f"/tasks/{t['id']}",
            priority="high",
            meta={"task_id": t["id"]},
            dedup_key=k,
        )

    # ---- Tasks late for days: to the project manager, then the admins ------
    counts["task_escalation"] = await escalate_overdue_tasks(caller_org, today, escalate)

    # ---- RFIs still waiting for an answer past their due date --------------
    # One reminder per RFI per day to the person asked, like overdue tasks.
    async for r in sdb.rfis.find(
        {"status": "open", "due_date": {"$lt": today}, "assignee_user_id": {"$ne": None}},
        {"_id": 0, "id": 1, "number": 1, "subject": 1, "project_id": 1,
         "assignee_user_id": 1, "due_date": 1},
    ):
        counts["rfi_overdue"] += await emit(
            [r["assignee_user_id"]], "rfi_overdue",
            f"RFI overdue · {r.get('number', 'RFI')}",
            f"{(r.get('subject') or '')[:80]} · was due {_dmy(r.get('due_date'))}",
            link=f"/projects/{r['project_id']}?tab=RFIs",
            priority="high",
            meta={"rfi_id": r["id"]},
            dedup_key=f"rfi_overdue:{r['id']}:{today}",
        )

    counts["asks_closed"] = await close_stale_asks(caller_org)

    return {"ok": True, "date": today, "emitted": counts}


async def close_stale_asks(org_id) -> int:
    """Close unread approval asks (leave, check-in, correction) whose item is no
    longer waiting, plus yesterday's check-out reminders. Runs in the daily scan
    and when an approver refreshes the bell."""
    from core.notifications import reconcile_approval_notices
    pending_leaves = [r["id"] async for r in sdb.leaves.find(
        {"status": "pending"}, {"_id": 0, "id": 1})]
    pending_attendance = [r["id"] async for r in sdb.attendance.find(
        {"approval_status": "pending"}, {"_id": 0, "id": 1})]
    pending_corrections = [r["id"] async for r in sdb.attendance_corrections.find(
        {"status": "pending"}, {"_id": 0, "id": 1})]
    return await reconcile_approval_notices(
        org_id,
        pending_leave_ids=pending_leaves,
        pending_attendance_ids=pending_attendance,
        pending_correction_ids=pending_corrections,
        today=business_today().isoformat(),
    )


@router.post("/notifications/scan")
async def scan_and_emit(request: Request,
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    """Manually trigger the tenant scan; routine scans run in the scheduler."""
    user = await require_user(request, session_token, authorization)
    _require_scan_permission(user)
    return await run_scan(user_org_id(user))


@router.post("/notifications/reconcile-asks")
async def reconcile_asks(request: Request,
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    """Clear approval asks that are no longer waiting. The bell's refresh calls
    this for approvers, so a backlog clears without waiting for the daily scan."""
    user = await require_user(request, session_token, authorization)
    if not has_any_permission(user, "employees.update", "attendance.update", "attendance.approve"):
        raise HTTPException(status_code=403, detail="Missing permission")
    return {"ok": True, "closed": await close_stale_asks(user_org_id(user))}


async def scheduled_scan_all_orgs():
    """Daily automated scan across every active organisation (no manual
    bell-click needed). Invoked from the server's background scheduler."""
    from core.scoped_db import set_scope_from_user, clear_scope
    results = {}
    org_ids = [o["org_id"] async for o in db.organizations.find(
        {"status": {"$ne": "suspended"}}, {"_id": 0, "org_id": 1})]
    for oid in org_ids:
        try:
            set_scope_from_user({"org_id": oid, "email": "", "is_super_admin": False})
            results[oid] = (await run_scan(oid)).get("emitted")
        except Exception as exc:            # never let one org break the loop
            # Provider/database messages may contain credentials or tenant data.
            results[oid] = {"error": type(exc).__name__[:80]}
        finally:
            clear_scope()
    return results
