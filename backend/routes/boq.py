"""Project BOQ, Estimation & Costing Engine.

Supports room-wise & category-wise Bills of Quantities with immutable approved
versions:
  - Creating a new revision clones the prior version into a fresh draft; an
    approved BOQ can never be edited or overwritten in place (409).
  - Internal costing (material, labour, wastage %, transport, install, markup %,
    margin) is returned and exported ONLY to roles with finance/quotation access.
  - Client-facing Excel exports strictly strip all internal cost/margin fields.
  - Variance endpoint compares the approved BOQ baseline against actual vendor
    bills (Turnkey/Hybrid only), approved project expenses & PO commitments.
"""
import re
from typing import Literal, Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request
from fastapi.responses import Response
from pydantic import Field
from pymongo.errors import DuplicateKeyError

from core.access_control import get_visible_project
from core.audit import audit
from core.boq_math import BOQ_CATEGORIES, compute_boq_line, strip_internal_cost, summarize_boq
from core.deps import require_user
from core.downloads import content_disposition
from core.entitlements import for_org_id
from core.helpers import iso_now, new_id
from core.limits import MAX_LIST_ROWS
from core.money import money_float
from core.rbac import has_any_permission, has_permission
from core.scoped_db import sdb
from core.xlsx import build_xlsx
from models.base import FiniteModel

router = APIRouter()


class BOQVersionIn(FiniteModel):
    label: Optional[str] = Field(default=None, max_length=120)
    notes: Optional[str] = Field(default=None, max_length=1000)
    clone_from_id: Optional[str] = None


class BOQItemIn(FiniteModel):
    room: str = Field(default="General", min_length=1, max_length=80)
    category: Literal[BOQ_CATEGORIES] = "Other"   # type: ignore[valid-type]
    item_code: Optional[str] = Field(default=None, max_length=40)
    description: str = Field(min_length=1, max_length=300)
    specification: Optional[str] = Field(default=None, max_length=1000)
    unit: str = Field(default="nos", min_length=1, max_length=24)
    quantity: float = Field(gt=0, le=1e7)
    material_rate: float = Field(default=0, ge=0, le=1e9)
    labour_rate: float = Field(default=0, ge=0, le=1e9)
    wastage_pct: float = Field(default=0, ge=0, le=100)
    transport: float = Field(default=0, ge=0, le=1e9)
    installation: float = Field(default=0, ge=0, le=1e9)
    markup_pct: float = Field(default=0, ge=0, le=500)
    client_rate_override: Optional[float] = Field(default=None, ge=0, le=1e9)
    discount_pct: float = Field(default=0, ge=0, le=100)
    tax_rate: float = Field(default=18, ge=0, le=100)


class BOQItemUpdate(FiniteModel):
    room: Optional[str] = Field(default=None, min_length=1, max_length=80)
    category: Optional[Literal[BOQ_CATEGORIES]] = None   # type: ignore[valid-type]
    item_code: Optional[str] = Field(default=None, max_length=40)
    description: Optional[str] = Field(default=None, min_length=1, max_length=300)
    specification: Optional[str] = Field(default=None, max_length=1000)
    unit: Optional[str] = Field(default=None, min_length=1, max_length=24)
    quantity: Optional[float] = Field(default=None, gt=0, le=1e7)
    material_rate: Optional[float] = Field(default=None, ge=0, le=1e9)
    labour_rate: Optional[float] = Field(default=None, ge=0, le=1e9)
    wastage_pct: Optional[float] = Field(default=None, ge=0, le=100)
    transport: Optional[float] = Field(default=None, ge=0, le=1e9)
    installation: Optional[float] = Field(default=None, ge=0, le=1e9)
    markup_pct: Optional[float] = Field(default=None, ge=0, le=500)
    client_rate_override: Optional[float] = Field(default=None, ge=0, le=1e9)
    discount_pct: Optional[float] = Field(default=None, ge=0, le=100)
    tax_rate: Optional[float] = Field(default=None, ge=0, le=100)


def _can_see_costing(user: dict) -> bool:
    return has_any_permission(user, "*.*", "finance.read", "invoices.read")


def _can_edit_boq(user: dict) -> bool:
    return has_any_permission(user, "*.*", "projects.update", "quotations.update", "finance.create")


def _can_approve_boq(user: dict) -> bool:
    return has_any_permission(user, "*.*", "finance.read", "quotations.update") and has_permission(user, "projects.update")


async def _get_boq(user: dict, boq_id: str, permission: str = "projects.read") -> dict:
    doc = await sdb.boq_versions.find_one({"id": boq_id}, {"_id": 0})
    if not doc:
        raise HTTPException(status_code=404, detail="BOQ version not found")
    await get_visible_project(user, doc["project_id"], permission=permission)
    return doc


async def _refresh_version_totals(boq_id: str) -> dict:
    rows = await sdb.boq_items.find({"boq_id": boq_id}, {"_id": 0}).sort("sort_order", 1).to_list(MAX_LIST_ROWS)
    rolled = summarize_boq(rows, include_internal=True)
    await sdb.boq_versions.update_one(
        {"id": boq_id}, {"$set": {"totals": rolled["summary"], "updated_at": iso_now()}})
    return rolled


@router.get("/projects/{project_id}/boq")
async def get_project_boq(project_id: str, request: Request, boq_id: Optional[str] = None,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1, "name": 1})
    include_internal = _can_see_costing(user)
    versions = await sdb.boq_versions.find({"project_id": project_id}, {"_id": 0}).sort("version", -1).to_list(100)
    active = None
    if boq_id:
        active = next((v for v in versions if v["id"] == boq_id), None)
        if not active:
            raise HTTPException(status_code=404, detail="BOQ version not found")
    elif versions:
        active = next((v for v in versions if v.get("status") == "approved"), versions[0])

    # Hide internal cost totals on version list for non-finance roles.
    if not include_internal:
        for v in versions:
            if isinstance(v.get("totals"), dict):
                v["totals"] = {k: val for k, val in v["totals"].items()
                               if k not in ("internal_cost", "margin_amount", "margin_pct")}

    items: list[dict] = []
    rolled = summarize_boq([], include_internal=include_internal)
    if active:
        raw_items = await sdb.boq_items.find({"boq_id": active["id"]}, {"_id": 0}) \
            .sort("sort_order", 1).to_list(MAX_LIST_ROWS)
        rolled = summarize_boq(raw_items, include_internal=include_internal)
        items = raw_items if include_internal else [strip_internal_cost(r) for r in raw_items]

    return {
        "versions": versions,
        "active": active,
        "items": items,
        "summary": rolled["summary"],
        "by_category": rolled["by_category"],
        "by_room": rolled["by_room"],
        "categories": list(BOQ_CATEGORIES),
        "can_see_costing": include_internal,
        "can_edit": _can_edit_boq(user),
        "can_approve": _can_approve_boq(user),
    }


@router.post("/projects/{project_id}/boq")
async def create_boq_version(project_id: str, payload: BOQVersionIn, request: Request,
                             session_token: Optional[str] = Cookie(default=None),
                             authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not _can_edit_boq(user):
        raise HTTPException(status_code=403, detail="You cannot create BOQ versions")
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1, "name": 1})
    existing = await sdb.boq_versions.find({"project_id": project_id}, {"_id": 0, "id": 1, "version": 1}) \
        .sort("version", -1).to_list(1)
    next_ver = (int(existing[0]["version"]) + 1) if existing else 1
    source_id = payload.clone_from_id or (existing[0]["id"] if existing else None)
    now = iso_now()
    boq_id = new_id("boq_")
    doc = {
        "id": boq_id,
        "project_id": project_id,
        "version": next_ver,
        "label": (payload.label or "").strip() or f"Revision v{next_ver}",
        "notes": (payload.notes or "").strip() or None,
        "status": "draft",
        "cloned_from_id": source_id,
        "totals": summarize_boq([], include_internal=True)["summary"],
        "created_at": now,
        "created_by": user["user_id"],
        "created_by_name": user.get("name"),
        "updated_at": now,
    }
    try:
        await sdb.boq_versions.insert_one(dict(doc))
    except DuplicateKeyError:
        raise HTTPException(status_code=409, detail="Another BOQ revision was created just now. Refresh and retry.")

    if source_id:
        src = await sdb.boq_versions.find_one({"id": source_id, "project_id": project_id}, {"_id": 0, "id": 1})
        if src:
            src_items = await sdb.boq_items.find({"boq_id": source_id}, {"_id": 0}) \
                .sort("sort_order", 1).to_list(MAX_LIST_ROWS)
            clones = []
            for idx, row in enumerate(src_items):
                clone = {k: v for k, v in row.items() if k not in ("_id", "id", "boq_id", "created_at", "updated_at")}
                clone["id"] = new_id("boqi_")
                clone["boq_id"] = boq_id
                clone["sort_order"] = idx
                clone["created_at"] = now
                clone["updated_at"] = now
                clones.append(clone)
            if clones:
                await sdb.boq_items.insert_many(clones)
            await _refresh_version_totals(boq_id)
    doc = await sdb.boq_versions.find_one({"id": boq_id}, {"_id": 0})
    await audit(user, "boq.version.create", target=boq_id, target_type="boq",
                meta={"project_id": project_id, "version": next_ver, "cloned_from": source_id})
    return doc


@router.post("/boq/{boq_id}/items")
async def add_boq_item(boq_id: str, payload: BOQItemIn, request: Request,
                       session_token: Optional[str] = Cookie(default=None),
                       authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not _can_edit_boq(user):
        raise HTTPException(status_code=403, detail="You cannot edit BOQ items")
    ver = await _get_boq(user, boq_id)
    if ver.get("status") != "draft":
        raise HTTPException(status_code=409, detail="Approved or superseded BOQ versions are locked. Create a new revision instead.")
    last = await sdb.boq_items.find({"boq_id": boq_id}, {"_id": 0, "sort_order": 1}) \
        .sort("sort_order", -1).to_list(1)
    sort_order = (int(last[0].get("sort_order", 0)) + 1) if last else 0
    raw = payload.model_dump()
    raw["room"] = raw["room"].strip()
    raw["description"] = raw["description"].strip()
    raw["unit"] = raw["unit"].strip()
    raw["item_code"] = (raw.get("item_code") or "").strip() or None
    raw["specification"] = (raw.get("specification") or "").strip() or None
    calc = compute_boq_line(raw)
    now = iso_now()
    item = {
        "id": new_id("boqi_"),
        "boq_id": boq_id,
        "project_id": ver["project_id"],
        "sort_order": sort_order,
        **raw,
        **calc,
        "created_at": now,
        "updated_at": now,
    }
    await sdb.boq_items.insert_one(dict(item))
    await _refresh_version_totals(boq_id)
    await audit(user, "boq.item.create", target=item["id"], target_type="boq_item",
                meta={"boq_id": boq_id, "category": item["category"], "client_total": item["client_total"]})
    return item if _can_see_costing(user) else strip_internal_cost(item)


@router.patch("/boq/{boq_id}/items/{item_id}")
async def update_boq_item(boq_id: str, item_id: str, payload: BOQItemUpdate, request: Request,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not _can_edit_boq(user):
        raise HTTPException(status_code=403, detail="You cannot edit BOQ items")
    ver = await _get_boq(user, boq_id)
    if ver.get("status") != "draft":
        raise HTTPException(status_code=409, detail="Approved or superseded BOQ versions are locked. Create a new revision instead.")
    cur = await sdb.boq_items.find_one({"id": item_id, "boq_id": boq_id}, {"_id": 0})
    if not cur:
        raise HTTPException(status_code=404, detail="BOQ item not found")
    patch = payload.model_dump(exclude_unset=True)
    for k in ("room", "description", "unit"):
        if k in patch and patch[k] is not None:
            patch[k] = patch[k].strip()
    for k in ("item_code", "specification"):
        if k in patch:
            patch[k] = (patch[k] or "").strip() or None
    merged = {**cur, **patch}
    calc = compute_boq_line(merged)
    updated_fields = {**patch, **calc, "updated_at": iso_now()}
    await sdb.boq_items.update_one({"id": item_id, "boq_id": boq_id}, {"$set": updated_fields})
    await _refresh_version_totals(boq_id)
    await audit(user, "boq.item.update", target=item_id, target_type="boq_item",
                meta={"boq_id": boq_id, "fields": sorted(patch)})
    fresh = await sdb.boq_items.find_one({"id": item_id, "boq_id": boq_id}, {"_id": 0})
    return fresh if _can_see_costing(user) else strip_internal_cost(fresh)


@router.delete("/boq/{boq_id}/items/{item_id}")
async def delete_boq_item(boq_id: str, item_id: str, request: Request,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not _can_edit_boq(user):
        raise HTTPException(status_code=403, detail="You cannot delete BOQ items")
    ver = await _get_boq(user, boq_id)
    if ver.get("status") != "draft":
        raise HTTPException(status_code=409, detail="Approved or superseded BOQ versions are locked. Create a new revision instead.")
    res = await sdb.boq_items.delete_one({"id": item_id, "boq_id": boq_id})
    if not res.deleted_count:
        raise HTTPException(status_code=404, detail="BOQ item not found")
    await _refresh_version_totals(boq_id)
    await audit(user, "boq.item.delete", target=item_id, target_type="boq_item", meta={"boq_id": boq_id})
    return {"ok": True}


@router.post("/boq/{boq_id}/approve")
async def approve_boq(boq_id: str, request: Request,
                      session_token: Optional[str] = Cookie(default=None),
                      authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not _can_approve_boq(user):
        raise HTTPException(status_code=403, detail="Missing permission to approve BOQ versions")
    ver = await _get_boq(user, boq_id, permission="projects.update")
    if ver.get("status") != "draft":
        raise HTTPException(status_code=409, detail=f"BOQ version is already {ver.get('status')}")
    count = await sdb.boq_items.count_documents({"boq_id": boq_id})
    if count == 0:
        raise HTTPException(status_code=400, detail="Add at least one line item before approving the BOQ")
    now = iso_now()
    await _refresh_version_totals(boq_id)
    await sdb.boq_versions.update_many(
        {"project_id": ver["project_id"], "status": "approved", "id": {"$ne": boq_id}},
        {"$set": {"status": "superseded", "superseded_at": now, "superseded_by_boq_id": boq_id}},
    )
    res = await sdb.boq_versions.update_one(
        {"id": boq_id, "status": "draft"},
        {"$set": {"status": "approved", "approved_at": now, "approved_by": user["user_id"],
                  "approved_by_name": user.get("name"), "updated_at": now}},
    )
    if not res.modified_count:
        raise HTTPException(status_code=409, detail="BOQ status changed meanwhile. Refresh and retry.")
    await audit(user, "boq.approve", target=boq_id, target_type="boq",
                meta={"project_id": ver["project_id"], "version": ver["version"], "items": count})
    return await sdb.boq_versions.find_one({"id": boq_id}, {"_id": 0})


@router.get("/boq/{boq_id}/export.xlsx")
async def export_boq_xlsx(boq_id: str, request: Request, audience: Literal["client", "internal"] = "client",
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    ver = await _get_boq(user, boq_id)
    include_internal = audience == "internal"
    if include_internal and not _can_see_costing(user):
        raise HTTPException(status_code=403, detail="Internal BOQ export requires finance permission")
    project = await get_visible_project(user, ver["project_id"], projection={"_id": 0, "id": 1, "name": 1})
    items = await sdb.boq_items.find({"boq_id": boq_id}, {"_id": 0}).sort("sort_order", 1).to_list(MAX_LIST_ROWS)
    rolled = summarize_boq(items, include_internal=include_internal)

    if include_internal:
        rows = [["Code", "Room", "Category", "Description", "Spec", "Unit", "Qty", "Wastage %", "Eff Qty",
                 "Mat Rate", "Lab Rate", "Transport", "Install", "Internal Cost", "Markup %",
                 "Client Rate", "Discount %", "Tax %", "Tax Amt", "Client Total", "Margin Amt", "Margin %"]]
        for r in items:
            rows.append([r.get("item_code") or "", r.get("room"), r.get("category"), r.get("description"),
                         r.get("specification") or "", r.get("unit"), r.get("quantity"), r.get("wastage_pct"),
                         r.get("effective_qty"), r.get("material_rate"), r.get("labour_rate"), r.get("transport"),
                         r.get("installation"), r.get("internal_cost"), r.get("markup_pct"), r.get("client_rate"),
                         r.get("discount_pct"), r.get("tax_rate"), r.get("tax_amount"), r.get("client_total"),
                         r.get("margin_amount"), r.get("margin_pct")])
        summary_rows = [["Category", "Items", "Internal Cost", "Taxable Client Value", "Client Total incl Tax"]]
        for b in rolled["by_category"]:
            summary_rows.append([b["category"], b["items"], b["internal_cost"], b["taxable_amount"], b["client_total"]])
    else:
        rows = [["Code", "Room", "Category", "Description", "Specification", "Unit", "Qty",
                 "Rate", "Discount %", "Taxable Amount", "Tax %", "Tax Amount", "Total Amount"]]
        for raw in items:
            r = strip_internal_cost(raw)
            rows.append([r.get("item_code") or "", r.get("room"), r.get("category"), r.get("description"),
                         r.get("specification") or "", r.get("unit"), r.get("quantity"),
                         r.get("client_rate"), r.get("discount_pct"), r.get("taxable_amount"),
                         r.get("tax_rate"), r.get("tax_amount"), r.get("client_total")])
        summary_rows = [["Category", "Items", "Taxable Amount", "Total incl Tax"]]
        for b in rolled["by_category"]:
            summary_rows.append([b["category"], b["items"], b["taxable_amount"], b["client_total"]])

    data = build_xlsx([(f"BOQ v{ver['version']}", rows), ("Category Summary", summary_rows)])
    slug = re.sub(r"[^A-Za-z0-9]+", "-", project.get("name") or ver["project_id"]).strip("-")[:50]
    name = f"boq-{slug}-v{ver['version']}-{audience}.xlsx"
    return Response(content=data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": content_disposition("attachment", name)})


@router.get("/projects/{project_id}/boq/variance")
async def get_boq_variance(project_id: str, request: Request,
                           session_token: Optional[str] = Cookie(default=None),
                           authorization: Optional[str] = Header(default=None)):
    """Compare approved (or latest draft) BOQ baseline vs actual project spend & PO commitments."""
    user = await require_user(request, session_token, authorization)
    if not _can_see_costing(user):
        raise HTTPException(status_code=403, detail="Finance permission required to view budget variance")
    project = await get_visible_project(user, project_id, projection={"_id": 0, "id": 1, "engagement_type": 1})
    versions = await sdb.boq_versions.find({"project_id": project_id}, {"_id": 0}).sort("version", -1).to_list(50)
    baseline = next((v for v in versions if v.get("status") == "approved"), versions[0] if versions else None)
    totals = (baseline or {}).get("totals") or {}
    estimated_cost = float(totals.get("internal_cost") or 0)
    quoted_client_total = float(totals.get("client_total") or 0)

    ent = await for_org_id(user.get("org_id"))
    ent_modules = (ent or {}).get("modules") or {}
    is_consultancy = (project.get("engagement_type") or "").lower() == "consultancy"
    vb_on = (not is_consultancy) and ent_modules.get("vendor_billing") is not False
    po_on = (not is_consultancy) and ent_modules.get("purchase_orders") is not False

    vendor_bills_actual = 0.0
    if vb_on:
        bills = await sdb.vendor_bills.find(
            {"project_id": project_id, "status": {"$nin": ["cancelled", "draft"]}},
            {"_id": 0, "total": 1},
        ).to_list(MAX_LIST_ROWS)
        vendor_bills_actual = money_float(sum(float(b.get("total") or 0) for b in bills))

    po_committed = 0.0
    if po_on:
        pos = await sdb.purchase_orders.find(
            {"project_id": project_id, "status": {"$nin": ["cancelled", "draft"]}},
            {"_id": 0, "grand_total": 1, "total": 1},
        ).to_list(MAX_LIST_ROWS)
        po_committed = money_float(sum(float(po.get("grand_total") or po.get("total") or 0) for po in pos))

    expenses = await sdb.expenses.find(
        {"project_id": project_id, "status": {"$in": ["approved", "reimbursed"]}},
        {"_id": 0, "total_amount": 1, "amount": 1},
    ).to_list(MAX_LIST_ROWS)
    expenses_actual = money_float(sum(float(e.get("total_amount") or e.get("amount") or 0) for e in expenses))

    actual_spent = money_float(vendor_bills_actual + expenses_actual)
    variance = money_float(estimated_cost - actual_spent)
    return {
        "has_baseline": bool(baseline),
        "baseline_status": baseline.get("status") if baseline else None,
        "baseline_version": baseline.get("version") if baseline else None,
        "estimated_cost": estimated_cost,
        "quoted_client_total": quoted_client_total,
        "po_committed": po_committed,
        "vendor_bills_actual": vendor_bills_actual,
        "expenses_actual": expenses_actual,
        "actual_spent": actual_spent,
        "variance": variance,
        "over_budget": bool(estimated_cost > 0 and actual_spent > estimated_cost),
        "is_consultancy": is_consultancy,
    }
