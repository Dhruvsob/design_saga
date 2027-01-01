"""Procurement RFQ (Request for Quotation) & Vendor Rate Comparison.

Gated by the `purchase_orders` module entitlement so Consultancy workspaces
stay strictly clean. Supports:
  - Creating numbered RFQs with requested line items
  - Recording multiple vendor quotes (rates, tax, lead time, terms)
  - Side-by-side comparison computed with Decimal half-up math
  - One-click award that generates a draft Purchase Order (prevents double-award with 409)
"""
from typing import List, Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request
from pydantic import Field

from core.access_control import get_visible_project
from core.audit import audit
from core.deps import require_user
from core.features import require_module
from core.helpers import business_today, iso_now, new_id
from core.limits import MAX_LIST_ROWS
from core.money import percent_of, round_paise, to_decimal
from core.rbac import has_any_permission, has_permission
from core.scoped_db import sdb
from core.tenancy import user_org_id
from models.base import FiniteModel
from routes.purchase import _next_po_number, _po_totals

router = APIRouter()


class RFQLineIn(FiniteModel):
    item_name: str = Field(min_length=1, max_length=160)
    description: Optional[str] = Field(default=None, max_length=500)
    quantity: float = Field(gt=0, le=1e7)
    unit: str = Field(default="nos", min_length=1, max_length=24)


class RFQCreateIn(FiniteModel):
    title: str = Field(min_length=2, max_length=180)
    project_id: Optional[str] = None
    due_date: Optional[str] = None
    notes: Optional[str] = Field(default=None, max_length=1000)
    lines: List[RFQLineIn] = Field(min_length=1)


class RFQQuoteLineIn(FiniteModel):
    rfq_line_id: str
    unit_price: float = Field(ge=0, le=1e9)
    tax_rate: float = Field(default=18, ge=0, le=100)


class RFQQuoteIn(FiniteModel):
    vendor_id: str
    lead_time_days: Optional[int] = Field(default=None, ge=0, le=3650)
    payment_terms: Optional[str] = Field(default="Net 30", max_length=120)
    notes: Optional[str] = Field(default=None, max_length=500)
    line_rates: List[RFQQuoteLineIn] = Field(min_length=1)


class RFQAwardIn(FiniteModel):
    vendor_id: str
    expected_delivery: Optional[str] = None


async def _next_rfq_number() -> str:
    year = business_today().year
    prefix = f"RFQ-{year}-"
    latest = await sdb.vendor_rfqs.find(
        {"rfq_number": {"$regex": f"^{prefix}"}}, {"_id": 0, "rfq_number": 1},
    ).sort("rfq_number", -1).limit(1).to_list(1)
    n = 1
    if latest:
        try:
            n = int(latest[0]["rfq_number"].rsplit("-", 1)[-1]) + 1
        except Exception:
            pass
    return f"{prefix}{n:04d}"


def _score_quote(rfq_lines: List[dict], line_rates: List[dict]) -> dict:
    by_id = {r["rfq_line_id"]: r for r in line_rates}
    subtotal = round_paise(0)
    tax_total = round_paise(0)
    priced = []
    for line in rfq_lines:
        rate_row = by_id.get(line["id"])
        if not rate_row:
            raise HTTPException(400, f"Missing quote rate for line: {line['item_name']}")
        unit_price = float(to_decimal(rate_row["unit_price"]))
        tax_rate = float(to_decimal(rate_row.get("tax_rate", 0)))
        amt = round_paise(to_decimal(line["quantity"]) * to_decimal(unit_price))
        tax = percent_of(amt, tax_rate)
        subtotal += amt
        tax_total += tax
        priced.append({
            "rfq_line_id": line["id"],
            "unit_price": unit_price,
            "tax_rate": tax_rate,
            "line_total": float(amt + tax),
        })
    return {
        "line_rates": priced,
        "subtotal": float(subtotal),
        "tax_total": float(tax_total),
        "grand_total": float(subtotal + tax_total),
    }


def _enrich(doc: dict) -> dict:
    quotes = doc.get("quotes") or []
    lowest = min((q["grand_total"] for q in quotes), default=None)
    return {**doc, "quote_count": len(quotes), "lowest_total": lowest}


@router.get("/rfqs")
async def list_rfqs(request: Request,
                    session_token: Optional[str] = Cookie(default=None),
                    authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.read"):
        raise HTTPException(403, "Missing permission: purchase_orders.read")
    rows = await sdb.vendor_rfqs.find({}, {"_id": 0}).sort("created_at", -1).to_list(MAX_LIST_ROWS)
    return [_enrich(r) for r in rows]


@router.post("/rfqs")
async def create_rfq(payload: RFQCreateIn, request: Request,
                     session_token: Optional[str] = Cookie(default=None),
                     authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.create"):
        raise HTTPException(403, "Missing permission: purchase_orders.create")
    project_name = None
    if payload.project_id:
        p = await get_visible_project(user, payload.project_id, projection={"_id": 0, "id": 1, "name": 1})
        project_name = p.get("name")
    lines = [
        {"id": new_id("rfql_"), "item_name": l.item_name.strip(),
         "description": (l.description or "").strip() or None,
         "quantity": float(l.quantity), "unit": l.unit.strip()}
        for l in payload.lines
    ]
    now = iso_now()
    doc = {
        "id": new_id("rfq_"),
        "rfq_number": await _next_rfq_number(),
        "title": payload.title.strip(),
        "project_id": payload.project_id,
        "project_name": project_name,
        "due_date": payload.due_date,
        "notes": (payload.notes or "").strip() or None,
        "lines": lines,
        "quotes": [],
        "status": "open",
        "awarded_vendor_id": None,
        "awarded_po_id": None,
        "created_at": now,
        "created_by": user["user_id"],
        "created_by_name": user.get("name"),
        "updated_at": now,
    }
    await sdb.vendor_rfqs.insert_one(dict(doc))
    await audit(user, "rfq.create", target=doc["id"], target_type="rfq",
                meta={"rfq_number": doc["rfq_number"], "lines": len(lines)})
    return _enrich(doc)


@router.post("/rfqs/{rfq_id}/quotes")
async def upsert_rfq_quote(rfq_id: str, payload: RFQQuoteIn, request: Request,
                           session_token: Optional[str] = Cookie(default=None),
                           authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.update"):
        raise HTTPException(403, "Missing permission: purchase_orders.update")
    rfq = await sdb.vendor_rfqs.find_one({"id": rfq_id}, {"_id": 0})
    if not rfq:
        raise HTTPException(404, "RFQ not found")
    if rfq.get("project_id"):
        await get_visible_project(user, rfq["project_id"], projection={"_id": 0, "id": 1})
    if rfq.get("status") != "open":
        raise HTTPException(409, f"Cannot modify quotes on RFQ in status: {rfq.get('status')}")
    vendor = await sdb.vendors_acc.find_one({"id": payload.vendor_id}, {"_id": 0, "id": 1, "name": 1})
    if not vendor:
        raise HTTPException(404, "Vendor not found")
    scored = _score_quote(rfq["lines"], [r.model_dump() for r in payload.line_rates])
    now = iso_now()
    entry = {
        "vendor_id": vendor["id"],
        "vendor_name": vendor.get("name"),
        "lead_time_days": payload.lead_time_days,
        "payment_terms": (payload.payment_terms or "").strip() or None,
        "notes": (payload.notes or "").strip() or None,
        **scored,
        "recorded_at": now,
        "recorded_by": user["user_id"],
    }
    quotes = [q for q in (rfq.get("quotes") or []) if q.get("vendor_id") != vendor["id"]]
    quotes.append(entry)
    await sdb.vendor_rfqs.update_one({"id": rfq_id}, {"$set": {"quotes": quotes, "updated_at": now}})
    await audit(user, "rfq.quote.save", target=rfq_id, target_type="rfq",
                meta={"vendor_id": vendor["id"], "grand_total": entry["grand_total"]})
    return _enrich(await sdb.vendor_rfqs.find_one({"id": rfq_id}, {"_id": 0}))


@router.post("/rfqs/{rfq_id}/award")
async def award_rfq(rfq_id: str, payload: RFQAwardIn, request: Request,
                    session_token: Optional[str] = Cookie(default=None),
                    authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_any_permission(user, "purchase_orders.approve", "purchase_orders.create"):
        raise HTTPException(403, "Missing permission to award RFQ")
    rfq = await sdb.vendor_rfqs.find_one({"id": rfq_id}, {"_id": 0})
    if not rfq:
        raise HTTPException(404, "RFQ not found")
    if rfq.get("project_id"):
        await get_visible_project(user, rfq["project_id"], projection={"_id": 0, "id": 1})
    if rfq.get("status") != "open":
        raise HTTPException(409, "This RFQ has already been awarded or closed")
    quote = next((q for q in (rfq.get("quotes") or []) if q.get("vendor_id") == payload.vendor_id), None)
    if not quote:
        raise HTTPException(404, "Quote from this vendor was not found on this RFQ")
    by_line = {r["rfq_line_id"]: r for r in quote["line_rates"]}
    po_lines = []
    for line in rfq["lines"]:
        r = by_line[line["id"]]
        po_lines.append({
            "id": new_id("pol_"),
            "item_name": line["item_name"],
            "description": line.get("description"),
            "quantity": line["quantity"],
            "unit": line.get("unit") or "nos",
            "unit_price": r["unit_price"],
            "tax_rate": r["tax_rate"],
            "received_qty_total": 0.0,
            "billed_qty_total": 0.0,
        })
    now = iso_now()
    po_id = new_id("po_")
    totals = _po_totals(po_lines)
    # Atomic guard so concurrent clicks cannot issue two POs for one RFQ.
    claim = await sdb.vendor_rfqs.update_one(
        {"id": rfq_id, "status": "open"},
        {"$set": {"status": "awarded", "awarded_vendor_id": quote["vendor_id"],
                  "awarded_vendor_name": quote.get("vendor_name"),
                  "awarded_po_id": po_id, "awarded_at": now, "updated_at": now}},
    )
    if not claim.modified_count:
        raise HTTPException(409, "This RFQ was already awarded just now")
    po_doc = {
        "id": po_id,
        "org_id": user_org_id(user),
        "po_number": await _next_po_number(),
        "vendor_id": quote["vendor_id"],
        "vendor_name": quote.get("vendor_name"),
        "project_id": rfq.get("project_id"),
        "order_date": business_today().isoformat(),
        "expected_delivery": payload.expected_delivery,
        "payment_terms": quote.get("payment_terms") or "Net 30",
        "lines": po_lines,
        **totals,
        "notes": f"Awarded from {rfq['rfq_number']} · {rfq['title']}",
        "reference": rfq["rfq_number"],
        "status": "draft",
        "created_at": now,
        "created_by": user["user_id"],
    }
    await sdb.purchase_orders.insert_one(dict(po_doc))
    await audit(user, "rfq.award", target=rfq_id, target_type="rfq",
                meta={"po_id": po_id, "po_number": po_doc["po_number"], "vendor_id": quote["vendor_id"]})
    return {"rfq": _enrich(await sdb.vendor_rfqs.find_one({"id": rfq_id}, {"_id": 0})), "purchase_order": po_doc}


@router.delete("/rfqs/{rfq_id}")
async def delete_rfq(rfq_id: str, request: Request,
                     session_token: Optional[str] = Cookie(default=None),
                     authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await require_module(user, "purchase_orders")
    if not has_permission(user, "purchase_orders.update"):
        raise HTTPException(403, "Missing permission: purchase_orders.update")
    rfq = await sdb.vendor_rfqs.find_one({"id": rfq_id}, {"_id": 0, "id": 1, "status": 1, "project_id": 1})
    if not rfq:
        raise HTTPException(404, "RFQ not found")
    if rfq.get("project_id"):
        await get_visible_project(user, rfq["project_id"], projection={"_id": 0, "id": 1})
    if rfq.get("status") == "awarded":
        raise HTTPException(409, "Awarded RFQs stay on record for audit history")
    await sdb.vendor_rfqs.delete_one({"id": rfq_id})
    await audit(user, "rfq.delete", target=rfq_id, target_type="rfq")
    return {"ok": True}
