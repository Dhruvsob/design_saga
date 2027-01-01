"""Purchase Orders + GRN + 3-way match module.

Endpoints
---------
- CRUD /api/purchase-orders
- POST /api/purchase-orders/{id}/send        (draft → sent)
- POST /api/purchase-orders/{id}/cancel
- POST /api/grns                             (create Goods Receipt)
- GET  /api/grns?po_id=
- GET  /api/purchase-orders/{id}/match       (3-way match report)
"""
from fastapi import APIRouter, HTTPException, Request, Cookie, Header
from fastapi.responses import StreamingResponse
from pymongo.errors import DuplicateKeyError
from typing import Optional, List
from datetime import date as _date
import hashlib
import io

from core.limits import MAX_LIST_ROWS
from core.db import db
from core.scoped_db import sdb
from core.helpers import business_today, iso_now, new_id
from core.downloads import content_disposition
from core.financial_pdfs import generate_purchase_order_pdf
from core.deps import require_user
from core.rbac import has_permission, has_any_permission
from core.tenancy import user_org_id
from core.features import require_module
from core.audit import audit
from core.locks import doc_lock
from core.access_control import (
    get_visible_project,
    get_visible_purchase_order,
    merge_query,
    purchase_order_visibility_query,
    visible_purchase_order_ids,
)
from models.purchase import POCreateIn, POUpdateIn, GRNCreateIn


router = APIRouter()


# ------------------------------------------------------------
# Helpers
# ------------------------------------------------------------
async def _next_po_number() -> str:
    """Per-org PO sequence like PO-2026-0001."""
    year = business_today().year
    prefix = f"PO-{year}-"
    latest = await sdb.purchase_orders.find(
        {"po_number": {"$regex": f"^{prefix}"}}, {"_id": 0, "po_number": 1},
    ).sort("po_number", -1).limit(1).to_list(1)
    n = 1
    if latest:
        try:
            n = int(latest[0]["po_number"].rsplit("-", 1)[-1]) + 1
        except Exception:
            pass
    return f"{prefix}{n:04d}"


async def _next_grn_number() -> str:
    year = business_today().year
    prefix = f"GRN-{year}-"
    latest = await sdb.goods_receipts.find(
        {"grn_number": {"$regex": f"^{prefix}"}}, {"_id": 0, "grn_number": 1},
    ).sort("grn_number", -1).limit(1).to_list(1)
    n = 1
    if latest:
        try:
            n = int(latest[0]["grn_number"].rsplit("-", 1)[-1]) + 1
        except Exception:
            pass
    return f"{prefix}{n:04d}"


def _po_totals(lines: List[dict]) -> dict:
    """Decimal half-up per line (amount and tax) so the PO always foots."""
    from core.money import percent_of, round_paise, to_decimal
    subtotal = round_paise(0)
    tax_total = round_paise(0)
    for l in lines:
        line_total = round_paise(to_decimal(l.get("quantity", 0)) * to_decimal(l.get("unit_price", 0)))
        subtotal += line_total
        tax_total += percent_of(line_total, l.get("tax_rate", 0) or 0)
    return {
        "subtotal": float(subtotal),
        "tax_total": float(tax_total),
        "grand_total": float(subtotal + tax_total),
    }


async def _validate_selection_lines(
    user: dict,
    project_id: Optional[str],
    lines: List[dict],
    allow_override: bool = False,
    override_reason: Optional[str] = None,
) -> List[dict]:
    """Enforce that PO lines tied to a room selection require client approval.

    Managers (projects.update or purchase_orders.approve) may record an explicit
    exception with a reason; the exception is returned so the caller audits it.
    """
    overrides: List[dict] = []
    reason = (override_reason or "").strip()
    can_override = allow_override and has_any_permission(user, "purchase_orders.approve", "projects.update")
    seen_ids: set[str] = set()
    for line in lines:
        sel_id = (line.get("selection_id") or "").strip() if isinstance(line, dict) else ""
        if not sel_id or sel_id in seen_ids:
            continue
        seen_ids.add(sel_id)
        sel = await sdb.project_selections.find_one(
            {"id": sel_id},
            {"_id": 0, "id": 1, "project_id": 1, "status": 1, "item": 1, "room": 1},
        )
        if not sel:
            raise HTTPException(404, f"Selection not found: {sel_id}")
        await get_visible_project(user, sel["project_id"])
        if project_id and sel.get("project_id") != project_id:
            raise HTTPException(400, "Selected finish belongs to a different project")
        if sel.get("status") != "approved":
            label = sel.get("item") or sel.get("room") or sel_id
            if not (can_override and len(reason) >= 5):
                raise HTTPException(
                    409,
                    f"Selection '{label}' is not approved ({sel.get('status')}). "
                    "Get client approval first, or have a manager override with a reason (min 5 characters).",
                )
            overrides.append({
                "selection_id": sel_id,
                "status": sel.get("status"),
                "reason": reason,
                "overridden_by": user["user_id"],
                "overridden_at": iso_now(),
            })
    return overrides


# ------------------------------------------------------------
# CRUD
# ------------------------------------------------------------
@router.get("/purchase-orders")
async def list_pos(request: Request, vendor_id: Optional[str] = None,
                   status: Optional[str] = None,
                   session_token: Optional[str] = Cookie(default=None),
                   authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.read"):
        raise HTTPException(403, "Missing permission: purchase_orders.read")
    q = {}
    if vendor_id: q["vendor_id"] = vendor_id
    if status: q["status"] = status
    q = merge_query(q, await purchase_order_visibility_query(user))
    rows = await sdb.purchase_orders.find(q, {"_id": 0}).sort("created_at", -1).to_list(MAX_LIST_ROWS)
    return rows


@router.get("/purchase-orders/{po_id}")
async def get_po(po_id: str, request: Request,
                 session_token: Optional[str] = Cookie(default=None),
                 authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    return await get_visible_purchase_order(user, po_id)


@router.get("/purchase-orders/{po_id}/pdf")
async def purchase_order_pdf(po_id: str, request: Request,
                             session_token: Optional[str] = Cookie(default=None),
                             authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.read"):
        raise HTTPException(403, "Missing permission: purchase_orders.read")
    po = await get_visible_purchase_order(user, po_id)
    vendor = await sdb.vendors_acc.find_one({"id": po.get("vendor_id")}, {"_id": 0}) \
        if po.get("vendor_id") else None
    project = await sdb.projects.find_one({"id": po.get("project_id")}, {"_id": 0}) \
        if po.get("project_id") else None
    org = await db.organizations.find_one(
        {"org_id": user_org_id(user) or "org_default"}, {"_id": 0}) or {}
    data = generate_purchase_order_pdf(po, org, vendor=vendor, project=project)
    filename = f"{po.get('po_number') or po_id}.pdf"
    return StreamingResponse(io.BytesIO(data), media_type="application/pdf", headers={
        "Content-Disposition": content_disposition("inline", filename, "purchase-order.pdf")})


@router.post("/purchase-orders")
async def create_po(payload: POCreateIn, request: Request,
                    session_token: Optional[str] = Cookie(default=None),
                    authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.create"):
        raise HTTPException(403, "Missing permission: purchase_orders.create")
    if payload.project_id:
        await get_visible_project(user, payload.project_id)
    vendor = await sdb.vendors_acc.find_one({"id": payload.vendor_id}, {"_id": 0})
    if not vendor:
        raise HTTPException(404, "Vendor not found")
    lines = []
    for l in payload.lines:
        d = l.dict()
        d["id"] = new_id("pol_")
        d["received_qty_total"] = 0.0  # updated by GRN posts
        d["billed_qty_total"] = 0.0    # updated by bill matching
        lines.append(d)
    overrides = await _validate_selection_lines(
        user, payload.project_id, lines,
        allow_override=payload.override_unapproved_selection,
        override_reason=payload.override_reason,
    )
    totals = _po_totals(lines)
    po_id = new_id("po_")
    doc = {
        "id": po_id,
        "org_id": user_org_id(user),
        "po_number": await _next_po_number(),
        "vendor_id": payload.vendor_id,
        "vendor_name": vendor.get("name"),
        "project_id": payload.project_id,
        "order_date": payload.order_date or business_today().isoformat(),
        "expected_delivery": payload.expected_delivery,
        "delivery_address": payload.delivery_address,
        "payment_terms": payload.payment_terms,
        "lines": lines,
        **totals,
        "notes": payload.notes,
        "reference": payload.reference,
        "status": "draft",
        **({"selection_overrides": overrides} if overrides else {}),
        "created_at": iso_now(),
        "created_by": user["user_id"],
    }
    await sdb.purchase_orders.insert_one(dict(doc))
    await audit(user, "po.create", target=po_id, target_type="po",
                meta={"po_number": doc["po_number"], "vendor_id": payload.vendor_id,
                      "grand_total": totals["grand_total"]})
    if overrides:
        await audit(user, "po.selection_override", target=po_id, target_type="po",
                    meta={"overrides": overrides})
    return doc


@router.patch("/purchase-orders/{po_id}")
async def update_po(po_id: str, payload: POUpdateIn, request: Request,
                    session_token: Optional[str] = Cookie(default=None),
                    authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.update"):
        raise HTTPException(403, "Missing permission: purchase_orders.update")
    po = await sdb.purchase_orders.find_one({"id": po_id}, {"_id": 0})
    if not po:
        raise HTTPException(404, "PO not found")
    if po["status"] in ("closed", "cancelled"):
        raise HTTPException(400, f"Cannot edit PO in status: {po['status']}")
    up = {k: v for k, v in payload.dict(exclude_unset=True).items() if v is not None}
    if "project_id" in up:
        if po["status"] != "draft":
            raise HTTPException(400, "Project can only be changed while the PO is a draft")
        await get_visible_project(user, up["project_id"])
    # Status is derived from the workflow (send / GRN / cancel). PATCH may only
    # close a PO that has started receiving; it can never fabricate
    # sent/partial/received states or bypass the GRN-aware cancel route.
    if "status" in up:
        target = up["status"]
        if target == po["status"]:
            up.pop("status")
        elif target == "closed" and po["status"] in ("partial", "received", "sent"):
            up["closed_at"] = iso_now()
            up["closed_by"] = user["user_id"]
        elif target == "cancelled":
            raise HTTPException(400, "Use the Cancel action to cancel a purchase order")
        else:
            raise HTTPException(400, f"Cannot change PO status from {po['status']} to {target}")
    if "lines" in up and po["status"] != "draft":
        raise HTTPException(400, "Line items can only be edited while the PO is a draft")
    if "lines" in up:
        # Preserve line IDs where possible
        new_lines = []
        for i, l in enumerate(up["lines"]):
            d = l if isinstance(l, dict) else l.dict()
            d["id"] = (po["lines"][i].get("id") if i < len(po["lines"]) else new_id("pol_"))
            d.setdefault("received_qty_total", 0.0)
            d.setdefault("billed_qty_total", 0.0)
            new_lines.append(d)
        overrides = await _validate_selection_lines(
            user, up.get("project_id", po.get("project_id")), new_lines,
            allow_override=bool(payload.override_unapproved_selection),
            override_reason=payload.override_reason,
        )
        if overrides:
            up["selection_overrides"] = [*(po.get("selection_overrides") or []), *overrides]
        up["lines"] = new_lines
        up.update(_po_totals(new_lines))
    up.pop("override_unapproved_selection", None)
    up.pop("override_reason", None)
    up["updated_at"] = iso_now()
    res = await sdb.purchase_orders.update_one({"id": po_id, "status": po["status"]}, {"$set": up})
    if res.matched_count != 1:
        raise HTTPException(409, "PO changed while you were editing. Refresh and retry.")
    await audit(user, "po.update", target=po_id, target_type="po",
                meta={"fields": sorted(k for k in up if k != "updated_at")})
    if "selection_overrides" in up and up.get("selection_overrides") != po.get("selection_overrides"):
        await audit(user, "po.selection_override", target=po_id, target_type="po",
                    meta={"overrides": up["selection_overrides"][-1:]})
    return await sdb.purchase_orders.find_one({"id": po_id}, {"_id": 0})


@router.post("/purchase-orders/{po_id}/send")
async def send_po(po_id: str, request: Request,
                  session_token: Optional[str] = Cookie(default=None),
                  authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_any_permission(user, "purchase_orders.update", "purchase_orders.approve"):
        raise HTTPException(403, "Missing permission: purchase_orders.update")
    po = await sdb.purchase_orders.find_one({"id": po_id}, {"_id": 0})
    if not po:
        raise HTTPException(404, "PO not found")
    if po["status"] != "draft":
        raise HTTPException(400, f"PO already {po['status']}")
    res = await sdb.purchase_orders.update_one(
        {"id": po_id, "status": "draft"},
        {"$set": {"status": "sent", "sent_at": iso_now(), "sent_by": user["user_id"]}},
    )
    if res.modified_count != 1:
        raise HTTPException(409, "PO was already sent")
    await audit(user, "po.send", target=po_id, target_type="po",
                meta={"po_number": po["po_number"]})
    return await sdb.purchase_orders.find_one({"id": po_id}, {"_id": 0})


@router.post("/purchase-orders/{po_id}/cancel")
async def cancel_po(po_id: str, request: Request,
                    session_token: Optional[str] = Cookie(default=None),
                    authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.update"):
        raise HTTPException(403, "Missing permission: purchase_orders.update")
    async with doc_lock(sdb.purchase_orders, po_id):
        return await _cancel_po_locked(user, po_id)


async def _cancel_po_locked(user: dict, po_id: str):
    po = await sdb.purchase_orders.find_one({"id": po_id}, {"_id": 0})
    if not po:
        raise HTTPException(404, "PO not found")
    if po["status"] in ("cancelled", "closed"):
        raise HTTPException(400, f"PO is already {po['status']}")
    if await sdb.vendor_bills.count_documents({"po_id": po_id, "status": {"$nin": ["cancelled", "void"]}}):
        raise HTTPException(400, "PO has vendor bills — cancel the bills first.")
    # Reject if any GRN exists
    grn_count = await sdb.goods_receipts.count_documents(
        {"po_id": po_id, "status": {"$nin": ["reversed", "cancelled"]}})
    if grn_count > 0:
        raise HTTPException(400, "PO has GRNs — cannot cancel. Reverse GRNs first.")
    await sdb.purchase_orders.update_one(
        {"id": po_id},
        {"$set": {"status": "cancelled", "cancelled_at": iso_now(),
                  "cancelled_by": user["user_id"]}},
    )
    await audit(user, "po.cancel", target=po_id, target_type="po",
                meta={"po_number": po["po_number"]})
    return {"ok": True}


# ------------------------------------------------------------
# GRN
# ------------------------------------------------------------
async def _ensure_account(user: dict, name: str, type_: str,
                          category: Optional[str] = None) -> str:
    acc = await sdb.accounts.find_one({"name": name}, {"_id": 0})
    if acc:
        return acc["id"]
    doc = {
        "id": new_id("acc_"),
        "name": name, "type": type_,
        "category": category or type_.title(),
        "is_bank": False,
        "created_at": iso_now(),
        "created_by": user["user_id"],
    }
    await sdb.accounts.insert_one(dict(doc))
    return doc["id"]


@router.get("/grns")
async def list_grns(request: Request, po_id: Optional[str] = None,
                    session_token: Optional[str] = Cookie(default=None),
                    authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.read"):
        raise HTTPException(403, "Missing permission: purchase_orders.read")
    q = {}
    if po_id: q["po_id"] = po_id
    visible_ids = await visible_purchase_order_ids(user)
    if visible_ids is not None:
        q = merge_query(q, {"po_id": {"$in": visible_ids}})
    rows = await sdb.goods_receipts.find(q, {"_id": 0}).sort("created_at", -1).to_list(MAX_LIST_ROWS)
    return rows


@router.post("/grns")
async def create_grn(payload: GRNCreateIn, request: Request,
                     session_token: Optional[str] = Cookie(default=None),
                     authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.create"):
        raise HTTPException(403, "Missing permission: purchase_orders.create")
    header_key = (request.headers.get("idempotency-key") or "").strip()[:100]
    challan_key = (payload.delivery_challan_no or "").strip().lower()[:100]
    client_key = f"header:{header_key}" if header_key else (
        f"challan:{challan_key}" if challan_key else None
    )
    request_key = (
        f"{user_org_id(user) or 'org_default'}:{payload.po_id}:{client_key}"
        if client_key else None
    )
    async with doc_lock(sdb.purchase_orders, payload.po_id):
        if request_key:
            prior = await sdb.goods_receipts.find_one(
                {"request_key": request_key}, {"_id": 0}
            )
            if prior:
                await _reconcile_po_receipts(payload.po_id)
                return prior
        return await _create_grn_locked(user, payload, client_key, request_key)


@router.delete("/grns/{grn_id}")
async def reverse_grn(grn_id: str, request: Request,
                      session_token: Optional[str] = Cookie(default=None),
                      authorization: Optional[str] = Header(default=None)):
    """Reverse a mistaken goods receipt and its clearing journal as one unit."""
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.update") or not has_permission(user, "finance.update"):
        raise HTTPException(403, "Purchase-order update and finance update permissions are required")
    grn = await sdb.goods_receipts.find_one({"id": grn_id}, {"_id": 0, "po_id": 1})
    if not grn:
        raise HTTPException(404, "GRN not found")
    async with doc_lock(sdb.purchase_orders, grn["po_id"]):
        return await _reverse_grn_locked(user, grn_id)


async def _reverse_grn_locked(user: dict, grn_id: str) -> dict:
    grn = await sdb.goods_receipts.find_one({"id": grn_id}, {"_id": 0})
    if not grn:
        raise HTTPException(404, "GRN not found")
    if grn.get("status") in ("reversed", "cancelled"):
        return {"ok": True, "already_reversed": True,
                "reversal_je_id": grn.get("reversal_je_id")}
    if await sdb.vendor_bills.count_documents(
            {"po_id": grn["po_id"], "status": {"$nin": ["cancelled", "void"]}}):
        raise HTTPException(409, "Cancel linked vendor bills before reversing this GRN")

    reversal_id = None
    journal_id = grn.get("journal_id")
    if journal_id:
        journal = await sdb.journal_entries.find_one({"id": journal_id}, {"_id": 0})
        if not journal:
            raise HTTPException(409, "Linked GRN journal is missing; administrator review required")
        if journal.get("reversed") and journal.get("reversal_je_id"):
            reversal_id = journal["reversal_je_id"]
        else:
            from routes.accounting import _reverse_journal_entry
            reversal = await _reverse_journal_entry(
                user, journal, action="grn_cancel",
                reversal_date=grn.get("received_date"), hide_from_books=True,
            )
            reversal_id = reversal["id"]

    changed_at = iso_now()
    result = await sdb.goods_receipts.update_one(
        {"id": grn_id, "status": {"$nin": ["reversed", "cancelled"]}},
        {"$set": {"status": "reversed", "reversal_je_id": reversal_id,
                  "reversed_at": changed_at, "reversed_by": user["user_id"]}},
    )
    if result.modified_count != 1:
        raise HTTPException(409, "GRN changed; refresh and retry")
    await _reconcile_po_receipts(grn["po_id"])
    await audit(user, "grn.reverse", target=grn_id, target_type="grn",
                meta={"po_id": grn["po_id"], "journal_id": journal_id,
                      "reversal_je_id": reversal_id})
    return {"ok": True, "reversed": True, "reversal_je_id": reversal_id}


async def _create_grn_locked(user: dict, payload: GRNCreateIn,
                             client_key: Optional[str] = None,
                             request_key: Optional[str] = None):
    po = await sdb.purchase_orders.find_one({"id": payload.po_id}, {"_id": 0})
    if not po:
        raise HTTPException(404, "PO not found")
    if po["status"] in ("cancelled", "closed", "draft"):
        raise HTTPException(400, f"PO is {po['status']} — send it before recording a GRN" if po["status"] == "draft"
                            else f"PO is {po['status']} — cannot record GRN")
    seen_lines = set()
    for gl in payload.lines:
        if gl.po_line_id in seen_lines:
            raise HTTPException(400, "Each PO line may appear only once per GRN")
        seen_lines.add(gl.po_line_id)
        if (gl.rejected_qty or 0) < 0:
            raise HTTPException(400, "Rejected quantity cannot be negative")
    if not any(gl.received_qty > 0 for gl in payload.lines):
        raise HTTPException(400, "GRN must receive a positive quantity")
    if payload.inventory_account_id:
        inv = await sdb.accounts.find_one({"id": payload.inventory_account_id}, {"_id": 0})
        if not inv or inv.get("type") not in ("asset", "expense"):
            raise HTTPException(400, "Inventory account must be an asset or expense account")

    # Validate every GRN line points at a valid PO line + doesn't over-receive
    po_lines_by_id = {l["id"]: l for l in po.get("lines", [])}
    grn_lines_out = []
    for gl in payload.lines:
        pol = po_lines_by_id.get(gl.po_line_id)
        if not pol:
            raise HTTPException(400, f"Invalid po_line_id: {gl.po_line_id}")
        already = float(pol.get("received_qty_total", 0))
        remaining = float(pol["quantity"]) - already
        if gl.received_qty > remaining + 0.001:
            raise HTTPException(
                400,
                f"Cannot receive {gl.received_qty} for '{pol.get('item_name')}' — "
                f"only {remaining} remaining out of ordered {pol['quantity']}",
            )
        grn_lines_out.append({
            "id": new_id("grnl_"),
            "po_line_id": gl.po_line_id,
            "item_name": pol.get("item_name"),
            "unit": pol.get("unit"),
            "unit_price": pol.get("unit_price"),
            "ordered_qty": pol.get("quantity"),
            "received_qty": gl.received_qty,
            "rejected_qty": gl.rejected_qty or 0,
            "remarks": gl.remarks,
        })
    # Auto-post JE: DR Inventory (or Direct Expense) / CR GRN Clearing
    from routes.accounting import _post_journal
    inv_acc_id = payload.inventory_account_id or await _ensure_account(
        user, "Inventory", "asset", category="Current Assets"
    )
    grn_clearing_id = await _ensure_account(
        user, "GRN Clearing", "liability", category="Accruals"
    )
    value = sum(
        float(l["received_qty"]) * float(l["unit_price"]) for l in grn_lines_out
    )
    grn_id = (
        f"grn_{hashlib.sha256(request_key.encode('utf-8')).hexdigest()[:24]}"
        if request_key else new_id("grn_")
    )
    received_date = payload.received_date or business_today().isoformat()
    je = None
    grn_number = await _next_grn_number()
    if value > 0:
        journal_key = f"{user_org_id(user) or 'org_default'}:grn:{grn_id}"
        je = await sdb.journal_entries.find_one(
            {"idempotency_key": journal_key}, {"_id": 0}
        )
        if not je:
            je = await _post_journal(
                user, received_date,
                f"Goods received {grn_number} – {po.get('po_number')} – {po.get('vendor_name')}",
                [
                    {"account_id": inv_acc_id, "debit": round(value, 2), "credit": 0,
                     "description": f"Goods received against {po['po_number']}"},
                    {"account_id": grn_clearing_id, "debit": 0, "credit": round(value, 2),
                     "description": "GRN clearing"},
                ],
                reference=payload.delivery_challan_no or grn_number,
                source="grn", source_id=grn_id,
            )

    grn_doc = {
        "id": grn_id,
        "org_id": user_org_id(user),
        "grn_number": grn_number,
        "po_id": payload.po_id,
        "po_number": po["po_number"],
        "vendor_id": po["vendor_id"],
        "vendor_name": po.get("vendor_name"),
        "received_date": received_date,
        "received_by": payload.received_by or user.get("name"),
        "delivery_challan_no": payload.delivery_challan_no,
        "lines": grn_lines_out,
        "total_value": round(value, 2),
        "inventory_account_id": inv_acc_id,
        "grn_clearing_account_id": grn_clearing_id,
        "journal_id": (je or {}).get("id"),
        "notes": payload.notes,
        "created_at": iso_now(),
        "created_by": user["user_id"],
    }
    if client_key:
        grn_doc["client_request_id"] = client_key
        grn_doc["request_key"] = request_key
    try:
        await sdb.goods_receipts.insert_one(dict(grn_doc))
    except DuplicateKeyError:
        prior = await sdb.goods_receipts.find_one(
            {"request_key": request_key}, {"_id": 0}
        )
        if not prior:
            raise
        await _reconcile_po_receipts(payload.po_id)
        return prior

    await _reconcile_po_receipts(payload.po_id)

    await audit(user, "grn.create", target=grn_id, target_type="grn",
                meta={"po_number": po["po_number"], "grn_number": grn_doc["grn_number"],
                      "value": grn_doc["total_value"]})
    return grn_doc


async def _reconcile_po_receipts(po_id: str):
    """Derive PO received quantities from GRNs so retries cannot double-count."""
    po = await sdb.purchase_orders.find_one({"id": po_id}, {"_id": 0})
    if not po:
        raise HTTPException(404, "PO not found")
    received_by_line = {}
    async for grn in sdb.goods_receipts.find(
            {"po_id": po_id, "status": {"$nin": ["reversed", "cancelled"]}},
            {"_id": 0, "lines": 1}):
        for line in grn.get("lines") or []:
            line_id = line.get("po_line_id")
            if line_id:
                received_by_line[line_id] = (
                    received_by_line.get(line_id, 0.0)
                    + float(line.get("received_qty") or 0)
                )

    updated_lines = []
    for l in po["lines"]:
        d = dict(l)
        d["received_qty_total"] = round(received_by_line.get(l["id"], 0.0), 3)
        updated_lines.append(d)
    all_received = all(
        float(l.get("received_qty_total", 0)) + 0.001 >= float(l["quantity"])
        for l in updated_lines
    )
    any_received = any(
        float(l.get("received_qty_total", 0)) > 0 for l in updated_lines
    )
    derived_status = "received" if all_received else ("partial" if any_received else "sent")
    new_status = po["status"] if po["status"] in ("closed", "cancelled") else derived_status
    await sdb.purchase_orders.update_one(
        {"id": po_id},
        {"$set": {"lines": updated_lines, "status": new_status, "updated_at": iso_now()}},
    )
    return await sdb.purchase_orders.find_one({"id": po_id}, {"_id": 0})


# ------------------------------------------------------------
# 3-WAY MATCH REPORT
# ------------------------------------------------------------
@router.get("/purchase-orders/{po_id}/match")
async def three_way_match(po_id: str, request: Request,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    """Returns per-line variance across PO / GRN / Bill quantities & amounts."""
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    po = await get_visible_purchase_order(user, po_id)

    # Aggregate all GRN lines per po_line_id
    grn_agg = {}   # pol_id -> {received, rejected}
    async for g in sdb.goods_receipts.find(
            {"po_id": po_id, "status": {"$nin": ["reversed", "cancelled"]}},
            {"_id": 0, "lines": 1}):
        for gl in g.get("lines", []):
            k = gl["po_line_id"]
            slot = grn_agg.setdefault(k, {"received": 0.0, "rejected": 0.0})
            slot["received"] += float(gl.get("received_qty", 0))
            slot["rejected"] += float(gl.get("rejected_qty", 0))

    # Aggregate bill lines linked to this PO
    bill_agg = {}  # pol_id -> {qty, amount}
    bill_total = 0.0
    bills = []
    async for b in sdb.vendor_bills.find(
        {"po_id": po_id,
         "status": {"$in": ["received", "partially_paid", "overdue", "paid"]}},
        {"_id": 0}
    ):
        bills.append({"id": b["id"], "bill_number": b.get("bill_number"),
                     "amount": b.get("total"), "status": b.get("status")})
        bill_total += float(b.get("total", 0))
        for bl in b.get("items", []) or []:
            pol = bl.get("po_line_id")
            if not pol:
                continue
            slot = bill_agg.setdefault(pol, {"qty": 0.0, "amount": 0.0})
            slot["qty"] += float(bl.get("quantity", 0))
            slot["amount"] += float(bl.get("amount", 0))

    lines_out = []
    all_matched = True
    for l in po.get("lines", []):
        pol_id = l["id"]
        ordered = float(l["quantity"])
        unit_price = float(l["unit_price"])
        ordered_value = round(ordered * unit_price, 2)
        received = float(grn_agg.get(pol_id, {}).get("received", 0))
        billed = float(bill_agg.get(pol_id, {}).get("qty", 0))
        billed_amt = float(bill_agg.get(pol_id, {}).get("amount", 0))
        qty_variance = round(received - billed, 3) if billed else 0
        matched = (received > 0 and abs(received - billed) < 0.001 and
                   abs(billed_amt - received * unit_price) < 1.0)
        if not matched:
            all_matched = False
        lines_out.append({
            "po_line_id": pol_id,
            "item": l.get("item_name"),
            "unit_price": unit_price,
            "ordered_qty": ordered,
            "ordered_value": ordered_value,
            "received_qty": round(received, 3),
            "billed_qty": round(billed, 3),
            "billed_amount": round(billed_amt, 2),
            "qty_variance": qty_variance,
            "matched": matched,
        })
    return {
        "po_id": po_id,
        "po_number": po.get("po_number"),
        "po_grand_total": po.get("grand_total"),
        "bills": bills,
        "bill_total": round(bill_total, 2),
        "lines": lines_out,
        "all_matched": all_matched,
    }
