"""Global search — one endpoint powering the header search + ⌘K palette.

Tenant-scoped via the scoped-db proxy. Returns normalized results with a
deeplink route so the frontend can navigate straight to the record.
"""
import re
from typing import Optional
from fastapi import APIRouter, Request, Cookie, Header, Query

from core.deps import require_user
from core.scoped_db import sdb
from core.rbac import has_permission
from core.access_control import (
    merge_query,
    project_visibility_query,
    purchase_order_visibility_query,
    task_visibility_query,
)
from routes.calendar import event_visibility_query

router = APIRouter()


def _rx(q: str):
    return {"$regex": re.escape(q), "$options": "i"}


@router.get("/search")
async def global_search(request: Request, q: str = Query(default="", max_length=100),
                        limit: int = Query(default=5, ge=1, le=10),
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    q = (q or "").strip()
    if len(q) < 2:
        return {"query": q, "results": []}
    rx = _rx(q)
    results = []

    async def push(coll, mongo_q, type_, title_key, route_fn, subtitle_fn, perm):
        if not has_permission(user, perm):
            return
        mongo_q = {"$and": [mongo_q, {"archived": {"$ne": True}}]}
        rows = await coll.find(mongo_q, {"_id": 0}).sort("created_at", -1).to_list(limit)
        for r in rows:
            results.append({
                "type": type_,
                "id": r.get("id"),
                "title": r.get(title_key) or "(untitled)",
                "subtitle": subtitle_fn(r),
                "route": route_fn(r),
            })

    project_query = merge_query(
        {"$or": [{"name": rx}, {"client_name": rx}]},
        await project_visibility_query(user),
    )
    await push(sdb.projects, project_query,
               "project", "name",
               lambda r: f"/projects/{r.get('id')}",
               lambda r: " \u00b7 ".join(x for x in [r.get("client_name"), r.get("stage")] if x),
               "projects.read")

    if has_permission(user, "projects.read"):
        vis_projects = await sdb.projects.find(
            project_query, {"_id": 0, "id": 1, "name": 1}
        ).to_list(200)
        pname_map = {p["id"]: p.get("name") for p in vis_projects if p.get("id")}
        if pname_map:
            await push(
                sdb.ffe_items,
                {"$and": [
                    {"project_id": {"$in": list(pname_map.keys())}},
                    {"$or": [{"code": rx}, {"title": rx}, {"brand": rx}, {"material": rx}, {"category_name": rx}]},
                ]},
                "ffe_item", "title",
                lambda r: f"/projects/{r.get('project_id')}?tab=FF%26E%20Schedule",
                lambda r: " \u00b7 ".join(x for x in [
                    r.get("code"), pname_map.get(r.get("project_id")), r.get("status"),
                ] if x),
                "projects.read",
            )

    if has_permission(user, "vendors.read"):
        await push(
            sdb.products,
            {"$and": [
                {"status": {"$ne": "archived"}},
                {"$or": [{"name": rx}, {"brand": rx}, {"category": rx}, {"sku": rx}]},
            ]},
            "product", "name",
            lambda _r: "/library",
            lambda r: " \u00b7 ".join(x for x in [r.get("brand"), r.get("category")] if x),
            "vendors.read",
        )

    await push(sdb.clients, {"$or": [{"name": rx}, {"company": rx}, {"email": rx}, {"phone": rx}]},
               "client", "name",
               lambda r: f"/clients/{r.get('id')}",
               lambda r: r.get("company") or r.get("email") or "",
               "clients.read")

    await push(sdb.leads, {"$or": [{"name": rx}, {"email": rx}, {"phone": rx}, {"location": rx}]},
               "lead", "name",
               lambda r: "/crm",
               lambda r: " \u00b7 ".join(x for x in [r.get("stage"), r.get("source")] if x),
               "leads.read")

    task_query = merge_query(
        {"$or": [{"title": rx}, {"area": rx}, {"category": rx}]},
        await task_visibility_query(user),
    )
    await push(sdb.tasks, task_query,
               "task", "title",
               lambda r: f"/tasks/{r.get('id')}",
               lambda r: " \u00b7 ".join(x for x in [r.get("status_detail") or r.get("status"), r.get("assignee_name")] if x),
               "tasks.read")

    await push(sdb.vendors_acc, {"$or": [{"name": rx}, {"company_name": rx}, {"contact_person": rx}]},
               "vendor", "name",
               lambda r: f"/vendors/{r.get('id')}",
               lambda r: r.get("agency_type") or "",
               "vendors.read")

    await push(sdb.invoices, {"$or": [{"number": rx}, {"client_name": rx}, {"project_name": rx}]},
               "invoice", "number",
               lambda r: "/invoices",
               lambda r: " \u00b7 ".join(x for x in [r.get("client_name"), r.get("status")] if x),
               "invoices.read")

    await push(sdb.quotations_adv, {"$or": [
                   {"number": rx}, {"project_title": rx}, {"client_name": rx},
                   {"project_location": rx},
               ]},
               "quotation", "project_title",
               lambda r: f"/quotations/{r.get('id')}",
               lambda r: " · ".join(x for x in [r.get("number"), r.get("client_name"), r.get("status")] if x),
               "quotations.read")

    event_query = merge_query(
        {"$or": [{"title": rx}, {"location": rx}, {"notes": rx}]},
        await event_visibility_query(user),
    )
    await push(sdb.calendar_events, event_query,
               "calendar_event", "title",
               lambda r: "/calendar",
               lambda r: " · ".join(x for x in [r.get("date"), r.get("start_time"), r.get("location")] if x),
               "calendar.read")

    await push(sdb.employees, {"$or": [{"name": rx}, {"employee_id": rx}, {"designation": rx}]},
               "employee", "name",
               lambda r: f"/employees/{r.get('id')}",
               lambda r: " \u00b7 ".join(x for x in [r.get("employee_id"), r.get("designation")] if x),
               "employees.read")

    if has_permission(user, "purchase_orders.read"):
        po_query = merge_query(
            {"$or": [{"po_number": rx}, {"vendor_name": rx}]},
            await purchase_order_visibility_query(user),
        )
        await push(sdb.purchase_orders, po_query,
                   "purchase_order", "po_number",
                   lambda r: "/purchase-orders",
                   lambda r: " \u00b7 ".join(x for x in [r.get("vendor_name"), r.get("status")] if x),
                   "purchase_orders.read")

    # Accounting transactions (journal entries) — by description/reference, and
    # by amount when the query is numeric (e.g. "30000" or "₹30,000").
    je_or = [{"narration": rx}, {"reference": rx}]
    _num = q.replace("\u20b9", "").replace(",", "").strip()
    try:
        je_or.append({"total": float(_num)})
    except ValueError:
        pass
    await push(sdb.journal_entries, {"$or": je_or},
               "transaction", "narration",
               lambda r: "/accounting",
               lambda r: " \u00b7 ".join(x for x in [
                   r.get("date"),
                   (f"\u20b9{r.get('total'):,.0f}" if r.get("total") is not None else None),
                   (r.get("source") or "").replace("_", " ").strip() or None,
               ] if x),
               "finance.read")

    return {"query": q, "results": results[:40]}
