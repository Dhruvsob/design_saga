"""FF&E (Furniture, Fixtures & Equipment) Schedule & Project Roadmap module.

Adds a project-level, hierarchical FF&E & site-execution roadmap beside Tasks:
- Project-scoped Areas / Zones & Sub-Areas with square footage (isolated from Tasks).
- Org-scoped FF&E Categories with instant inline add (isolated from Task categories).
- Hierarchical Items -> Sub-Items -> Components (recordable before tasks exist).
- Multi-party assignments (site execution agencies, product vendors, internal team).
- Optional two-way link to existing Tasks (`linked_task_id`) + one-click Convert to Task.
- Studio Library (`products`) import / save-back and direct image / swatch uploads.
- SSRF-safe product URL metadata & image auto-extractor (Open Graph + JSON-LD).
- Editable Schedule Preview, Client Portal live read-only feed, and branded PDF export.
"""
from __future__ import annotations

import html as _html
import io
import ipaddress
import json
import logging
import re
import socket
from datetime import date as _date
from html.parser import HTMLParser
from typing import Any, List, Literal, Optional
from urllib.parse import urljoin, urlsplit

import httpx
from fastapi import APIRouter, Cookie, File, Form, Header, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, StreamingResponse
from fpdf import FPDF
from pydantic import Field, field_validator

from core import portal as client_portal
from core.access_control import get_visible_project, get_visible_task
from core.audit import audit
from core.db import db
from core.deps import require_user
from core.downloads import content_disposition
from core.helpers import business_today, iso_now, new_id
from core.limits import MAX_LIST_ROWS, tenant_storage_quota_bytes
from core.pdf_brand import (
    BRAND_ACCENT,
    BRAND_PRIMARY,
    Brand,
    brand_primary_hex,
    hex_to_rgb,
    logo_png,
    safe_text,
)
from core.rbac import has_any_permission, has_permission
from core.refs import ensure_in_tenant
from core.scoped_db import sdb
from core.tenancy import user_org_id
from core.url_security import external_http_url
from models.base import FiniteModel
from services.local_files import remove_upload, resolve_storage_key, save_upload

logger = logging.getLogger(__name__)
router = APIRouter()

# ============================================================
# Vocabulary (isolated from Tasks)
# ============================================================
FFE_STATUSES = [
    "Selection Req.",
    "Pending",
    "Approved",
    "To Order",
    "Ordered",
    "In Production",
    "In Progress",
    "Delivered",
    "Completed",
    "On Hold",
]
FFE_DONE_STATUSES = {"Completed", "Delivered"}
FFE_ONGOING_STATUSES = {"In Progress", "In Production", "Ordered"}
FFE_ITEM_TYPES = ("product", "site_work", "swatch")
FFE_UNITS = ["Nos", "Lot", "Set", "Sq.Ft.", "R.Ft.", "Pair", "Mtr", "Box"]
FFE_PRIORITIES = ("low", "medium", "high", "urgent")
FFE_DIM_UNITS = ("in", "mm", "cm", "ft")

DEFAULT_FFE_CATEGORIES = [
    ("Woodwork", "#8B7F6A"),
    ("Metalwork", "#52525B"),
    ("Stone Work", "#78716C"),
    ("Modular", "#6D5D4E"),
    ("Furniture", "#92400E"),
    ("Soft Furnishing", "#7C3AED"),
    ("Lighting", "#B45309"),
    ("Electrical", "#D97706"),
    ("Plumbing", "#0369A1"),
    ("Sanitaryware", "#0284C7"),
    ("Appliances", "#334155"),
    ("Hardware", "#4B5563"),
    ("Glass & Glazing", "#0E7490"),
    ("Ceiling & Light", "#A16207"),
    ("Paint & Polish", "#BE123C"),
    ("Artwork", "#6D28D9"),
    ("Decor / Signage", "#9333EA"),
    ("Outdoor FF&E", "#15803D"),
    ("Civil", "#57534E"),
]

IMAGE_TYPES = {"image/png", "image/jpeg", "image/webp"}
MAX_MEDIA_PER_ITEM = 12
MAX_SCRAPE_BYTES = 1_500_000  # 1.5 MB HTML cap for URL metadata extraction
STATUS_TASK_TO_FFE = {
    "todo": "Pending",
    "in_progress": "In Progress",
    "review": "Selection Req.",
    "done": "Completed",
}
STATUS_FFE_TO_TASK_LANE = {
    "Selection Req.": "todo",
    "Pending": "todo",
    "Approved": "todo",
    "To Order": "todo",
    "Ordered": "in_progress",
    "In Production": "in_progress",
    "In Progress": "in_progress",
    "Delivered": "in_progress",
    "Completed": "done",
    "On Hold": "review",
}

DEFAULT_SETTINGS = {
    "revision_code": "Rev A",
    "issue_date": None,
    "general_notes": (
        "All dimensions, finishes, and shade samples to be verified on site prior to final fabrication "
        "or procurement. Items marked Selection Req. require client sign-off before ordering."
    ),
    "client_portal_enabled": True,
    "client_show_cost": False,
    "client_show_vendor": True,
    "client_show_remarks": True,
    "client_show_dimensions": True,
    "client_show_site_work": True,
    "client_show_tasks": True,
    "client_show_sub_items": True,
}


# ============================================================
# Pydantic models
# ============================================================
class PartyIn(FiniteModel):
    vendor_id: Optional[str] = Field(default=None, max_length=60)
    name: str = Field(min_length=1, max_length=120)
    role: Literal["agency", "vendor", "consultant", "internal"] = "agency"


class AreaIn(FiniteModel):
    name: str = Field(min_length=1, max_length=120)
    code: Optional[str] = Field(default=None, max_length=12)
    parent_area_id: Optional[str] = Field(default=None, max_length=60)
    area_sqft: Optional[float] = Field(default=None, ge=0, le=10_000_000)
    notes: Optional[str] = Field(default=None, max_length=500)
    sort_order: Optional[int] = None


class AreaUpdate(FiniteModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=120)
    code: Optional[str] = Field(default=None, max_length=12)
    parent_area_id: Optional[str] = Field(default=None, max_length=60)
    area_sqft: Optional[float] = Field(default=None, ge=0, le=10_000_000)
    notes: Optional[str] = Field(default=None, max_length=500)
    sort_order: Optional[int] = None


class CategoryIn(FiniteModel):
    name: str = Field(min_length=1, max_length=80)
    color: Optional[str] = Field(default="#76705E", max_length=16)


class ItemIn(FiniteModel):
    area_id: str = Field(min_length=1, max_length=60)
    parent_item_id: Optional[str] = Field(default=None, max_length=60)
    code: Optional[str] = Field(default=None, max_length=32)
    item_type: Literal["product", "site_work", "swatch"] = "product"
    title: str = Field(min_length=1, max_length=200)
    description: Optional[str] = Field(default=None, max_length=1500)
    category_id: Optional[str] = Field(default=None, max_length=60)
    category_name: Optional[str] = Field(default=None, max_length=80)
    drawing_ref: Optional[str] = Field(default=None, max_length=80)
    quantity: Optional[float] = Field(default=1, ge=0, le=10_000_000)
    unit: Optional[str] = Field(default="Nos", max_length=24)
    brand: Optional[str] = Field(default=None, max_length=120)
    model_sku: Optional[str] = Field(default=None, max_length=100)
    color: Optional[str] = Field(default=None, max_length=100)
    material: Optional[str] = Field(default=None, max_length=160)
    finish: Optional[str] = Field(default=None, max_length=160)
    dim_length: Optional[str] = Field(default=None, max_length=32)
    dim_width: Optional[str] = Field(default=None, max_length=32)
    dim_height: Optional[str] = Field(default=None, max_length=32)
    dim_depth: Optional[str] = Field(default=None, max_length=32)
    dim_unit: Literal["in", "mm", "cm", "ft"] = "in"
    lead_time: Optional[str] = Field(default=None, max_length=60)
    target_date: Optional[str] = Field(default=None, max_length=20)
    status: str = Field(default="Pending", max_length=40)
    priority: Literal["low", "medium", "high", "urgent"] = "medium"
    assignee_id: Optional[str] = Field(default=None, max_length=60)
    assignee_name: Optional[str] = Field(default=None, max_length=120)
    parties: List[PartyIn] = Field(default_factory=list, max_length=20)
    product_url: Optional[str] = Field(default=None, max_length=2048)
    external_image_url: Optional[str] = Field(default=None, max_length=2048)
    source_library_product_id: Optional[str] = Field(default=None, max_length=60)
    remarks: Optional[str] = Field(default=None, max_length=1000)
    internal_notes: Optional[str] = Field(default=None, max_length=2000)
    trade_cost: Optional[float] = Field(default=None, ge=0, le=1_000_000_000)
    gst_pct: Optional[float] = Field(default=18, ge=0, le=100)
    retail_cost: Optional[float] = Field(default=None, ge=0, le=1_000_000_000)
    is_client_visible: bool = True
    save_to_library: bool = False
    sort_order: Optional[int] = None

    @field_validator("product_url", "external_image_url")
    @classmethod
    def _val_url(cls, v):
        return external_http_url(v) if v else None

    @field_validator("target_date")
    @classmethod
    def _val_date(cls, v):
        if not v:
            return None
        return _date.fromisoformat(v.strip()[:10]).isoformat()


class ItemUpdate(FiniteModel):
    area_id: Optional[str] = Field(default=None, max_length=60)
    parent_item_id: Optional[str] = Field(default=None, max_length=60)
    code: Optional[str] = Field(default=None, max_length=32)
    item_type: Optional[Literal["product", "site_work", "swatch"]] = None
    title: Optional[str] = Field(default=None, min_length=1, max_length=200)
    description: Optional[str] = Field(default=None, max_length=1500)
    category_id: Optional[str] = Field(default=None, max_length=60)
    category_name: Optional[str] = Field(default=None, max_length=80)
    drawing_ref: Optional[str] = Field(default=None, max_length=80)
    quantity: Optional[float] = Field(default=None, ge=0, le=10_000_000)
    unit: Optional[str] = Field(default=None, max_length=24)
    brand: Optional[str] = Field(default=None, max_length=120)
    model_sku: Optional[str] = Field(default=None, max_length=100)
    color: Optional[str] = Field(default=None, max_length=100)
    material: Optional[str] = Field(default=None, max_length=160)
    finish: Optional[str] = Field(default=None, max_length=160)
    dim_length: Optional[str] = Field(default=None, max_length=32)
    dim_width: Optional[str] = Field(default=None, max_length=32)
    dim_height: Optional[str] = Field(default=None, max_length=32)
    dim_depth: Optional[str] = Field(default=None, max_length=32)
    dim_unit: Optional[Literal["in", "mm", "cm", "ft"]] = None
    lead_time: Optional[str] = Field(default=None, max_length=60)
    target_date: Optional[str] = Field(default=None, max_length=20)
    status: Optional[str] = Field(default=None, max_length=40)
    priority: Optional[Literal["low", "medium", "high", "urgent"]] = None
    assignee_id: Optional[str] = Field(default=None, max_length=60)
    assignee_name: Optional[str] = Field(default=None, max_length=120)
    parties: Optional[List[PartyIn]] = Field(default=None, max_length=20)
    product_url: Optional[str] = Field(default=None, max_length=2048)
    remarks: Optional[str] = Field(default=None, max_length=1000)
    internal_notes: Optional[str] = Field(default=None, max_length=2000)
    trade_cost: Optional[float] = Field(default=None, ge=0, le=1_000_000_000)
    gst_pct: Optional[float] = Field(default=None, ge=0, le=100)
    retail_cost: Optional[float] = Field(default=None, ge=0, le=1_000_000_000)
    is_client_visible: Optional[bool] = None
    sort_order: Optional[int] = None
    sync_to_task: bool = False

    @field_validator("product_url")
    @classmethod
    def _val_url(cls, v):
        return external_http_url(v) if v else None

    @field_validator("target_date")
    @classmethod
    def _val_date(cls, v):
        if not v:
            return None
        return _date.fromisoformat(v.strip()[:10]).isoformat()


class ExternalMediaIn(FiniteModel):
    url: str = Field(min_length=4, max_length=2048)
    kind: Literal["image", "swatch"] = "image"
    caption: Optional[str] = Field(default=None, max_length=160)
    set_primary: bool = True

    @field_validator("url")
    @classmethod
    def _val_url(cls, v):
        return external_http_url(v)


class ExtractUrlIn(FiniteModel):
    url: str = Field(min_length=4, max_length=2048)

    @field_validator("url")
    @classmethod
    def _val_url(cls, v):
        return external_http_url(v)


class LinkTaskIn(FiniteModel):
    task_id: Optional[str] = Field(default=None, max_length=60)


class CreateTaskFromItemIn(FiniteModel):
    title: Optional[str] = Field(default=None, max_length=200)
    task_type: Literal["employee", "vendor"] = "vendor"
    assignee_id: Optional[str] = Field(default=None, max_length=60)
    assignee_name: Optional[str] = Field(default=None, max_length=120)
    due_date: Optional[str] = Field(default=None, max_length=20)
    priority: Optional[Literal["low", "medium", "high", "urgent", "critical"]] = None
    remarks: Optional[str] = Field(default=None, max_length=1000)


class FromLibraryIn(FiniteModel):
    product_id: str = Field(min_length=1, max_length=60)
    area_id: str = Field(min_length=1, max_length=60)
    parent_item_id: Optional[str] = Field(default=None, max_length=60)
    quantity: float = Field(default=1, ge=0, le=10_000_000)
    remarks: Optional[str] = Field(default=None, max_length=1000)


class SettingsUpdate(FiniteModel):
    revision_code: Optional[str] = Field(default=None, max_length=40)
    issue_date: Optional[str] = Field(default=None, max_length=20)
    general_notes: Optional[str] = Field(default=None, max_length=2000)
    client_portal_enabled: Optional[bool] = None
    client_show_cost: Optional[bool] = None
    client_show_vendor: Optional[bool] = None
    client_show_remarks: Optional[bool] = None
    client_show_dimensions: Optional[bool] = None
    client_show_site_work: Optional[bool] = None
    client_show_tasks: Optional[bool] = None
    client_show_sub_items: Optional[bool] = None


class SeedTemplateIn(FiniteModel):
    template: Literal["oeuvre2_sample", "residential_blank"] = "residential_blank"


# ============================================================
# Helpers
# ============================================================
def _clean(v: Optional[str], limit: int = 200) -> Optional[str]:
    if v is None:
        return None
    s = re.sub(r"\s+", " ", str(v)).strip()
    return s[:limit] or None


def _can_read(user: dict) -> bool:
    return has_any_permission(user, "projects.read", "tasks.read", "vendors.read", "quotations.read", "purchase_orders.read")


def _can_edit(user: dict) -> bool:
    return has_any_permission(user, "projects.update", "tasks.create", "tasks.update", "vendors.update")


def _can_view_cost(user: dict) -> bool:
    return has_any_permission(user, "finance.read", "quotations.read", "purchase_orders.read", "invoices.read")


async def _validate_item_refs(*, parties=None, assignee_id=None, category_id=None, source_library_product_id=None) -> None:
    """Reject cross-tenant or dangling IDs passed inside request bodies."""
    vendor_ids = [p.vendor_id if hasattr(p, "vendor_id") else p.get("vendor_id") for p in (parties or [])]
    vendor_ids = [v for v in vendor_ids if v]
    for vid in vendor_ids:
        await ensure_in_tenant(vendor_id=vid)
    if assignee_id:
        await ensure_in_tenant(assignee_id=assignee_id)
    if category_id:
        cat = await sdb.ffe_categories.find_one({"id": category_id}, {"_id": 0, "id": 1})
        if not cat:
            raise HTTPException(status_code=400, detail="FF&E category not found in this workspace")
    if source_library_product_id:
        prod = await sdb.products.find_one({"id": source_library_product_id}, {"_id": 0, "id": 1})
        if not prod:
            raise HTTPException(status_code=400, detail="Library product not found in this workspace")


async def _check_area_cycle(project_id: str, area_id: str, new_parent_id: Optional[str]) -> None:
    if not new_parent_id:
        return
    if new_parent_id == area_id:
        raise HTTPException(status_code=400, detail="An area cannot be its own parent")
    all_areas = await sdb.ffe_areas.find({"project_id": project_id}, {"_id": 0, "id": 1, "parent_area_id": 1}).to_list(MAX_LIST_ROWS)
    parent_map = {a["id"]: a.get("parent_area_id") for a in all_areas}
    if new_parent_id not in parent_map:
        raise HTTPException(status_code=404, detail="Parent area not found")
    cur = new_parent_id
    visited = {area_id}
    while cur:
        if cur in visited:
            raise HTTPException(status_code=400, detail="Cannot create a circular area hierarchy")
        visited.add(cur)
        cur = parent_map.get(cur)


async def _check_item_cycle(project_id: str, item_id: str, new_parent_id: Optional[str]) -> dict:
    if not new_parent_id:
        return {}
    if new_parent_id == item_id:
        raise HTTPException(status_code=400, detail="An item cannot be its own parent")
    all_items = await sdb.ffe_items.find({"project_id": project_id}, {"_id": 0, "id": 1, "parent_item_id": 1, "area_id": 1}).to_list(MAX_LIST_ROWS)
    by_id = {i["id"]: i for i in all_items}
    parent = by_id.get(new_parent_id)
    if not parent:
        raise HTTPException(status_code=404, detail="Parent item not found")
    cur = new_parent_id
    visited = {item_id}
    while cur:
        if cur in visited:
            raise HTTPException(status_code=400, detail="Cannot create a circular item hierarchy")
        visited.add(cur)
        cur = (by_id.get(cur) or {}).get("parent_item_id")
    return parent


def _area_code_from_name(name: str, existing_codes: set[str]) -> str:
    words = [w for w in re.sub(r"[^A-Za-z0-9\s]", " ", name).split() if w]
    if len(words) >= 2:
        base = (words[0][0] + words[1][0]).upper()
    elif words:
        base = words[0][:2].upper()
    else:
        base = "ZN"
    code = base
    idx = 1
    while code in existing_codes:
        idx += 1
        code = f"{base[:2]}{idx}"
    return code


def _shape_media(item_id: str, media_list: list[dict], portal_token: Optional[str] = None) -> list[dict]:
    out = []
    for m in media_list or []:
        if m.get("external_url"):
            url = m["external_url"]
        elif portal_token:
            url = f"/api/portal/{portal_token}/ffe/media/{item_id}/{m['id']}"
        else:
            url = f"/api/ffe/items/{item_id}/media/{m['id']}"
        out.append({
            "id": m["id"],
            "kind": m.get("kind") or "image",
            "name": m.get("name"),
            "url": url,
            "is_primary": bool(m.get("is_primary")),
            "external": bool(m.get("external_url")),
        })
    return out


def _primary_image(shaped_media: list[dict]) -> Optional[str]:
    if not shaped_media:
        return None
    for m in shaped_media:
        if m.get("is_primary"):
            return m["url"]
    return shaped_media[0]["url"]


def _format_dims(item: dict) -> str:
    parts = []
    for label, key in (("L", "dim_length"), ("W", "dim_width"), ("H", "dim_height"), ("D", "dim_depth")):
        val = (item.get(key) or "").strip() if item.get(key) is not None else ""
        if val:
            parts.append(f"{label} {val}")
    if not parts:
        return ""
    unit = item.get("dim_unit") or "in"
    return " x ".join(parts) + f" {unit}"


def _shape_item(
    item: dict,
    *,
    task_map: dict[str, dict],
    include_cost: bool = True,
    include_internal: bool = True,
    include_vendor: bool = True,
    include_tasks: bool = True,
    client_view: bool = False,
    portal_token: Optional[str] = None,
) -> dict:
    shaped_media = _shape_media(item["id"], item.get("media") or [], portal_token=portal_token)
    out = {
        "id": item["id"],
        "project_id": item["project_id"],
        "area_id": item["area_id"],
        "parent_item_id": item.get("parent_item_id"),
        "code": item.get("code") or "",
        "item_type": item.get("item_type") or "product",
        "title": item.get("title") or "",
        "description": item.get("description") or "",
        "category_id": item.get("category_id"),
        "category_name": item.get("category_name") or "",
        "drawing_ref": item.get("drawing_ref") or "",
        "quantity": item.get("quantity"),
        "unit": item.get("unit") or "Nos",
        "brand": item.get("brand") or "",
        "model_sku": item.get("model_sku") or "",
        "color": item.get("color") or "",
        "material": item.get("material") or "",
        "finish": item.get("finish") or "",
        "dim_length": item.get("dim_length") or "",
        "dim_width": item.get("dim_width") or "",
        "dim_height": item.get("dim_height") or "",
        "dim_depth": item.get("dim_depth") or "",
        "dim_unit": item.get("dim_unit") or "in",
        "dimensions_text": _format_dims(item),
        "lead_time": item.get("lead_time") or "",
        "target_date": item.get("target_date"),
        "status": item.get("status") or "Pending",
        "priority": item.get("priority") or "medium",
        "assignee_id": item.get("assignee_id"),
        "assignee_name": item.get("assignee_name") or "",
        "product_url": item.get("product_url"),
        "source_library_product_id": item.get("source_library_product_id"),
        "linked_po_id": item.get("linked_po_id"),
        "remarks": item.get("remarks") or "",
        "is_client_visible": item.get("is_client_visible", True),
        "sort_order": item.get("sort_order", 0),
        "media": shaped_media,
        "primary_image_url": _primary_image(shaped_media),
        "updated_at": item.get("updated_at"),
        "created_at": item.get("created_at"),
    }
    if include_vendor:
        out["parties"] = item.get("parties") or []
    else:
        out["parties"] = []
    if include_internal:
        out["internal_notes"] = item.get("internal_notes") or ""
    if include_cost:
        qty = float(item.get("quantity") or 0)
        retail = item.get("retail_cost")
        gst = float(item.get("gst_pct") if item.get("gst_pct") is not None else 18)
        out["gst_pct"] = gst
        out["retail_cost"] = retail
        out["extended_retail_cost"] = round(qty * float(retail), 2) if retail is not None else None
        # NEVER expose internal trade_cost to clients
        if not client_view:
            trade = item.get("trade_cost")
            out["trade_cost"] = trade
            out["extended_trade_cost"] = round(qty * float(trade), 2) if trade is not None else None
    if include_tasks and item.get("linked_task_id"):
        t = task_map.get(item["linked_task_id"])
        out["linked_task_id"] = item["linked_task_id"]
        out["linked_task"] = (
            {
                "id": t["id"],
                "title": t.get("title"),
                "status": t.get("status"),
                "status_detail": t.get("status_detail") or t.get("status"),
                "assignee_name": t.get("assignee_name"),
                "due_date": t.get("due_date"),
                "priority": t.get("priority"),
            }
            if t
            else None
        )
    else:
        out["linked_task_id"] = item.get("linked_task_id") if include_tasks else None
        out["linked_task"] = None
    return out


def _zone_status(items: list[dict]) -> str:
    if not items:
        return "Planned"
    statuses = [i.get("status") or "Pending" for i in items]
    if all(s in FFE_DONE_STATUSES for s in statuses):
        return "Completed"
    if any(s in FFE_ONGOING_STATUSES for s in statuses):
        return "In Progress"
    if any(s == "Ordered" for s in statuses):
        return "Partially Ordered"
    if any(s == "Approved" for s in statuses):
        return "Approved"
    if any(s == "Selection Req." for s in statuses):
        return "Selection Req."
    return "Pending"


def _compute_summary(areas: list[dict], items: list[dict]) -> tuple[list[dict], dict]:
    area_item_map: dict[str, list[dict]] = {}
    area_children: dict[str, list[str]] = {}
    for a in areas:
        if a.get("parent_area_id"):
            area_children.setdefault(a["parent_area_id"], []).append(a["id"])
    for it in items:
        area_item_map.setdefault(it["area_id"], []).append(it)

    enriched_areas = []
    for a in areas:
        own_items = area_item_map.get(a["id"], [])
        sub_ids = area_children.get(a["id"], [])
        all_items = list(own_items)
        for sid in sub_ids:
            all_items.extend(area_item_map.get(sid, []))
        agencies = []
        seen_ag = set()
        for it in all_items:
            for p in it.get("parties") or []:
                nm = (p.get("name") or "").strip()
                if nm and nm.lower() not in seen_ag:
                    seen_ag.add(nm.lower())
                    agencies.append(nm)
        done = sum(1 for i in all_items if i.get("status") in FFE_DONE_STATUSES)
        ongoing = sum(1 for i in all_items if i.get("status") in FFE_ONGOING_STATUSES)
        upcoming = len(all_items) - done - ongoing
        selection_req = sum(1 for i in all_items if i.get("status") == "Selection Req.")
        linked_tasks = sum(1 for i in all_items if i.get("linked_task_id"))
        enriched_areas.append({
            **a,
            "item_count": len(all_items),
            "own_item_count": len(own_items),
            "done_count": done,
            "ongoing_count": ongoing,
            "upcoming_count": upcoming,
            "selection_req_count": selection_req,
            "linked_task_count": linked_tasks,
            "progress_pct": round((done / len(all_items)) * 100) if all_items else 0,
            "agencies": agencies,
            "zone_status": _zone_status(all_items),
        })

    top_areas = [a for a in enriched_areas if not a.get("parent_area_id")]
    total = len(items)
    done = sum(1 for i in items if i.get("status") in FFE_DONE_STATUSES)
    ongoing = sum(1 for i in items if i.get("status") in FFE_ONGOING_STATUSES)
    selection_req = sum(1 for i in items if i.get("status") == "Selection Req.")
    to_order = sum(1 for i in items if i.get("status") == "To Order")
    ordered = sum(1 for i in items if i.get("status") == "Ordered")
    pending = sum(1 for i in items if i.get("status") == "Pending")
    approved = sum(1 for i in items if i.get("status") == "Approved")
    on_hold = sum(1 for i in items if i.get("status") == "On Hold")
    linked = sum(1 for i in items if i.get("linked_task_id"))
    no_party = sum(1 for i in items if not (i.get("parties") or []))
    total_sqft = round(sum(float(a.get("area_sqft") or 0) for a in top_areas), 2)
    total_trade = round(
        sum(float(i.get("quantity") or 0) * float(i["trade_cost"]) for i in items if i.get("trade_cost") is not None), 2
    )
    total_retail = round(
        sum(float(i.get("quantity") or 0) * float(i["retail_cost"]) for i in items if i.get("retail_cost") is not None), 2
    )

    summary = {
        "total_zones": len(top_areas),
        "total_areas": len(enriched_areas),
        "total_sqft": total_sqft,
        "total_items": total,
        "done": done,
        "ongoing": ongoing,
        "upcoming": total - done - ongoing,
        "selection_req": selection_req,
        "pending": pending,
        "approved": approved,
        "to_order": to_order,
        "ordered": ordered,
        "on_hold": on_hold,
        "linked_tasks": linked,
        "unassigned_parties": no_party,
        "progress_pct": round((done / total) * 100) if total else 0,
        "total_trade_cost": total_trade,
        "total_retail_cost": total_retail,
    }
    return enriched_areas, summary


async def _ensure_default_categories(org_id: Optional[str]) -> list[dict]:
    cats = await sdb.ffe_categories.find({"is_active": {"$ne": False}}, {"_id": 0}).sort("sort_order", 1).to_list(200)
    if cats:
        return cats
    now = iso_now()
    docs = []
    for idx, (name, color) in enumerate(DEFAULT_FFE_CATEGORIES):
        docs.append({
            "id": new_id("ffec_"),
            "name": name,
            "color": color,
            "is_active": True,
            "sort_order": idx,
            "created_at": now,
        })
    if docs:
        await sdb.ffe_categories.insert_many([dict(d) for d in docs])
    return docs


async def _get_settings(project_id: str) -> dict:
    row = await sdb.ffe_settings.find_one({"project_id": project_id}, {"_id": 0})
    out = dict(DEFAULT_SETTINGS)
    if row:
        out.update({k: v for k, v in row.items() if k in DEFAULT_SETTINGS or k in ("id", "project_id", "updated_at")})
    if not out.get("issue_date"):
        out["issue_date"] = business_today().isoformat()
    out["project_id"] = project_id
    return out


async def _next_item_code(project_id: str, area: dict, parent_item: Optional[dict]) -> str:
    if parent_item and parent_item.get("code"):
        siblings = await sdb.ffe_items.count_documents({"project_id": project_id, "parent_item_id": parent_item["id"]})
        return f"{parent_item['code']}.{siblings + 1}"
    prefix = (area.get("code") or _area_code_from_name(area.get("name", "Item"), set())).upper()
    top_count = await sdb.ffe_items.count_documents({"project_id": project_id, "area_id": area["id"], "parent_item_id": None})
    # Ensure no collision after deletions
    existing = {
        r.get("code")
        async for r in sdb.ffe_items.find({"project_id": project_id}, {"_id": 0, "code": 1})
        if r.get("code")
    }
    n = top_count + 1
    while f"{prefix}-{n:02d}" in existing:
        n += 1
    return f"{prefix}-{n:02d}"


async def _get_item(user: dict, item_id: str) -> dict:
    row = await sdb.ffe_items.find_one({"id": item_id}, {"_id": 0})
    if not row:
        raise HTTPException(status_code=404, detail="FF&E item not found")
    await get_visible_project(user, row["project_id"])
    return row


async def _get_area(user: dict, area_id: str) -> dict:
    row = await sdb.ffe_areas.find_one({"id": area_id}, {"_id": 0})
    if not row:
        raise HTTPException(status_code=404, detail="Area not found")
    await get_visible_project(user, row["project_id"])
    return row


# ============================================================
# SSRF-safe HTML Product Metadata Extractor
# ============================================================
def _assert_public_host(url: str) -> None:
    parsed = urlsplit(url)
    host = parsed.hostname
    if not host:
        raise HTTPException(status_code=400, detail="Invalid URL")
    lower = host.lower().rstrip(".")
    if lower in ("localhost", "localhost.localdomain") or lower.endswith(".local") or lower.endswith(".internal"):
        raise HTTPException(status_code=400, detail="Local or internal URLs are not allowed")
    try:
        infos = socket.getaddrinfo(host, parsed.port or (443 if parsed.scheme == "https" else 80), type=socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise HTTPException(status_code=400, detail="Could not resolve website address") from exc
    if not infos:
        raise HTTPException(status_code=400, detail="Could not resolve website address")
    for info in infos:
        ip_str = info[4][0]
        try:
            ip = ipaddress.ip_address(ip_str)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail="Invalid host address") from exc
        if (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_reserved
            or ip.is_multicast
            or ip.is_unspecified
        ):
            raise HTTPException(status_code=400, detail="Private or internal network URLs are not allowed")


class _MetaParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.meta: dict[str, str] = {}
        self.json_ld: list[str] = []
        self.title_parts: list[str] = []
        self._in_title = False
        self._in_ld = False
        self._ld_buf: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, Optional[str]]]):
        t = tag.lower()
        ad = {k.lower(): (v or "") for k, v in attrs}
        if t == "meta":
            key = (ad.get("property") or ad.get("name") or "").strip().lower()
            val = ad.get("content", "").strip()
            if key and val and key not in self.meta:
                self.meta[key] = _html.unescape(val)
        elif t == "title":
            self._in_title = True
        elif t == "script" and "ld+json" in (ad.get("type") or "").lower():
            self._in_ld = True
            self._ld_buf = []

    def handle_endtag(self, tag: str):
        t = tag.lower()
        if t == "title":
            self._in_title = False
        elif t == "script" and self._in_ld:
            self._in_ld = False
            raw = "".join(self._ld_buf).strip()
            if raw:
                self.json_ld.append(raw)
            self._ld_buf = []

    def handle_data(self, data: str):
        if self._in_title:
            self.title_parts.append(data)
        elif self._in_ld:
            self._ld_buf.append(data)


def _find_product_ld(nodes: Any) -> Optional[dict]:
    if isinstance(nodes, dict):
        t = nodes.get("@type")
        if t == "Product" or (isinstance(t, list) and "Product" in t):
            return nodes
        if isinstance(nodes.get("@graph"), list):
            for child in nodes["@graph"]:
                found = _find_product_ld(child)
                if found:
                    return found
    elif isinstance(nodes, list):
        for child in nodes:
            found = _find_product_ld(child)
            if found:
                return found
    return None


@router.post("/ffe/extract-url")
async def extract_product_url(
    payload: ExtractUrlIn,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    """Fetch a public product page (SSRF-guarded) and extract title, brand, image, description, price."""
    user = await require_user(request, session_token, authorization)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to extract product links")
    target = payload.url
    _assert_public_host(target)

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
        ),
        "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    }
    html_text = ""
    final_url = target
    try:
        async with httpx.AsyncClient(timeout=8.0, follow_redirects=False) as client:
            cur = target
            for _ in range(4):
                try:
                    cur = external_http_url(cur)
                except ValueError as exc:
                    raise HTTPException(status_code=400, detail="Invalid redirect URL") from exc
                _assert_public_host(cur)
                resp = await client.get(cur, headers=headers)
                if resp.status_code in (301, 302, 303, 307, 308) and resp.headers.get("location"):
                    cur = urljoin(cur, resp.headers["location"])
                    continue
                final_url = str(resp.url)
                if resp.status_code >= 400:
                    return {
                        "ok": False,
                        "url": target,
                        "message": f"Website returned status {resp.status_code}. Please fill details manually or upload an image.",
                    }
                raw = resp.content[:MAX_SCRAPE_BYTES]
                html_text = raw.decode(resp.encoding or "utf-8", errors="replace")
                break
    except HTTPException:
        raise
    except Exception:
        return {
            "ok": False,
            "url": target,
            "message": "Could not reach that website right now. Please enter details manually or upload an image.",
        }

    parser = _MetaParser()
    try:
        parser.feed(html_text)
    except Exception:
        pass

    product_ld: Optional[dict] = None
    for blob in parser.json_ld[:10]:
        try:
            parsed_ld = json.loads(blob)
            product_ld = _find_product_ld(parsed_ld)
            if product_ld:
                break
        except Exception:
            continue

    m = parser.meta
    title = (
        (product_ld.get("name") if product_ld else None)
        or m.get("og:title")
        or m.get("twitter:title")
        or _html.unescape("".join(parser.title_parts)).strip()
    )
    description = (
        (product_ld.get("description") if product_ld else None)
        or m.get("og:description")
        or m.get("description")
        or m.get("twitter:description")
    )
    image = None
    if product_ld and product_ld.get("image"):
        img_field = product_ld["image"]
        if isinstance(img_field, list) and img_field:
            image = img_field[0].get("url") if isinstance(img_field[0], dict) else str(img_field[0])
        elif isinstance(img_field, dict):
            image = img_field.get("url")
        elif isinstance(img_field, str):
            image = img_field
    image = image or m.get("og:image") or m.get("og:image:secure_url") or m.get("twitter:image")
    if image:
        image = urljoin(final_url, image.strip())
        try:
            image = external_http_url(image)
        except ValueError:
            image = None

    brand = None
    if product_ld and product_ld.get("brand"):
        b = product_ld["brand"]
        brand = b.get("name") if isinstance(b, dict) else str(b)
    brand = brand or m.get("og:site_name") or urlsplit(final_url).hostname

    sku = str(product_ld.get("sku")) if product_ld and product_ld.get("sku") else None
    material = str(product_ld.get("material")) if product_ld and product_ld.get("material") else None
    color = str(product_ld.get("color")) if product_ld and product_ld.get("color") else None

    price = None
    raw_price = None
    if product_ld and product_ld.get("offers"):
        offers = product_ld["offers"]
        if isinstance(offers, list) and offers:
            offers = offers[0]
        if isinstance(offers, dict):
            raw_price = offers.get("price") or offers.get("lowPrice")
    raw_price = raw_price or m.get("product:price:amount") or m.get("og:price:amount")
    if raw_price is not None:
        cleaned_num = re.sub(r"[^0-9.]", "", str(raw_price))
        try:
            price = float(cleaned_num) if cleaned_num else None
        except ValueError:
            price = None

    return {
        "ok": bool(title or image),
        "url": final_url,
        "title": _clean(title, 200),
        "description": _clean(description, 1000),
        "image_url": image,
        "brand": _clean(brand, 120),
        "model_sku": _clean(sku, 100),
        "material": _clean(material, 160),
        "color": _clean(color, 100),
        "price": price,
    }


# ============================================================
# Categories (isolated FF&E categories)
# ============================================================
@router.get("/ffe/categories")
async def list_categories(
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not _can_read(user):
        raise HTTPException(status_code=403, detail="You do not have permission to view FF&E categories")
    return await _ensure_default_categories(user_org_id(user))


@router.post("/ffe/categories")
async def create_category(
    payload: CategoryIn,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to add FF&E categories")
    await _ensure_default_categories(user_org_id(user))
    name = _clean(payload.name, 80)
    if not name:
        raise HTTPException(status_code=400, detail="Enter a category name")
    existing = await sdb.ffe_categories.find_one(
        {"name": {"$regex": f"^{re.escape(name)}$", "$options": "i"}}, {"_id": 0}
    )
    if existing:
        return existing
    count = await sdb.ffe_categories.count_documents({})
    doc = {
        "id": new_id("ffec_"),
        "name": name,
        "color": _clean(payload.color, 16) or "#76705E",
        "is_active": True,
        "sort_order": count,
        "created_at": iso_now(),
        "created_by": user["user_id"],
    }
    await sdb.ffe_categories.insert_one(dict(doc))
    return doc


# ============================================================
# Main Project Roadmap GET
# ============================================================
@router.get("/ffe/overview")
async def ffe_portfolio_overview(
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    """Portfolio-wide FF&E Schedule readiness across all projects visible to the caller."""
    user = await require_user(request, session_token, authorization)
    if not _can_read(user):
        raise HTTPException(status_code=403, detail="You do not have permission to view FF&E Schedules")
    from core.access_control import merge_query, project_visibility_query
    proj_query = merge_query({"archived": {"$ne": True}}, await project_visibility_query(user))
    projects = await sdb.projects.find(
        proj_query,
        {"_id": 0, "id": 1, "name": 1, "client_name": 1, "stage": 1, "project_type": 1, "site_area_sqft": 1, "share_token": 1},
    ).sort("updated_at", -1).to_list(MAX_LIST_ROWS)
    pids = [p["id"] for p in projects if p.get("id")]
    areas_by_proj: dict[str, list[dict]] = {}
    items_by_proj: dict[str, list[dict]] = {}
    settings_by_proj: dict[str, dict] = {}
    if pids:
        for a in await sdb.ffe_areas.find({"project_id": {"$in": pids}}, {"_id": 0, "id": 1, "project_id": 1, "parent_area_id": 1, "area_sqft": 1}).to_list(MAX_LIST_ROWS):
            areas_by_proj.setdefault(a["project_id"], []).append(a)
        for it in await sdb.ffe_items.find({"project_id": {"$in": pids}}, {"_id": 0, "id": 1, "project_id": 1, "status": 1, "linked_task_id": 1, "updated_at": 1}).to_list(MAX_LIST_ROWS):
            items_by_proj.setdefault(it["project_id"], []).append(it)
        for s in await sdb.ffe_settings.find({"project_id": {"$in": pids}}, {"_id": 0, "project_id": 1, "revision_code": 1, "client_portal_enabled": 1}).to_list(MAX_LIST_ROWS):
            settings_by_proj[s["project_id"]] = s

    rows = []
    totals = {"projects": len(projects), "projects_started": 0, "total_items": 0, "selection_req": 0, "ongoing": 0, "done": 0}
    for p in projects:
        pid = p["id"]
        p_areas = areas_by_proj.get(pid, [])
        p_items = items_by_proj.get(pid, [])
        p_set = settings_by_proj.get(pid, {})
        top_zones = [a for a in p_areas if not a.get("parent_area_id")]
        total_sqft = sum(float(a.get("area_sqft") or 0) for a in p_areas)
        total_items = len(p_items)
        sel_req = sum(1 for i in p_items if i.get("status") == "Selection Req.")
        ongoing = sum(1 for i in p_items if i.get("status") in FFE_ONGOING_STATUSES)
        done = sum(1 for i in p_items if i.get("status") in FFE_DONE_STATUSES)
        linked = sum(1 for i in p_items if i.get("linked_task_id"))
        pct = round((done / total_items) * 100) if total_items else 0
        last_updated = max((i.get("updated_at") or "" for i in p_items), default="")
        if p_areas or p_items:
            totals["projects_started"] += 1
        totals["total_items"] += total_items
        totals["selection_req"] += sel_req
        totals["ongoing"] += ongoing
        totals["done"] += done
        rows.append({
            "project_id": pid,
            "name": p.get("name"),
            "client_name": p.get("client_name"),
            "project_type": p.get("project_type"),
            "stage": p.get("stage"),
            "has_roadmap": bool(p_areas or p_items),
            "zones": len(top_zones),
            "total_sqft": round(total_sqft, 1),
            "total_items": total_items,
            "selection_req": sel_req,
            "ongoing": ongoing,
            "done": done,
            "linked_tasks": linked,
            "progress_pct": pct,
            "revision_code": p_set.get("revision_code") or "Rev A",
            "portal_enabled": p_set.get("client_portal_enabled", True),
            "last_updated": last_updated or None,
        })
    return {"totals": totals, "projects": rows}


@router.get("/projects/{project_id}/ffe")
async def get_project_ffe(
    project_id: str,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    project = await get_visible_project(user, project_id)
    categories = await _ensure_default_categories(user_org_id(user))
    settings = await _get_settings(project_id)

    areas = await sdb.ffe_areas.find({"project_id": project_id}, {"_id": 0}).sort(
        [("sort_order", 1), ("created_at", 1)]
    ).to_list(MAX_LIST_ROWS)
    raw_items = await sdb.ffe_items.find({"project_id": project_id}, {"_id": 0}).sort(
        [("sort_order", 1), ("created_at", 1)]
    ).to_list(MAX_LIST_ROWS)

    task_ids = [i["linked_task_id"] for i in raw_items if i.get("linked_task_id")]
    task_map: dict[str, dict] = {}
    if task_ids:
        for t in await sdb.tasks.find({"id": {"$in": task_ids}}, {"_id": 0}).to_list(MAX_LIST_ROWS):
            task_map[t["id"]] = t

    include_cost = _can_view_cost(user)
    enriched_areas, summary = _compute_summary(areas, raw_items)
    if not include_cost:
        summary.pop("total_trade_cost", None)
        summary.pop("total_retail_cost", None)

    items = [
        _shape_item(it, task_map=task_map, include_cost=include_cost, include_internal=True, include_vendor=True)
        for it in raw_items
    ]

    # Also return lightweight existing project tasks for quick linking (only if user can read tasks)
    project_tasks = []
    if has_permission(user, "tasks.read"):
        project_tasks = await sdb.tasks.find(
            {"project_id": project_id},
            {"_id": 0, "id": 1, "title": 1, "status": 1, "status_detail": 1, "assignee_name": 1, "due_date": 1, "area": 1},
        ).sort("created_at", -1).to_list(300)

    return {
        "project": {
            "id": project["id"],
            "name": project.get("name"),
            "client_name": project.get("client_name"),
            "site_address": project.get("site_address"),
            "site_area_sqft": project.get("site_area_sqft"),
            "stage": project.get("stage"),
            "share_token": project.get("share_token"),
        },
        "areas": enriched_areas,
        "items": items,
        "summary": summary,
        "categories": categories,
        "settings": settings,
        "project_tasks": project_tasks,
        "statuses": FFE_STATUSES,
        "units": FFE_UNITS,
        "can_edit": _can_edit(user),
        "can_view_cost": include_cost,
        "can_create_task": has_permission(user, "tasks.create"),
    }


# ============================================================
# Areas / Sub-Areas CRUD
# ============================================================
@router.post("/projects/{project_id}/ffe/areas")
async def create_area(
    project_id: str,
    payload: AreaIn,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    await get_visible_project(user, project_id)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to manage FF&E areas")
    name = _clean(payload.name, 120)
    if not name:
        raise HTTPException(status_code=400, detail="Enter an area name")
    if payload.parent_area_id:
        parent = await sdb.ffe_areas.find_one({"id": payload.parent_area_id, "project_id": project_id}, {"_id": 0})
        if not parent:
            raise HTTPException(status_code=404, detail="Parent area not found")

    existing = await sdb.ffe_areas.find({"project_id": project_id}, {"_id": 0, "code": 1}).to_list(MAX_LIST_ROWS)
    existing_codes = {(r.get("code") or "").upper() for r in existing if r.get("code")}
    code = (_clean(payload.code, 12) or _area_code_from_name(name, existing_codes)).upper()
    now = iso_now()
    doc = {
        "id": new_id("ffea_"),
        "project_id": project_id,
        "parent_area_id": payload.parent_area_id or None,
        "code": code,
        "name": name,
        "area_sqft": payload.area_sqft,
        "notes": _clean(payload.notes, 500),
        "sort_order": payload.sort_order if payload.sort_order is not None else len(existing),
        "created_at": now,
        "updated_at": now,
        "created_by": user["user_id"],
    }
    await sdb.ffe_areas.insert_one(dict(doc))
    await audit(user, "ffe.area.create", target=doc["id"], target_type="ffe_area", meta={"project_id": project_id, "name": name})
    return doc


@router.patch("/ffe/areas/{area_id}")
async def update_area(
    area_id: str,
    payload: AreaUpdate,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to edit FF&E areas")
    area = await _get_area(user, area_id)
    changes = payload.model_dump(exclude_unset=True)
    if "parent_area_id" in changes:
        await _check_area_cycle(area["project_id"], area_id, changes["parent_area_id"] or None)
    if "name" in changes:
        changes["name"] = _clean(changes["name"], 120) or area["name"]
    if "code" in changes and changes["code"]:
        changes["code"] = _clean(changes["code"], 12).upper()
    if "notes" in changes:
        changes["notes"] = _clean(changes["notes"], 500)
    changes["updated_at"] = iso_now()
    await sdb.ffe_areas.update_one({"id": area_id}, {"$set": changes})
    return await sdb.ffe_areas.find_one({"id": area_id}, {"_id": 0})


@router.delete("/ffe/areas/{area_id}")
async def delete_area(
    area_id: str,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to delete FF&E areas")
    area = await _get_area(user, area_id)
    sub_areas = await sdb.ffe_areas.find({"parent_area_id": area_id}, {"_id": 0, "id": 1}).to_list(200)
    area_ids = [area_id] + [s["id"] for s in sub_areas]
    items = await sdb.ffe_items.find({"area_id": {"$in": area_ids}}, {"_id": 0, "id": 1, "media": 1}).to_list(MAX_LIST_ROWS)
    for it in items:
        for m in it.get("media") or []:
            if m.get("storage_key"):
                remove_upload(m["storage_key"])
    await sdb.ffe_items.delete_many({"area_id": {"$in": area_ids}})
    await sdb.ffe_areas.delete_many({"id": {"$in": area_ids}})
    # Clean dangling FF&E back-references on Tasks without touching the Tasks themselves
    deleted_item_ids = [it["id"] for it in items]
    if deleted_item_ids:
        await sdb.tasks.update_many(
            {"ffe_item_id": {"$in": deleted_item_ids}},
            {"$unset": {"ffe_item_id": "", "ffe_item_code": ""}},
        )
    await audit(user, "ffe.area.delete", target=area_id, target_type="ffe_area", meta={"project_id": area["project_id"], "name": area["name"]})
    return {"ok": True}


# ============================================================
# Items & Sub-Items CRUD
# ============================================================
@router.post("/projects/{project_id}/ffe/items")
async def create_item(
    project_id: str,
    payload: ItemIn,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    await get_visible_project(user, project_id)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to add FF&E items")
    area = await sdb.ffe_areas.find_one({"id": payload.area_id, "project_id": project_id}, {"_id": 0})
    if not area:
        raise HTTPException(status_code=404, detail="Selected area not found")

    parent_item = None
    target_area_id = payload.area_id
    if payload.parent_item_id:
        parent_item = await sdb.ffe_items.find_one({"id": payload.parent_item_id, "project_id": project_id}, {"_id": 0})
        if not parent_item:
            raise HTTPException(status_code=404, detail="Parent item not found")
        target_area_id = parent_item["area_id"]
        area = await sdb.ffe_areas.find_one({"id": target_area_id, "project_id": project_id}, {"_id": 0}) or area

    await _validate_item_refs(
        parties=payload.parties,
        assignee_id=payload.assignee_id,
        category_id=payload.category_id,
        source_library_product_id=payload.source_library_product_id,
    )
    can_cost = _can_view_cost(user)

    code = _clean(payload.code, 32) or await _next_item_code(project_id, area, parent_item)
    cat_name = _clean(payload.category_name, 80)
    if payload.category_id and not cat_name:
        cat = await sdb.ffe_categories.find_one({"id": payload.category_id}, {"_id": 0, "name": 1})
        cat_name = (cat or {}).get("name")

    media = []
    if payload.external_image_url:
        media.append({
            "id": new_id("ffem_"),
            "kind": "swatch" if payload.item_type == "swatch" else "image",
            "name": "Reference image",
            "external_url": payload.external_image_url,
            "is_primary": True,
            "uploaded_at": iso_now(),
        })

    sibling_count = await sdb.ffe_items.count_documents(
        {"project_id": project_id, "area_id": target_area_id, "parent_item_id": payload.parent_item_id or None}
    )
    now = iso_now()
    status = _clean(payload.status, 40) or "Pending"
    doc = {
        "id": new_id("ffei_"),
        "project_id": project_id,
        "area_id": target_area_id,
        "parent_item_id": payload.parent_item_id or None,
        "code": code,
        "item_type": payload.item_type,
        "title": _clean(payload.title, 200),
        "description": (payload.description or "").strip()[:1500] or None,
        "category_id": payload.category_id or None,
        "category_name": cat_name,
        "drawing_ref": _clean(payload.drawing_ref, 80),
        "quantity": payload.quantity if payload.quantity is not None else 1,
        "unit": _clean(payload.unit, 24) or "Nos",
        "brand": _clean(payload.brand, 120),
        "model_sku": _clean(payload.model_sku, 100),
        "color": _clean(payload.color, 100),
        "material": _clean(payload.material, 160),
        "finish": _clean(payload.finish, 160),
        "dim_length": _clean(payload.dim_length, 32),
        "dim_width": _clean(payload.dim_width, 32),
        "dim_height": _clean(payload.dim_height, 32),
        "dim_depth": _clean(payload.dim_depth, 32),
        "dim_unit": payload.dim_unit,
        "lead_time": _clean(payload.lead_time, 60),
        "target_date": payload.target_date,
        "status": status,
        "priority": payload.priority,
        "assignee_id": payload.assignee_id or None,
        "assignee_name": _clean(payload.assignee_name, 120),
        "parties": [p.model_dump() for p in payload.parties],
        "product_url": payload.product_url,
        "source_library_product_id": payload.source_library_product_id or None,
        "linked_task_id": None,
        "linked_po_id": None,
        "remarks": (payload.remarks or "").strip()[:1000] or None,
        "internal_notes": (payload.internal_notes or "").strip()[:2000] or None,
        "trade_cost": payload.trade_cost if can_cost else None,
        "gst_pct": (payload.gst_pct if payload.gst_pct is not None else 18) if can_cost else 18,
        "retail_cost": payload.retail_cost if can_cost else None,
        "is_client_visible": payload.is_client_visible,
        "media": media,
        "sort_order": payload.sort_order if payload.sort_order is not None else sibling_count,
        "created_at": now,
        "updated_at": now,
        "created_by": user["user_id"],
        "created_by_name": user.get("name"),
    }
    await sdb.ffe_items.insert_one(dict(doc))

    if payload.save_to_library:
        await _save_item_to_library_internal(doc, user)

    await audit(user, "ffe.item.create", target=doc["id"], target_type="ffe_item",
                meta={"project_id": project_id, "code": code, "title": doc["title"]})
    return _shape_item(doc, task_map={}, include_cost=_can_view_cost(user))


@router.patch("/ffe/items/{item_id}")
async def update_item(
    item_id: str,
    payload: ItemUpdate,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to edit FF&E items")
    row = await _get_item(user, item_id)
    changes = payload.model_dump(exclude_unset=True)
    sync_to_task = bool(changes.pop("sync_to_task", False))

    if "area_id" in changes and changes["area_id"]:
        area = await sdb.ffe_areas.find_one({"id": changes["area_id"], "project_id": row["project_id"]}, {"_id": 0})
        if not area:
            raise HTTPException(status_code=404, detail="Target area not found")
    if "parent_item_id" in changes:
        parent = await _check_item_cycle(row["project_id"], item_id, changes["parent_item_id"] or None)
        if parent and parent.get("area_id"):
            changes["area_id"] = parent["area_id"]
    if not _can_view_cost(user):
        for secret_field in ("trade_cost", "gst_pct", "retail_cost"):
            changes.pop(secret_field, None)
    await _validate_item_refs(
        parties=changes.get("parties"),
        assignee_id=changes.get("assignee_id"),
        category_id=changes.get("category_id"),
    )
    if "category_id" in changes and changes["category_id"] and "category_name" not in changes:
        cat = await sdb.ffe_categories.find_one({"id": changes["category_id"]}, {"_id": 0, "name": 1})
        if cat:
            changes["category_name"] = cat["name"]
    if "parties" in changes and changes["parties"] is not None:
        changes["parties"] = [p if isinstance(p, dict) else p.model_dump() for p in changes["parties"]]
    for k, limit in (("title", 200), ("code", 32), ("brand", 120), ("model_sku", 100), ("color", 100),
                     ("material", 160), ("finish", 160), ("lead_time", 60), ("drawing_ref", 80),
                     ("unit", 24), ("assignee_name", 120), ("category_name", 80), ("status", 40)):
        if k in changes and isinstance(changes[k], str):
            changes[k] = _clean(changes[k], limit)

    changes["updated_at"] = iso_now()
    await sdb.ffe_items.update_one({"id": item_id}, {"$set": changes})
    updated = await sdb.ffe_items.find_one({"id": item_id}, {"_id": 0})

    # Optional sync to linked ERP Task (requires tasks.update permission + writes task timeline)
    task_map: dict[str, dict] = {}
    if updated.get("linked_task_id"):
        if sync_to_task and has_permission(user, "tasks.update"):
            t_set = {"updated_at": iso_now(), "updated_by": user["user_id"]}
            events = []
            if "status" in changes and changes["status"] in STATUS_FFE_TO_TASK_LANE:
                t_set["status"] = STATUS_FFE_TO_TASK_LANE[changes["status"]]
                if changes["status"] == "Completed":
                    t_set["status_detail"] = "Completed"
                elif changes["status"] == "Selection Req.":
                    t_set["status_detail"] = "Selection Required"
                elif changes["status"] == "On Hold":
                    t_set["status_detail"] = "On Hold"
                elif changes["status"] in ("In Progress", "In Production"):
                    t_set["status_detail"] = "In Progress"
                elif changes["status"] == "Ordered":
                    t_set["status_detail"] = "Ordered"
                events.append({
                    "id": new_id("evt_"),
                    "event": "status_changed",
                    "details": f"Synced from FF&E item {updated.get('code')}: {changes['status']}",
                    "actor": user["user_id"],
                    "actor_name": user.get("name"),
                    "at": iso_now(),
                })
            if "remarks" in changes:
                t_set["remarks"] = changes["remarks"]
            t_op = {"$set": t_set}
            if events:
                t_op["$push"] = {"timeline": {"$each": events}}
            await sdb.tasks.update_one({"id": updated["linked_task_id"]}, t_op)
        t = await sdb.tasks.find_one({"id": updated["linked_task_id"]}, {"_id": 0})
        if t:
            task_map[t["id"]] = t

    await audit(user, "ffe.item.update", target=item_id, target_type="ffe_item",
                meta={"project_id": row["project_id"], "fields": sorted(k for k in changes if k != "updated_at")})
    return _shape_item(updated, task_map=task_map, include_cost=_can_view_cost(user))


@router.delete("/ffe/items/{item_id}")
async def delete_item(
    item_id: str,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to delete FF&E items")
    row = await _get_item(user, item_id)
    # Cascade delete descendants (BFS)
    all_items = await sdb.ffe_items.find({"project_id": row["project_id"]}, {"_id": 0, "id": 1, "parent_item_id": 1, "media": 1}).to_list(MAX_LIST_ROWS)
    to_delete = {item_id}
    changed = True
    while changed:
        changed = False
        for it in all_items:
            if it.get("parent_item_id") in to_delete and it["id"] not in to_delete:
                to_delete.add(it["id"])
                changed = True
    for it in all_items:
        if it["id"] in to_delete:
            for m in it.get("media") or []:
                if m.get("storage_key"):
                    remove_upload(m["storage_key"])
    await sdb.ffe_items.delete_many({"id": {"$in": list(to_delete)}})
    await sdb.tasks.update_many(
        {"ffe_item_id": {"$in": list(to_delete)}},
        {"$unset": {"ffe_item_id": "", "ffe_item_code": ""}},
    )
    await audit(user, "ffe.item.delete", target=item_id, target_type="ffe_item",
                meta={"project_id": row["project_id"], "title": row.get("title"), "count": len(to_delete)})
    return {"ok": True, "deleted": len(to_delete)}


@router.post("/ffe/items/{item_id}/duplicate")
async def duplicate_item(
    item_id: str,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to duplicate FF&E items")
    row = await _get_item(user, item_id)
    area = await sdb.ffe_areas.find_one({"id": row["area_id"]}, {"_id": 0}) or {"id": row["area_id"], "code": "IT"}
    parent = await sdb.ffe_items.find_one({"id": row["parent_item_id"]}, {"_id": 0}) if row.get("parent_item_id") else None
    code = await _next_item_code(row["project_id"], area, parent)
    now = iso_now()
    copy_doc = {
        k: v for k, v in row.items()
        if k not in ("id", "code", "linked_task_id", "linked_po_id", "media", "created_at", "updated_at")
    }
    copy_doc.update({
        "id": new_id("ffei_"),
        "code": code,
        "title": f"{row.get('title')} (copy)"[:200],
        "linked_task_id": None,
        "linked_po_id": None,
        "media": [m for m in (row.get("media") or []) if m.get("external_url")],
        "created_at": now,
        "updated_at": now,
        "created_by": user["user_id"],
        "created_by_name": user.get("name"),
    })
    await sdb.ffe_items.insert_one(dict(copy_doc))
    return _shape_item(copy_doc, task_map={}, include_cost=_can_view_cost(user))


# ============================================================
# Tasks Sync & Conversion
# ============================================================
@router.post("/ffe/items/{item_id}/create-task")
async def create_task_from_item(
    item_id: str,
    payload: CreateTaskFromItemIn,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    """Create an ERP task linked to this FF&E item (does not modify Task categories)."""
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "tasks.create"):
        raise HTTPException(status_code=403, detail="Missing permission: tasks.create")
    item = await _get_item(user, item_id)
    if item.get("linked_task_id"):
        existing_task = await sdb.tasks.find_one({"id": item["linked_task_id"]}, {"_id": 0, "id": 1})
        if existing_task:
            raise HTTPException(status_code=409, detail="This item is already linked to a task. Unlink it first.")
    project = await get_visible_project(user, item["project_id"])
    if payload.assignee_id:
        await ensure_in_tenant(assignee_id=payload.assignee_id)
    area = await sdb.ffe_areas.find_one({"id": item["area_id"]}, {"_id": 0})

    # Resolve primary vendor & assignee cleanly
    primary_vendor = next((p for p in (item.get("parties") or []) if p.get("vendor_id")), None)
    vendor_id = primary_vendor["vendor_id"] if primary_vendor else None
    vendor_contact = None
    vendor_name = None
    if vendor_id:
        await ensure_in_tenant(vendor_id=vendor_id)
        v = await sdb.vendors_acc.find_one({"id": vendor_id}, {"_id": 0})
        if v:
            vendor_name = v.get("name")
            vendor_contact = {
                "vendor_name": v.get("name") or "",
                "contact_person": v.get("contact_person") or "",
                "phone": v.get("phone") or "",
                "email": v.get("email") or "",
                "whatsapp": "",
                "company_name": v.get("company") or "",
                "address": v.get("address") or "",
            }
    elif item.get("parties"):
        vendor_name = item["parties"][0].get("name")
        vendor_contact = {"vendor_name": vendor_name or ""}

    title = _clean(payload.title, 200) or f"{item.get('code')} {item.get('title')}".strip()[:200]
    status_lane = STATUS_FFE_TO_TASK_LANE.get(item.get("status") or "Pending", "todo")
    status_detail_map = {
        "Selection Req.": "Selection Required",
        "Pending": "Pending",
        "Approved": "Pending",
        "To Order": "Pending",
        "Ordered": "Ordered",
        "In Production": "In Progress",
        "In Progress": "In Progress",
        "Delivered": "Inspection Pending",
        "Completed": "Completed",
        "On Hold": "On Hold",
    }
    now = iso_now()
    task_doc = {
        "id": new_id("tsk_"),
        "title": title,
        "description": item.get("description") or f"Created from FF&E Schedule item {item.get('code')}",
        "project_id": item["project_id"],
        "project_name": project.get("name"),
        "task_type": payload.task_type,
        "area": (area or {}).get("name"),
        "category": item.get("category_name"),
        "item_description": "; ".join(
            x for x in (item.get("brand"), item.get("material"), item.get("finish"), _format_dims(item)) if x
        ) or item.get("title"),
        "quantity": item.get("quantity"),
        "priority": payload.priority or item.get("priority") or "medium",
        "status": status_lane,
        "status_detail": status_detail_map.get(item.get("status"), "Pending"),
        "remarks": payload.remarks or item.get("remarks"),
        "reference_links": [item["product_url"]] if item.get("product_url") else [],
        "attachments": [],
        "assignee_id": payload.assignee_id or item.get("assignee_id") or user["user_id"],
        "assignee_name": _clean(payload.assignee_name, 120) or item.get("assignee_name") or user.get("name"),
        "assignees": [],
        "vendor_id": vendor_id,
        "vendor_name": vendor_name,
        "vendor_contact": vendor_contact,
        "due_date": payload.due_date or item.get("target_date"),
        "follow_ups": [],
        "ffe_item_id": item["id"],
        "ffe_item_code": item.get("code"),
        "created_at": now,
        "updated_at": now,
        "created_by": user["user_id"],
        "created_by_name": user.get("name"),
        "assigned_by": user["user_id"],
        "assigned_by_name": user.get("name"),
        "timeline": [{
            "id": new_id("evt_"),
            "event": "created",
            "details": f"Created from FF&E Schedule item {item.get('code')} ({item.get('title')})",
            "actor": user["user_id"],
            "actor_name": user.get("name"),
            "at": now,
        }],
    }
    await sdb.tasks.insert_one(dict(task_doc))
    await sdb.ffe_items.update_one({"id": item["id"]}, {"$set": {"linked_task_id": task_doc["id"], "updated_at": now}})
    await audit(user, "ffe.item.create_task", target=item["id"], target_type="ffe_item",
                meta={"project_id": item["project_id"], "task_id": task_doc["id"]})
    return {
        "ok": True,
        "task": {
            "id": task_doc["id"],
            "title": task_doc["title"],
            "status": task_doc["status"],
            "status_detail": task_doc["status_detail"],
            "assignee_name": task_doc["assignee_name"],
            "due_date": task_doc["due_date"],
        },
    }


@router.post("/ffe/items/{item_id}/link-task")
async def link_existing_task(
    item_id: str,
    payload: LinkTaskIn,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to link tasks")
    item = await _get_item(user, item_id)
    if not payload.task_id:
        await sdb.ffe_items.update_one({"id": item_id}, {"$set": {"linked_task_id": None, "updated_at": iso_now()}})
        return {"ok": True, "linked_task_id": None, "linked_task": None}

    task = await get_visible_task(user, payload.task_id)
    if task.get("project_id") != item["project_id"]:
        raise HTTPException(status_code=400, detail="That task belongs to a different project")
    await sdb.ffe_items.update_one({"id": item_id}, {"$set": {"linked_task_id": task["id"], "updated_at": iso_now()}})
    await sdb.tasks.update_one({"id": task["id"]}, {"$set": {"ffe_item_id": item_id, "ffe_item_code": item.get("code")}})
    return {
        "ok": True,
        "linked_task_id": task["id"],
        "linked_task": {
            "id": task["id"],
            "title": task.get("title"),
            "status": task.get("status"),
            "status_detail": task.get("status_detail") or task.get("status"),
            "assignee_name": task.get("assignee_name"),
            "due_date": task.get("due_date"),
        },
    }


# ============================================================
# Media Upload, External Image URL, & Auth-Gated Serving
# ============================================================
@router.post("/ffe/items/{item_id}/media")
async def upload_item_media(
    item_id: str,
    request: Request,
    kind: str = Form("image"),
    caption: Optional[str] = Form(None),
    set_primary: bool = Form(True),
    upload: UploadFile = File(...),
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to upload images")
    if kind not in ("image", "swatch"):
        raise HTTPException(status_code=400, detail="kind must be image or swatch")
    item = await _get_item(user, item_id)
    media = list(item.get("media") or [])
    if len(media) >= MAX_MEDIA_PER_ITEM:
        raise HTTPException(status_code=409, detail=f"Up to {MAX_MEDIA_PER_ITEM} images per item")

    org_id = user_org_id(user)
    try:
        stored = await save_upload(upload, org_id, await tenant_storage_quota_bytes(org_id))
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=503, detail="File storage is unavailable") from exc
    if stored["content_type"] not in IMAGE_TYPES:
        remove_upload(stored["storage_key"])
        raise HTTPException(status_code=422, detail="Upload PNG, JPG or WebP images only")

    if set_primary or not media:
        for m in media:
            m["is_primary"] = False
    entry = {
        "id": new_id("ffem_"),
        "kind": kind,
        "name": _clean(caption, 160) or stored["original_name"][:160],
        "storage_key": stored["storage_key"],
        "content_type": stored["content_type"],
        "size": stored["size"],
        "sha256": stored["sha256"],
        "is_primary": bool(set_primary or not media),
        "uploaded_at": iso_now(),
        "uploaded_by": user["user_id"],
    }
    media.append(entry)
    await sdb.ffe_items.update_one({"id": item_id}, {"$set": {"media": media, "updated_at": iso_now()}})
    updated = await sdb.ffe_items.find_one({"id": item_id}, {"_id": 0})
    return _shape_item(updated, task_map={}, include_cost=_can_view_cost(user))


@router.post("/ffe/items/{item_id}/media-url")
async def add_external_media_url(
    item_id: str,
    payload: ExternalMediaIn,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to add images")
    item = await _get_item(user, item_id)
    media = list(item.get("media") or [])
    if len(media) >= MAX_MEDIA_PER_ITEM:
        raise HTTPException(status_code=409, detail=f"Up to {MAX_MEDIA_PER_ITEM} images per item")
    if payload.set_primary or not media:
        for m in media:
            m["is_primary"] = False
    media.append({
        "id": new_id("ffem_"),
        "kind": payload.kind,
        "name": _clean(payload.caption, 160) or "Product image",
        "external_url": payload.url,
        "is_primary": bool(payload.set_primary or not media),
        "uploaded_at": iso_now(),
    })
    await sdb.ffe_items.update_one({"id": item_id}, {"$set": {"media": media, "updated_at": iso_now()}})
    updated = await sdb.ffe_items.find_one({"id": item_id}, {"_id": 0})
    return _shape_item(updated, task_map={}, include_cost=_can_view_cost(user))


@router.get("/ffe/items/{item_id}/media/{media_id}")
async def get_item_media(
    item_id: str,
    media_id: str,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    item = await _get_item(user, item_id)
    m = next((x for x in (item.get("media") or []) if x.get("id") == media_id), None)
    if not m or not m.get("storage_key"):
        raise HTTPException(status_code=404, detail="Image not found")
    try:
        path = resolve_storage_key(m["storage_key"])
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Image not found") from exc
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Image file unavailable")
    return FileResponse(
        path,
        media_type=m.get("content_type") or "image/jpeg",
        filename=m.get("name") or "image",
        content_disposition_type="inline",
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )


@router.delete("/ffe/items/{item_id}/media/{media_id}")
async def delete_item_media(
    item_id: str,
    media_id: str,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to delete images")
    item = await _get_item(user, item_id)
    target = next((x for x in (item.get("media") or []) if x.get("id") == media_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="Image not found")
    remaining = [x for x in (item.get("media") or []) if x.get("id") != media_id]
    if remaining and not any(x.get("is_primary") for x in remaining):
        remaining[0]["is_primary"] = True
    await sdb.ffe_items.update_one({"id": item_id}, {"$set": {"media": remaining, "updated_at": iso_now()}})
    if target.get("storage_key"):
        remove_upload(target["storage_key"])
    updated = await sdb.ffe_items.find_one({"id": item_id}, {"_id": 0})
    return _shape_item(updated, task_map={}, include_cost=_can_view_cost(user))


# ============================================================
# Studio Product Library Bridge
# ============================================================
async def _save_item_to_library_internal(item: dict, user: dict) -> dict:
    now = iso_now()
    primary_vendor = next((p for p in (item.get("parties") or []) if p.get("vendor_id")), None)
    specs = []
    for label, val in (
        ("Color", item.get("color")),
        ("Material", item.get("material")),
        ("Lead Time", item.get("lead_time")),
    ):
        if val:
            specs.append({"label": label, "value": str(val)[:200]})
    doc = {
        "id": new_id("prd_"),
        "name": (item.get("title") or "FF&E Item")[:160],
        "brand": item.get("brand"),
        "category": item.get("category_name"),
        "model": item.get("model_sku"),
        "sku": item.get("model_sku") or item.get("code"),
        "finish": item.get("finish"),
        "dimensions": _format_dims(item) or None,
        "unit": (item.get("unit") or "nos").lower()[:20],
        "warranty": None,
        "notes": item.get("remarks") or item.get("description"),
        "product_url": item.get("product_url"),
        "specs": specs,
        "tags": ["FF&E"],
        "default_vendor_id": primary_vendor["vendor_id"] if primary_vendor else None,
        "default_vendor_name": primary_vendor["name"] if primary_vendor else None,
        "preferred": False,
        "status": "active",
        "images": [],
        "datasheets": [],
        "latest_price": (
            {
                "id": new_id("prc_"),
                "price": float(item["trade_cost"]),
                "gst_pct": item.get("gst_pct") or 18,
                "unit": (item.get("unit") or "nos").lower()[:20],
                "vendor_id": primary_vendor["vendor_id"] if primary_vendor else None,
                "vendor_name": primary_vendor["name"] if primary_vendor else None,
                "valid_from": business_today().isoformat(),
                "source": "manual",
            }
            if _can_view_cost(user) and item.get("trade_cost") is not None
            else None
        ),
        "created_at": now,
        "updated_at": now,
        "created_by": user["user_id"],
        "created_by_name": user.get("name"),
    }
    await sdb.products.insert_one(dict(doc))
    await sdb.ffe_items.update_one({"id": item["id"]}, {"$set": {"source_library_product_id": doc["id"]}})
    return doc


@router.post("/ffe/items/{item_id}/save-to-library")
async def save_item_to_library(
    item_id: str,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    if not has_any_permission(user, "quotations.create", "quotations.update", "vendors.update", "projects.update"):
        raise HTTPException(status_code=403, detail="You do not have permission to save items to the Library")
    item = await _get_item(user, item_id)
    prod = await _save_item_to_library_internal(item, user)
    await audit(user, "ffe.item.save_to_library", target=item_id, target_type="ffe_item", meta={"product_id": prod["id"]})
    return {"ok": True, "product_id": prod["id"], "name": prod["name"]}


@router.post("/projects/{project_id}/ffe/items/from-library")
async def import_from_library(
    project_id: str,
    payload: FromLibraryIn,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    await get_visible_project(user, project_id)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to add FF&E items")
    product = await sdb.products.find_one({"id": payload.product_id}, {"_id": 0})
    if not product:
        raise HTTPException(status_code=404, detail="Library product not found")
    area = await sdb.ffe_areas.find_one({"id": payload.area_id, "project_id": project_id}, {"_id": 0})
    if not area:
        raise HTTPException(status_code=404, detail="Area not found")
    target_area_id = payload.area_id
    parent = None
    if payload.parent_item_id:
        parent = await sdb.ffe_items.find_one({"id": payload.parent_item_id, "project_id": project_id}, {"_id": 0})
        if not parent:
            raise HTTPException(status_code=404, detail="Parent item not found")
        target_area_id = parent["area_id"]
        area = await sdb.ffe_areas.find_one({"id": target_area_id, "project_id": project_id}, {"_id": 0}) or area
    code = await _next_item_code(project_id, area, parent)
    latest = product.get("latest_price") or {}
    parties = []
    if product.get("default_vendor_name"):
        parties.append({"vendor_id": product.get("default_vendor_id"), "name": product["default_vendor_name"], "role": "vendor"})
    now = iso_now()
    doc = {
        "id": new_id("ffei_"),
        "project_id": project_id,
        "area_id": target_area_id,
        "parent_item_id": payload.parent_item_id or None,
        "code": code,
        "item_type": "product",
        "title": product.get("name") or "Product",
        "description": product.get("notes") or "; ".join(f"{s['label']}: {s['value']}" for s in (product.get("specs") or []) if s.get("value")),
        "category_id": None,
        "category_name": product.get("category") or "Furniture",
        "drawing_ref": None,
        "quantity": payload.quantity,
        "unit": (product.get("unit") or "Nos").title(),
        "brand": product.get("brand"),
        "model_sku": product.get("model") or product.get("sku"),
        "color": None,
        "material": product.get("dimensions"),
        "finish": product.get("finish"),
        "dim_length": None,
        "dim_width": None,
        "dim_height": None,
        "dim_depth": None,
        "dim_unit": "in",
        "lead_time": None,
        "target_date": None,
        "status": "Selection Req.",
        "priority": "medium",
        "assignee_id": None,
        "assignee_name": user.get("name"),
        "parties": parties,
        "product_url": product.get("product_url"),
        "source_library_product_id": product["id"],
        "linked_task_id": None,
        "linked_po_id": None,
        "remarks": payload.remarks,
        "internal_notes": None,
        "trade_cost": latest.get("price"),
        "gst_pct": latest.get("gst_pct") if latest.get("gst_pct") is not None else 18,
        "retail_cost": None,
        "is_client_visible": True,
        "media": [],
        "sort_order": 999,
        "created_at": now,
        "updated_at": now,
        "created_by": user["user_id"],
        "created_by_name": user.get("name"),
    }
    await sdb.ffe_items.insert_one(dict(doc))
    return _shape_item(doc, task_map={}, include_cost=_can_view_cost(user))


# ============================================================
# Settings & Templates
# ============================================================
@router.patch("/projects/{project_id}/ffe/settings")
async def update_settings(
    project_id: str,
    payload: SettingsUpdate,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    await get_visible_project(user, project_id)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to edit FF&E settings")
    changes = payload.model_dump(exclude_unset=True)
    changes["updated_at"] = iso_now()
    await sdb.ffe_settings.update_one(
        {"project_id": project_id},
        {"$set": changes, "$setOnInsert": {"id": new_id("ffes_"), "project_id": project_id}},
        upsert=True,
    )
    return await _get_settings(project_id)


@router.post("/projects/{project_id}/ffe/seed-template")
async def seed_project_template(
    project_id: str,
    payload: SeedTemplateIn,
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    """Populate a blank project with ready-to-use Residential zones or the D_1101 Oeuvre 2 starter roadmap."""
    user = await require_user(request, session_token, authorization)
    await get_visible_project(user, project_id)
    if not _can_edit(user):
        raise HTTPException(status_code=403, detail="You do not have permission to initialize FF&E roadmap")
    existing = await sdb.ffe_areas.count_documents({"project_id": project_id})
    if existing > 0:
        raise HTTPException(status_code=409, detail="This project already has FF&E areas. Add new ones manually.")

    await _ensure_default_categories(user_org_id(user))
    now = iso_now()
    if payload.template == "residential_blank":
        zones = [
            ("FY", "Foyer", None),
            ("LV", "Living Room", None),
            ("DR", "Drawing & Dining", None),
            ("KW", "Kitchen & Utility", None),
            ("PR", "Pooja Room", None),
            ("MB", "Master Bedroom", None),
            ("KB", "Kids Bedroom", None),
            ("GB", "Guest Bedroom", None),
            ("BT", "Bathrooms", None),
            ("BL", "Balcony / Outdoor", None),
        ]
        docs = [
            {
                "id": new_id("ffea_"), "project_id": project_id, "parent_area_id": None,
                "code": code, "name": name, "area_sqft": sqft, "notes": None,
                "sort_order": i, "created_at": now, "updated_at": now, "created_by": user["user_id"],
            }
            for i, (code, name, sqft) in enumerate(zones)
        ]
        await sdb.ffe_areas.insert_many(docs)
        return {"ok": True, "areas_created": len(docs), "items_created": 0}

    # D_1101 Oeuvre 2 real studio sample roadmap (hierarchical showcase)
    sample = [
        ("KW", "Kitchen, Washyard & Store", None, [
            ("KW-01", "site_work", "Island Stone Work", "Countertop stone cutting, polishing & installation", "Stone Work", 1, "Nos", [("Gordhanbhai", "agency")], "In Progress", "Coordinate with hob cutout", []),
            ("KW-02", "site_work", "Glass Partition", "Kitchen / washyard glass partition framing & glazing", "Glass & Glazing", 1, "Nos", [("Abhishekbhai", "agency")], "Pending", "Check final site measurements", []),
            ("KW-03", "product", "Modular Furniture Fitting", "Kitchen modular carcass, shutters & hardware", "Modular", 1, "Lot", [("Vittazio", "vendor")], "In Progress", "Align with appliance specs", []),
            ("KW-04", "product", "Kitchen Handles & Door Lock", "Cabinet profile handles, door & mortise lock", "Hardware", 1, "Lot", [("DS (Design Saga)", "internal")], "Selection Req.", "Match modular finish", []),
            ("KW-05", "product", "RO Order & Fitting", "Under-sink / wall-mounted RO water purifier", "Appliances", 1, "Nos", [("DS (Design Saga)", "internal")], "To Order", "Check electrical & inlet point", []),
        ]),
        ("FY", "Foyer", None, [
            ("FY-01", "site_work", "Lift Frame & Metal Frame", "Custom MS / SS metal framing around lift opening", "Metalwork", 1, "Lot", [("Keshabhai", "agency")], "In Progress", "Match foyer finish palette", []),
            ("FY-02", "product", "Foyer Console — Material & PU", "Console table fabrication, material selection & PU polish", "Furniture", 1, "Nos", [("Ramubhai", "agency")], "Selection Req.", "Finalize PU shade sample", []),
            ("FY-03", "product", "Name Plate", "Custom entrance name plate design & fabrication", "Decor / Signage", 1, "Nos", [("DS (Design Saga)", "internal")], "Selection Req.", "Approve font & material", []),
        ]),
        ("DP", "Drawing, Dining, Passage, P. Toilet & Pooja", None, [
            ("DP-01", "product", "Passage & Dining Console", "Custom consoles for passage and dining area", "Furniture", 2, "Nos", [("Ramubhai", "agency")], "Pending", "Confirm top stone / PU finish", []),
            ("DP-02", "swatch", "Curtain Selection (Drawing / Dining)", "Sheer & main drapery fabric selection & tracks", "Soft Furnishing", 1, "Lot", [("DS (Design Saga)", "internal")], "Selection Req.", "Verify pelmet depth", []),
            ("DP-03", "product", "Pooja Mandir Unit", "Custom mandir unit & lower storage drawers", "Woodwork", 1, "Nos", [("Ramubhai", "agency"), ("Gordhanbhai", "agency")], "Ordered", "Track marble inlay & delivery", [
                ("DP-03.1", "site_work", "Pooja Stone Application & Inlay", "Marble cladding & brass/stone inlay detailing", "Stone Work", 1, "Lot", [("Gordhanbhai", "agency")], "In Progress", "Verify inlay pattern drawing"),
                ("DP-03.2", "site_work", "Pooja Glass & Metal Door", "Custom glass work & metal door frame fabrication", "Glass & Glazing", 1, "Nos", [("Abhishekbhai", "agency"), ("Keshabhai", "agency")], "In Progress", "Coordinate glass & metal tolerances"),
                ("DP-03.3", "product", "Hanging Brass Bell & Deco Light", "Decorative pooja bell and hanging lighting", "Lighting", 1, "Lot", [("DS (Design Saga)", "internal")], "To Order", "Check ceiling hook point"),
            ]),
        ]),
        ("LV", "Living Room & Attached Toilet", None, [
            ("LV-01", "product", "Carpet Order", "Living area rug procurement per moodboard", "Soft Furnishing", 1, "Nos", [("DS (Design Saga)", "internal")], "To Order", "Confirm dimensions with sofa", []),
            ("LV-02", "site_work", "TV Console & Pelmet Frame", "Living TV unit & curtain pelmet woodwork", "Woodwork", 2, "Nos", [("Ramubhai", "agency")], "In Progress", "Check concealed wire conduit", []),
            ("LV-03", "product", "Living Artwork", "Feature wall artwork", "Artwork", 1, "Nos", [("Reddy", "vendor"), ("DS (Design Saga)", "internal")], "Approved", "Marked ready on site list", []),
        ]),
        ("MB", "Master Bedroom, Bath & Balcony", None, [
            ("MB-01", "product", "King Bed (Master Suite)", "Complete custom master bed assembly & mattress", "Furniture", 1, "Set", [("Ramubhai", "agency"), ("Keshabhai", "agency")], "In Progress", "Coordinate headboard fabric before polish", [
                ("MB-01.1", "site_work", "Bed Body & Storage Base", "Ply carcass, internal drawers & veneer finish", "Woodwork", 1, "Nos", [("Ramubhai", "agency")], "In Progress", "Verify hydraulic hardware"),
                ("MB-01.2", "swatch", "Headboard Upholstery & Fabric", "Cushioned headboard panel & fabric swatch approval", "Soft Furnishing", 1, "Nos", [("DS (Design Saga)", "internal")], "Selection Req.", "Align with curtain palette"),
                ("MB-01.3", "site_work", "Metal Trim & Leg Frame", "MS/Brass PVD base framing", "Metalwork", 1, "Lot", [("Keshabhai", "agency")], "Pending", "Check floor clearance"),
                ("MB-01.4", "product", "Mattress", "Orthopedic king mattress procurement", "Furniture", 1, "Nos", [("DS (Design Saga)", "internal")], "To Order", "72 x 78 in standard"),
            ]),
            ("MB-02", "site_work", "Wardrobe Installation & Dresser", "Master wardrobe & dresser woodwork + dressing mirror", "Woodwork", 1, "Lot", [("Ramubhai", "agency"), ("Abhishekbhai", "agency")], "In Progress", "Verify mirror lighting", []),
            ("MB-03", "site_work", "Marble Fitting & Polish", "Master flooring / feature marble & diamond polish", "Stone Work", 1, "Lot", [("Gordhanbhai", "agency")], "Pending", "Final polish before furniture", []),
            ("MB-04", "product", "Master Bathroom Complete Finishes", "Vanity, mirror, glass cubicle, ceiling, exhaust & plumbing", "Sanitaryware", 1, "Lot", [("Abhishekbhai", "agency"), ("Abhilashbhai", "agency"), ("Harshadbhai", "agency")], "In Progress", "Check glass cubicle slope", []),
            ("MB-05", "product", "Balcony Furniture, Planters & Art", "Weather-resistant outdoor seating, planters & artwork", "Outdoor FF&E", 1, "Lot", [("DS (Design Saga)", "internal"), ("Reddy", "vendor")], "Selection Req.", "Outdoor weather-resistant materials", []),
        ]),
        ("SB", "Shlok Bedroom & Bathroom", None, [
            ("SB-01", "site_work", "TV Unit & TV Light Point", "TV unit carpentry & electrical point", "Woodwork", 1, "Nos", [("Ramubhai", "agency"), ("Harshadbhai", "agency")], "In Progress", "Verify mounting height", []),
            ("SB-02", "product", "Wardrobe & Shelving Fitting", "Modular wardrobe and open shelving installation", "Modular", 1, "Lot", [("Vittazio", "vendor")], "In Progress", "Check internal accessories", []),
            ("SB-03", "product", "Nightstand — Metal & Paint", "Metal frame & paint finish", "Furniture", 2, "Nos", [("Keshabhai", "agency"), ("Satishbhai", "agency")], "Pending", "Approve paint shade", []),
        ]),
        ("GB", "Guest Bedroom", None, [
            ("GB-01", "product", "Sofa Order & Fabric Selection", "Guest room sofa ordered; upholstery fabric pending", "Furniture", 1, "Nos", [("Rohitbhai", "vendor")], "Ordered", "Finalize fabric swatch ASAP", []),
            ("GB-02", "product", "Wardrobe & Handles", "Modular wardrobe & handles", "Modular", 1, "Nos", [("Vittazio", "vendor"), ("DS (Design Saga)", "internal")], "In Progress", "Deliver handles before install", []),
        ]),
        ("RB", "Runi Bedroom & Bathroom", None, [
            ("RB-01", "product", "Wardrobe Installation", "Modular wardrobe system installation", "Modular", 1, "Nos", [("Vittazio", "vendor")], "In Progress", "Check loft alignment", []),
            ("RB-02", "site_work", "Dresser, TV Unit & Leather Panel", "All furniture, paint & leather wall panelling", "Woodwork", 1, "Lot", [("Ramubhai", "agency"), ("Satishbhai", "agency")], "In Progress", "Approve leatherette swatch", []),
            ("RB-03", "product", "Mirror (CNC) & Back Art", "CNC mirror, metal hanging & mirror back art", "Decor / Signage", 1, "Lot", [("Design Art CNC", "vendor"), ("Keshabhai", "agency"), ("Reddy", "vendor")], "Pending", "Coordinate CNC & metal frame", []),
        ]),
    ]

    area_docs = []
    item_docs = []
    for a_idx, (code, name, sqft, rows) in enumerate(sample):
        a_id = new_id("ffea_")
        area_docs.append({
            "id": a_id, "project_id": project_id, "parent_area_id": None,
            "code": code, "name": name, "area_sqft": sqft, "notes": None,
            "sort_order": a_idx, "created_at": now, "updated_at": now, "created_by": user["user_id"],
        })
        for r_idx, (icode, itype, title, desc, cat, qty, unit, parties, status, remarks, subs) in enumerate(rows):
            it_id = new_id("ffei_")
            item_docs.append({
                "id": it_id, "project_id": project_id, "area_id": a_id, "parent_item_id": None,
                "code": icode, "item_type": itype, "title": title, "description": desc,
                "category_id": None, "category_name": cat, "drawing_ref": None,
                "quantity": qty, "unit": unit, "brand": None, "model_sku": None,
                "color": None, "material": None, "finish": None,
                "dim_length": None, "dim_width": None, "dim_height": None, "dim_depth": None, "dim_unit": "in",
                "lead_time": None, "target_date": None, "status": status, "priority": "medium",
                "assignee_id": None, "assignee_name": user.get("name"),
                "parties": [{"vendor_id": None, "name": nm, "role": rl} for nm, rl in parties],
                "product_url": None, "source_library_product_id": None, "linked_task_id": None, "linked_po_id": None,
                "remarks": remarks, "internal_notes": None, "trade_cost": None, "gst_pct": 18, "retail_cost": None,
                "is_client_visible": True, "media": [], "sort_order": r_idx,
                "created_at": now, "updated_at": now, "created_by": user["user_id"], "created_by_name": user.get("name"),
            })
            for s_idx, (scode, stype, stitle, sdesc, scat, sqty, sunit, sparties, sstatus, sremarks) in enumerate(subs):
                item_docs.append({
                    "id": new_id("ffei_"), "project_id": project_id, "area_id": a_id, "parent_item_id": it_id,
                    "code": scode, "item_type": stype, "title": stitle, "description": sdesc,
                    "category_id": None, "category_name": scat, "drawing_ref": None,
                    "quantity": sqty, "unit": sunit, "brand": None, "model_sku": None,
                    "color": None, "material": None, "finish": None,
                    "dim_length": None, "dim_width": None, "dim_height": None, "dim_depth": None, "dim_unit": "in",
                    "lead_time": None, "target_date": None, "status": sstatus, "priority": "medium",
                    "assignee_id": None, "assignee_name": user.get("name"),
                    "parties": [{"vendor_id": None, "name": nm, "role": rl} for nm, rl in sparties],
                    "product_url": None, "source_library_product_id": None, "linked_task_id": None, "linked_po_id": None,
                    "remarks": sremarks, "internal_notes": None, "trade_cost": None, "gst_pct": 18, "retail_cost": None,
                    "is_client_visible": True, "media": [], "sort_order": s_idx,
                    "created_at": now, "updated_at": now, "created_by": user["user_id"], "created_by_name": user.get("name"),
                })

    await sdb.ffe_areas.insert_many(area_docs)
    if item_docs:
        await sdb.ffe_items.insert_many(item_docs)
    return {"ok": True, "areas_created": len(area_docs), "items_created": len(item_docs)}


def _filter_visible_areas(areas: list[dict], items: list[dict]) -> list[dict]:
    """Return only areas that contain items or have a sub-area containing items."""
    by_id = {a["id"]: a for a in areas if a.get("id")}
    keep: set[str] = set()
    for it in items:
        aid = it.get("area_id")
        cur = aid
        seen: set[str] = set()
        while cur and cur not in seen:
            seen.add(cur)
            keep.add(cur)
            parent = (by_id.get(cur) or {}).get("parent_area_id")
            cur = parent
    return [a for a in areas if a.get("id") in keep]


def _wrap_height(pdf: FPDF, width: float, line_h: float, text: str) -> float:
    cleaned = safe_text(text)
    if not cleaned:
        return 0.0
    lines = pdf.multi_cell(width, line_h, cleaned, dry_run=True, output="LINES")
    return max(1, len(lines)) * line_h


# ============================================================
# Client Portal Integration Helpers (called by server.py & routes below)
# ============================================================
async def for_portal(database, ctx: dict, token: str) -> Optional[dict]:
    """Return client-safe live FF&E roadmap for /api/portal/{token}, or None if disabled/empty."""
    project, org_id = ctx["project"], ctx["org_id"]
    owned = {"project_id": project["id"], "org_id": org_id}
    s_row = await database.ffe_settings.find_one(owned, {"_id": 0})
    settings = dict(DEFAULT_SETTINGS)
    if s_row:
        settings.update({k: v for k, v in s_row.items() if k in DEFAULT_SETTINGS})
    if not settings.get("client_portal_enabled", True):
        return None
    areas = await database.ffe_areas.find(owned, {"_id": 0}).sort(
        [("sort_order", 1), ("created_at", 1)]
    ).to_list(MAX_LIST_ROWS)
    raw_items = await database.ffe_items.find(
        {**owned, "is_client_visible": {"$ne": False}}, {"_id": 0}
    ).sort([("sort_order", 1), ("created_at", 1)]).to_list(MAX_LIST_ROWS)
    if not settings.get("client_show_site_work", True):
        raw_items = [i for i in raw_items if i.get("item_type") != "site_work"]
    if not settings.get("client_show_sub_items", True):
        raw_items = [i for i in raw_items if not i.get("parent_item_id")]
    # Omit internal-only zones that contain zero client-visible items.
    areas = _filter_visible_areas(areas, raw_items)
    if not areas and not raw_items:
        return None

    task_map: dict[str, dict] = {}
    if settings.get("client_show_tasks", True):
        tids = [i["linked_task_id"] for i in raw_items if i.get("linked_task_id")]
        if tids:
            for t in await database.tasks.find(
                {"id": {"$in": tids}, "org_id": org_id},
                {"_id": 0, "id": 1, "title": 1, "status": 1, "status_detail": 1, "due_date": 1},
            ).to_list(MAX_LIST_ROWS):
                task_map[t["id"]] = t

    enriched_areas, summary = _compute_summary(areas, raw_items)
    # Never expose internal trade cost to clients, even when client_show_cost is enabled.
    summary.pop("total_trade_cost", None)
    if not settings.get("client_show_cost", False):
        summary.pop("total_retail_cost", None)
    # Strip agency/vendor names from area summary when client_show_vendor is False.
    if not settings.get("client_show_vendor", True):
        for a in enriched_areas:
            a["agencies"] = []

    items = [
        _shape_item(
            it,
            task_map=task_map,
            include_cost=bool(settings.get("client_show_cost", False)),
            include_internal=False,
            include_vendor=bool(settings.get("client_show_vendor", True)),
            include_tasks=bool(settings.get("client_show_tasks", True)),
            client_view=True,
            portal_token=token,
        )
        for it in raw_items
    ]
    if not settings.get("client_show_remarks", True):
        for it in items:
            it["remarks"] = ""
    if not settings.get("client_show_dimensions", True):
        for it in items:
            it["dimensions_text"] = ""
            it["dim_length"] = it["dim_width"] = it["dim_height"] = it["dim_depth"] = ""

    return {
        "areas": enriched_areas,
        "items": items,
        "summary": summary,
        "settings": {
            "revision_code": settings.get("revision_code") or "Rev A",
            "issue_date": settings.get("issue_date") or business_today().isoformat(),
            "general_notes": settings.get("general_notes") or "",
            "show_cost": bool(settings.get("client_show_cost", False)),
            "show_vendor": bool(settings.get("client_show_vendor", True)),
            "show_remarks": bool(settings.get("client_show_remarks", True)),
            "show_dimensions": bool(settings.get("client_show_dimensions", True)),
        },
        "pdf_url": f"/api/portal/{token}/ffe/pdf",
    }


@router.get("/portal/{token}/ffe/media/{item_id}/{media_id}")
async def portal_ffe_media(token: str, item_id: str, media_id: str):
    ctx = await client_portal.resolve(db, token)
    project, org_id = ctx["project"], ctx["org_id"]
    owned = {"project_id": project["id"], "org_id": org_id}
    s_row = await db.ffe_settings.find_one(owned, {"_id": 0})
    settings = dict(DEFAULT_SETTINGS)
    if s_row:
        settings.update({k: v for k, v in s_row.items() if k in DEFAULT_SETTINGS})
    if not settings.get("client_portal_enabled", True):
        raise HTTPException(status_code=404, detail="Image not found")
    item = await db.ffe_items.find_one(
        {"id": item_id, **owned, "is_client_visible": {"$ne": False}},
        {"_id": 0, "media": 1, "item_type": 1, "parent_item_id": 1},
    )
    if not item:
        raise HTTPException(status_code=404, detail="Image not found")
    if not settings.get("client_show_site_work", True) and item.get("item_type") == "site_work":
        raise HTTPException(status_code=404, detail="Image not found")
    if not settings.get("client_show_sub_items", True) and item.get("parent_item_id"):
        raise HTTPException(status_code=404, detail="Image not found")
    m = next((x for x in (item.get("media") or []) if x.get("id") == media_id), None)
    if not m or not m.get("storage_key"):
        raise HTTPException(status_code=404, detail="Image not found")
    try:
        path = resolve_storage_key(m["storage_key"])
    except ValueError as exc:
        raise HTTPException(status_code=404, detail="Image not found") from exc
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Image unavailable")
    return FileResponse(
        path,
        media_type=m.get("content_type") or "image/jpeg",
        filename=m.get("name") or "image",
        content_disposition_type="inline",
        headers={"Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff"},
    )


# ============================================================
# Branded Landscape A4 PDF Generator (D_1101 + Rosco style)
# ============================================================
class _FFEPDF(FPDF):
    def __init__(self, brand_name: str, project_title: str, revision: str, accent_rgb: tuple[int, int, int]):
        super().__init__(orientation="L", unit="mm", format="A4")
        self.brand_name = brand_name
        self.project_title = project_title
        self.revision = revision
        self.accent_rgb = accent_rgb
        self.set_auto_page_break(auto=True, margin=16)
        self.alias_nb_pages()

    def footer(self):
        self.set_y(-11)
        self.set_draw_color(224, 220, 212)
        self.line(12, self.get_y() - 1, 285, self.get_y() - 1)
        self.set_font("Helvetica", "", 7)
        self.set_text_color(120, 115, 108)
        self.cell(200, 6, safe_text(f"{self.brand_name}  |  {self.project_title} - Master FF&E Schedule ({self.revision})"), 0, 0, "L")
        self.cell(73, 6, safe_text(f"Page {self.page_no()} of {{nb}}"), 0, 0, "R")


def _status_rgb(status: str) -> tuple[int, int, int]:
    if status in ("Completed", "Delivered", "Approved"):
        return (29, 99, 62)
    if status in ("In Progress", "In Production"):
        return (178, 70, 32)
    if status == "Selection Req.":
        return (146, 64, 14)
    if status == "Ordered":
        return (29, 78, 216)
    if status == "On Hold":
        return (178, 43, 34)
    return (100, 96, 90)


def _render_ffe_pdf(
    *,
    org: Optional[dict],
    project: dict,
    areas: list[dict],
    items: list[dict],
    summary: dict,
    settings: dict,
    show_cost: bool,
    show_vendor: bool,
    show_remarks: bool,
    client_view: bool = False,
) -> bytes:
    brand = Brand(org)
    studio_name = (org or {}).get("display_name") or (org or {}).get("name") or brand.name or "DESIGN SAGA"
    accent_rgb = hex_to_rgb(brand_primary_hex((org or {}).get("branding")), hex_to_rgb(BRAND_PRIMARY))
    dark_rgb = hex_to_rgb(BRAND_ACCENT)
    rev = settings.get("revision_code") or "Rev A"
    issue_date = settings.get("issue_date") or business_today().isoformat()
    proj_title = project.get("name") or "Project"

    pdf = _FFEPDF(studio_name, proj_title, rev, accent_rgb)
    pdf.set_margins(12, 12, 12)
    pdf.add_page()

    # Optional studio logo
    lpng = logo_png(org)
    header_x = 12
    if lpng:
        try:
            pdf.image(io.BytesIO(lpng), x=12, y=11, h=11)
            header_x = 27
        except Exception:
            header_x = 12

    # Editorial Title Block (Page 1)
    pdf.set_xy(header_x, 11)
    pdf.set_font("Helvetica", "B", 7.5)
    pdf.set_text_color(*accent_rgb)
    pdf.cell(175, 4, safe_text(f"{studio_name.upper()}  |  FF&E SCHEDULE & SITE EXECUTION ROADMAP"), 0, 2, "L")
    pdf.set_font("Times", "B", 20)
    pdf.set_text_color(*dark_rgb)
    pdf.cell(185, 9, safe_text(f"{proj_title} - Master FF&E Schedule"), 0, 2, "L")
    pdf.set_font("Helvetica", "", 8.5)
    pdf.set_text_color(105, 100, 92)
    sub_bits = [project.get("client_name"), f"Stage: {project.get('stage')}" if project.get("stage") else None,
                f"Overall Progress: {summary.get('progress_pct', 0)}%"]
    pdf.cell(185, 4.5, safe_text("  |  ".join(x for x in sub_bits if x)), 0, 0, "L")

    # Right metadata block
    meta = [
        ("REVISION", rev),
        ("TOTAL AREAS", f"{summary.get('total_zones', 0)} Primary Zones"),
        ("TOTAL ITEMS", f"{summary.get('total_items', 0)} Scheduled Items"),
        ("ISSUE DATE", issue_date),
    ]
    my = 11
    for lbl, val in meta:
        pdf.set_xy(210, my)
        pdf.set_font("Helvetica", "", 6.8)
        pdf.set_text_color(120, 115, 108)
        pdf.cell(35, 3.8, safe_text(lbl), 0, 0, "R")
        pdf.set_font("Helvetica", "B", 7.5)
        pdf.set_text_color(*dark_rgb)
        pdf.cell(40, 3.8, safe_text(val), 0, 0, "R")
        my += 4.2

    pdf.set_draw_color(*dark_rgb)
    pdf.set_line_width(0.45)
    pdf.line(12, 31, 285, 31)
    pdf.set_line_width(0.2)

    # Section 1: Area-Wise Roadmap Summary
    pdf.set_xy(12, 35)
    pdf.set_font("Times", "B", 13)
    pdf.set_text_color(*dark_rgb)
    pdf.cell(200, 7, "1. Area-Wise Roadmap Summary", 0, 1, "L")
    pdf.set_font("Helvetica", "", 8)
    pdf.set_text_color(110, 106, 99)
    pdf.cell(270, 5, safe_text("Overview of all project zones, square footage, item counts, progress, and assigned agencies/vendors."), 0, 1, "L")

    pdf.ln(2)
    cols = [("CODE", 16), ("PROJECT ZONE / AREA", 72), ("SQ. FT.", 22), ("ITEMS", 18), ("DONE", 18),
            ("KEY AGENCIES / VENDORS", 92), ("ZONE STATUS", 35)]
    if not show_vendor:
        cols = [("CODE", 16), ("PROJECT ZONE / AREA", 112), ("SQ. FT.", 26), ("ITEMS", 24),
                ("DONE", 24), ("PROGRESS", 36), ("ZONE STATUS", 35)]

    pdf.set_fill_color(246, 244, 239)
    pdf.set_draw_color(210, 204, 194)
    pdf.set_font("Helvetica", "B", 7)
    pdf.set_text_color(80, 76, 70)
    for label, w in cols:
        pdf.cell(w, 7, safe_text(label), "TB", 0, "L", True)
    pdf.ln()

    top_areas = [a for a in areas if not a.get("parent_area_id")]
    pdf.set_font("Helvetica", "", 8)
    for a in top_areas:
        if pdf.get_y() > 185:
            pdf.add_page()
            pdf.set_fill_color(246, 244, 239)
            pdf.set_draw_color(210, 204, 194)
            pdf.set_font("Helvetica", "B", 7)
            pdf.set_text_color(80, 76, 70)
            for label, w in cols:
                pdf.cell(w, 7, safe_text(label), "TB", 0, "L", True)
            pdf.ln()
        pdf.set_text_color(*dark_rgb)
        pdf.set_draw_color(232, 229, 222)
        sqft = f"{a['area_sqft']:g}" if a.get("area_sqft") else "[Sq. Ft.]"
        if show_vendor:
            ags = ", ".join((a.get("agencies") or [])[:6]) or "-"
            vals = [a.get("code") or "", a.get("name") or "", sqft, str(a.get("item_count", 0)),
                    str(a.get("done_count", 0)), ags[:62], a.get("zone_status") or "Planned"]
        else:
            vals = [a.get("code") or "", a.get("name") or "", sqft, str(a.get("item_count", 0)),
                    str(a.get("done_count", 0)), f"{a.get('progress_pct', 0)}%", a.get("zone_status") or "Planned"]
        for i, ((_, w), val) in enumerate(zip(cols, vals)):
            if i == 0:
                pdf.set_font("Helvetica", "B", 7.8)
            elif i == len(cols) - 1:
                pdf.set_font("Helvetica", "B", 7.5)
                pdf.set_text_color(*_status_rgb(val))
            else:
                pdf.set_font("Helvetica", "", 7.8)
                pdf.set_text_color(*dark_rgb)
            pdf.cell(w, 7.5, safe_text(val[:45 if i == 1 else 65]), "B", 0, "L")
        pdf.ln()

    # Summary bar on Page 1
    pdf.ln(5)
    pdf.set_fill_color(250, 249, 246)
    pdf.set_draw_color(220, 215, 206)
    pdf.rect(12, pdf.get_y(), 273, 18, "DF")
    sy = pdf.get_y() + 3
    kpis = [
        ("TOTAL SQ. FT.", f"{summary.get('total_sqft', 0):g}" if summary.get("total_sqft") else "-"),
        ("PLANNED ITEMS", str(summary.get("total_items", 0))),
        ("SELECTION REQ.", str(summary.get("selection_req", 0))),
        ("IN PROGRESS", str(summary.get("ongoing", 0))),
        ("COMPLETED", str(summary.get("done", 0))),
    ]
    if show_cost:
        cost_val = summary.get("total_retail_cost") if client_view else (summary.get("total_retail_cost") or summary.get("total_trade_cost"))
        kpis.append(("EST. TOTAL COST", f"Rs. {cost_val or 0:,.0f}"))
    kw = 263 / len(kpis)
    for i, (kl, kv) in enumerate(kpis):
        pdf.set_xy(17 + i * kw, sy)
        pdf.set_font("Helvetica", "", 6.5)
        pdf.set_text_color(120, 115, 108)
        pdf.cell(kw, 4, safe_text(kl), 0, 2, "L")
        pdf.set_font("Times", "B", 13)
        pdf.set_text_color(*dark_rgb)
        pdf.cell(kw, 6.5, safe_text(kv), 0, 0, "L")

    if settings.get("general_notes"):
        pdf.set_xy(12, sy + 20)
        pdf.set_font("Helvetica", "B", 7)
        pdf.set_text_color(110, 106, 99)
        pdf.cell(200, 4, "GENERAL NOTES & COORDINATION", 0, 1, "L")
        pdf.set_font("Helvetica", "", 7.8)
        pdf.set_text_color(70, 68, 64)
        pdf.multi_cell(200, 4.2, safe_text(settings["general_notes"]))

    # Official studio stamp & signatory block on Page 1 (bottom-right of summary page)
    if getattr(brand, "stamp", None) or getattr(brand, "signature", None):
        sign_y = max(sy + 20, min(158, pdf.get_y() + 4))
        pdf.set_xy(218, sign_y)
        pdf.set_font("Helvetica", "B", 7.2)
        pdf.set_text_color(*dark_rgb)
        pdf.cell(67, 4, safe_text(f"For {studio_name}"), 0, 1, "R")
        line_y = sign_y + 22
        if getattr(brand, "stamp", None):
            sh = 21.0
            sw = min(38.0, sh * brand.stamp_ratio)
            sh = sw / brand.stamp_ratio
            sx = (285 - sw - 20) if getattr(brand, "signature", None) else (285 - sw - 2)
            try:
                pdf.image(io.BytesIO(brand.stamp), x=sx, y=max(sign_y + 1, line_y - sh + 2), w=sw, h=sh)
            except Exception:  # noqa: BLE001
                pass
        if getattr(brand, "signature", None):
            sigh = 12.0
            sigw = min(46.0, sigh * brand.signature_ratio)
            sigh = sigw / brand.signature_ratio
            try:
                pdf.image(io.BytesIO(brand.signature), x=285 - sigw, y=line_y - sigh - 0.5, w=sigw, h=sigh)
            except Exception:  # noqa: BLE001
                pass
        pdf.set_draw_color(*dark_rgb)
        pdf.line(225, line_y, 285, line_y)
        pdf.set_xy(218, line_y + 1)
        pdf.set_font("Helvetica", "", 7)
        pdf.set_text_color(110, 106, 99)
        pdf.cell(67, 3.8, "Authorised Signatory", 0, 0, "R")

    # Section 2: Detailed Schedule
    pdf.add_page()
    pdf.set_font("Times", "B", 13)
    pdf.set_text_color(*dark_rgb)
    pdf.cell(270, 7, "2. Detailed FF&E Schedule & Execution Items", 0, 1, "L")
    pdf.set_font("Helvetica", "", 7.8)
    pdf.set_text_color(110, 106, 99)
    pdf.cell(270, 4.5, "Item-by-item schedule covering procured FF&E, material swatches, and site execution works.", 0, 1, "L")
    pdf.ln(2)

    def _draw_table_header():
        pdf.set_fill_color(245, 243, 238)
        pdf.set_draw_color(44, 44, 44)
        pdf.set_font("Helvetica", "B", 6.8)
        pdf.set_text_color(60, 58, 54)
        hdrs = [("CODE", 18), ("IMG", 15), ("ITEM / SPECIFICATION", 76 if show_cost else 92),
                ("CATEGORY", 25), ("QTY", 16)]
        if show_vendor:
            hdrs.append(("AGENCY / VENDOR", 36))
        if show_cost:
            hdrs.append(("COST (RS.)", 26))
        hdrs.append(("STATUS", 23))
        if show_remarks:
            hdrs.append(("REMARKS / NOTES", 273 - sum(w for _, w in hdrs)))
        for lbl, w in hdrs:
            pdf.cell(w, 6.5, safe_text(lbl), "TB", 0, "L", True)
        pdf.ln()
        return hdrs

    hdrs = _draw_table_header()
    items_by_area: dict[str, list[dict]] = {}
    for it in items:
        items_by_area.setdefault(it["area_id"], []).append(it)

    zone_num = 0
    for area in top_areas:
        area_items = items_by_area.get(area["id"], [])
        sub_areas = [a for a in areas if a.get("parent_area_id") == area["id"]]
        if not area_items and not any(items_by_area.get(sa["id"]) for sa in sub_areas):
            continue
        zone_num += 1
        if pdf.get_y() > 175:
            pdf.add_page()
            hdrs = _draw_table_header()
        pdf.set_fill_color(237, 234, 227)
        pdf.set_font("Helvetica", "B", 7.8)
        pdf.set_text_color(*dark_rgb)
        sqft_txt = f" ({area['area_sqft']:g} Sq.Ft.)" if area.get("area_sqft") else ""
        pdf.cell(273, 6.2, safe_text(f"ZONE {zone_num:02d}  -  {(area.get('name') or '').upper()}{sqft_txt}"), "B", 1, "L", True)

        def _render_rows(row_list: list[dict], sub_label: Optional[str] = None):
            nonlocal hdrs
            if sub_label:
                if pdf.get_y() > 180:
                    pdf.add_page()
                    hdrs = _draw_table_header()
                pdf.set_fill_color(248, 247, 243)
                pdf.set_font("Helvetica", "BI", 7.4)
                pdf.set_text_color(95, 90, 80)
                pdf.cell(273, 5.5, safe_text(f"Sub-Area: {sub_label}"), "B", 1, "L", True)
            # Parent-first ordering
            parents = [i for i in row_list if not i.get("parent_item_id")]
            children_map: dict[str, list[dict]] = {}
            for i in row_list:
                if i.get("parent_item_id"):
                    children_map.setdefault(i["parent_item_id"], []).append(i)
            ordered: list[tuple[dict, int]] = []
            for p in parents:
                ordered.append((p, 0))
                for c in children_map.get(p["id"], []):
                    ordered.append((c, 1))
            seen = {x[0]["id"] for x in ordered}
            for i in row_list:
                if i["id"] not in seen:
                    ordered.append((i, 0))

            for it, depth in ordered:
                col_w = {lbl: w for lbl, w in hdrs}
                w_item = col_w["ITEM / SPECIFICATION"]
                prefix = "- " if depth > 0 else ""
                title_txt = (prefix + (it.get("title") or ""))[:160]
                spec_bits = [it.get("brand"), it.get("material"), it.get("finish"), _format_dims(it), it.get("description")]
                spec_line = " | ".join(b for b in spec_bits if b)[:420]
                v_str = (" / ".join(p.get("name") for p in (it.get("parties") or []) if p.get("name")) or "-")[:140]
                remarks_txt = (it.get("remarks") or "")[:320]

                # Measure actual wrapped heights so descriptions never truncate mid-phrase or clip rows.
                pdf.set_font("Helvetica", "B" if depth == 0 else "", 7.4)
                title_h = _wrap_height(pdf, w_item - 1.5, 3.6, title_txt)
                pdf.set_font("Helvetica", "", 6.3)
                spec_h = _wrap_height(pdf, w_item - 1.5, 3.0, spec_line)
                vendor_h = 0.0
                if show_vendor:
                    pdf.set_font("Helvetica", "", 6.6)
                    vendor_h = _wrap_height(pdf, col_w["AGENCY / VENDOR"] - 1.5, 3.1, v_str)
                remarks_h = 0.0
                if show_remarks and "REMARKS / NOTES" in col_w and remarks_txt:
                    pdf.set_font("Helvetica", "", 6.4)
                    remarks_h = _wrap_height(pdf, col_w["REMARKS / NOTES"] - 1.5, 3.1, remarks_txt)
                row_h = max(13.5, max(title_h + spec_h + 0.6, vendor_h, remarks_h) + 3.4)

                if pdf.get_y() + row_h > 192:
                    pdf.add_page()
                    hdrs = _draw_table_header()
                    col_w = {lbl: w for lbl, w in hdrs}
                    w_item = col_w["ITEM / SPECIFICATION"]
                y0 = pdf.get_y()
                x = 12
                pdf.set_draw_color(230, 227, 220)
                # CODE
                pdf.set_xy(x, y0 + 2)
                pdf.set_font("Helvetica", "B" if depth == 0 else "", 7.0)
                pdf.set_text_color(*dark_rgb if depth == 0 else (110, 106, 99))
                pdf.cell(col_w["CODE"], 4.5, safe_text(("  " * depth) + (it.get("code") or "")), 0, 0, "L")
                x += col_w["CODE"]

                # IMG thumbnail or badge
                img_drawn = False
                prim = next((m for m in (it.get("media") or []) if m.get("is_primary") and m.get("storage_key")), None)
                if not prim:
                    prim = next((m for m in (it.get("media") or []) if m.get("storage_key")), None)
                if prim and prim.get("storage_key"):
                    try:
                        ipath = resolve_storage_key(prim["storage_key"])
                        if ipath.is_file():
                            pdf.image(str(ipath), x=x + 1, y=y0 + 1.5, w=11, h=10.5)
                            img_drawn = True
                    except Exception:
                        img_drawn = False
                if not img_drawn:
                    pdf.set_draw_color(210, 206, 198)
                    pdf.rect(x + 1, y0 + 1.8, 11, 9.8)
                    badge = "SWATCH" if it.get("item_type") == "swatch" else ("URL" if it.get("product_url") else "IMG")
                    pdf.set_xy(x + 1, y0 + 4.8)
                    pdf.set_font("Helvetica", "", 5.2)
                    pdf.set_text_color(130, 125, 116)
                    pdf.cell(11, 3.5, badge, 0, 0, "C")
                x += col_w["IMG"]

                # ITEM / SPEC (wrapped cleanly to dynamic row_h)
                pdf.set_xy(x, y0 + 1.5)
                pdf.set_font("Helvetica", "B" if depth == 0 else "", 7.4)
                pdf.set_text_color(*dark_rgb)
                pdf.multi_cell(w_item - 1.5, 3.6, safe_text(title_txt))
                if spec_line:
                    pdf.set_xy(x, y0 + 1.5 + title_h + 0.4)
                    pdf.set_font("Helvetica", "", 6.3)
                    pdf.set_text_color(105, 100, 92)
                    pdf.multi_cell(w_item - 1.5, 3.0, safe_text(spec_line))
                x += w_item

                # CATEGORY
                pdf.set_xy(x, y0 + 2)
                pdf.set_font("Helvetica", "", 6.8)
                pdf.set_text_color(75, 72, 68)
                pdf.cell(col_w["CATEGORY"] - 1, 4, safe_text((it.get("category_name") or "-")[:18]), 0, 0, "L")
                x += col_w["CATEGORY"]

                # QTY
                q_str = f"{it['quantity']:g} {it.get('unit') or ''}".strip() if it.get("quantity") is not None else "-"
                pdf.set_xy(x, y0 + 2)
                pdf.cell(col_w["QTY"] - 1, 4, safe_text(q_str[:12]), 0, 0, "L")
                x += col_w["QTY"]

                # VENDOR / AGENCY
                if show_vendor:
                    pdf.set_xy(x, y0 + 1.8)
                    pdf.set_font("Helvetica", "", 6.6)
                    pdf.set_text_color(75, 72, 68)
                    pdf.multi_cell(col_w["AGENCY / VENDOR"] - 1.5, 3.1, safe_text(v_str))
                    x += col_w["AGENCY / VENDOR"]

                # COST (never fall back to trade_cost on client exports)
                if show_cost:
                    qty = float(it.get("quantity") or 0)
                    unit_c = it.get("retail_cost") if client_view else (it.get("retail_cost") if it.get("retail_cost") is not None else it.get("trade_cost"))
                    tot_c = qty * float(unit_c) if unit_c is not None else None
                    pdf.set_xy(x, y0 + 2)
                    pdf.set_font("Helvetica", "B", 6.8)
                    pdf.set_text_color(*dark_rgb)
                    pdf.cell(col_w["COST (RS.)"] - 1, 4, safe_text(f"{tot_c:,.0f}" if tot_c is not None else "-"), 0, 0, "L")
                    x += col_w["COST (RS.)"]

                # STATUS
                st = it.get("status") or "Pending"
                pdf.set_xy(x, y0 + 2)
                pdf.set_font("Helvetica", "B", 6.8)
                pdf.set_text_color(*_status_rgb(st))
                pdf.cell(col_w["STATUS"] - 1, 4, safe_text(st[:16]), 0, 0, "L")
                x += col_w["STATUS"]

                # REMARKS
                if show_remarks and "REMARKS / NOTES" in col_w:
                    pdf.set_xy(x, y0 + 1.8)
                    pdf.set_font("Helvetica", "", 6.4)
                    pdf.set_text_color(85, 82, 76)
                    pdf.multi_cell(col_w["REMARKS / NOTES"] - 1.5, 3.1, safe_text(remarks_txt))

                pdf.set_draw_color(232, 229, 222)
                pdf.line(12, y0 + row_h, 285, y0 + row_h)
                pdf.set_y(y0 + row_h)

        if area_items:
            _render_rows(area_items)
        for sa in sub_areas:
            sa_items = items_by_area.get(sa["id"], [])
            if sa_items:
                _render_rows(sa_items, sub_label=sa.get("name"))

    return bytes(pdf.output())


@router.get("/projects/{project_id}/ffe/pdf")
async def export_project_ffe_pdf(
    project_id: str,
    request: Request,
    mode: Literal["internal", "client", "site"] = Query("internal"),
    show_cost: Optional[bool] = None,
    show_vendor: Optional[bool] = None,
    show_remarks: Optional[bool] = None,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await require_user(request, session_token, authorization)
    project = await get_visible_project(user, project_id)
    org_id = user_org_id(user)
    org = await db.organizations.find_one({"org_id": org_id}, {"_id": 0}) if org_id else None
    settings = await _get_settings(project_id)
    areas = await sdb.ffe_areas.find({"project_id": project_id}, {"_id": 0}).sort([("sort_order", 1), ("created_at", 1)]).to_list(MAX_LIST_ROWS)
    items = await sdb.ffe_items.find({"project_id": project_id}, {"_id": 0}).sort([("sort_order", 1), ("created_at", 1)]).to_list(MAX_LIST_ROWS)

    if mode == "client":
        items = [i for i in items if i.get("is_client_visible", True)]
        if not settings.get("client_show_site_work", True):
            items = [i for i in items if i.get("item_type") != "site_work"]
        if not settings.get("client_show_sub_items", True):
            items = [i for i in items if not i.get("parent_item_id")]
        # Never show empty internal-only zones on the client PDF summary or schedule.
        areas = _filter_visible_areas(areas, items)
        sc = bool(show_cost if show_cost is not None else settings.get("client_show_cost", False)) and _can_view_cost(user)
        sv = bool(show_vendor if show_vendor is not None else settings.get("client_show_vendor", True))
        sr = bool(show_remarks if show_remarks is not None else settings.get("client_show_remarks", True))
        is_client = True
    elif mode == "site":
        sc = False
        sv = True
        sr = True
        is_client = False
    else:
        sc = bool(show_cost if show_cost is not None else False) and _can_view_cost(user)
        sv = bool(show_vendor if show_vendor is not None else True)
        sr = bool(show_remarks if show_remarks is not None else True)
        is_client = False

    enriched_areas, summary = _compute_summary(areas, items)
    if is_client and not sv:
        for a in enriched_areas:
            a["agencies"] = []
    if is_client:
        summary.pop("total_trade_cost", None)
    data = _render_ffe_pdf(
        org=org, project=project, areas=enriched_areas, items=items, summary=summary,
        settings=settings, show_cost=sc, show_vendor=sv, show_remarks=sr, client_view=is_client,
    )
    slug = re.sub(r"[^A-Za-z0-9_-]+", "_", project.get("name") or "project").strip("_") or "project"
    return StreamingResponse(
        io.BytesIO(data),
        media_type="application/pdf",
        headers={"Content-Disposition": content_disposition("attachment", f"{slug}_FFE_Schedule.pdf")},
    )


@router.get("/portal/{token}/ffe/pdf")
async def portal_ffe_pdf(token: str):
    ctx = await client_portal.resolve(db, token)
    project, org_id, org = ctx["project"], ctx["org_id"], ctx["org"]
    owned = {"project_id": project["id"], "org_id": org_id}
    s_row = await db.ffe_settings.find_one(owned, {"_id": 0})
    settings = dict(DEFAULT_SETTINGS)
    if s_row:
        settings.update({k: v for k, v in s_row.items() if k in DEFAULT_SETTINGS})
    if not settings.get("client_portal_enabled", True):
        raise HTTPException(status_code=404, detail="Schedule is not shared")
    areas = await db.ffe_areas.find(owned, {"_id": 0}).sort([("sort_order", 1), ("created_at", 1)]).to_list(MAX_LIST_ROWS)
    items = await db.ffe_items.find({**owned, "is_client_visible": {"$ne": False}}, {"_id": 0}).sort(
        [("sort_order", 1), ("created_at", 1)]
    ).to_list(MAX_LIST_ROWS)
    if not settings.get("client_show_site_work", True):
        items = [i for i in items if i.get("item_type") != "site_work"]
    if not settings.get("client_show_sub_items", True):
        items = [i for i in items if not i.get("parent_item_id")]
    # Omit internal-only zones with zero client-visible items.
    areas = _filter_visible_areas(areas, items)
    enriched_areas, summary = _compute_summary(areas, items)
    show_v = bool(settings.get("client_show_vendor", True))
    if not show_v:
        for a in enriched_areas:
            a["agencies"] = []
    summary.pop("total_trade_cost", None)
    data = _render_ffe_pdf(
        org=org, project=project, areas=enriched_areas, items=items, summary=summary,
        settings=settings,
        show_cost=bool(settings.get("client_show_cost", False)),
        show_vendor=show_v,
        show_remarks=bool(settings.get("client_show_remarks", True)),
        client_view=True,
    )
    slug = re.sub(r"[^A-Za-z0-9_-]+", "_", project.get("name") or "project").strip("_") or "project"
    return StreamingResponse(
        io.BytesIO(data),
        media_type="application/pdf",
        headers={"Content-Disposition": content_disposition("attachment", f"{slug}_FFE_Schedule.pdf")},
    )
