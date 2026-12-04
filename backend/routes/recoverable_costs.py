"""Costs to bill the client: vendor costs passed on with a markup (owner, 2026-12-04).

  GET   /projects/{id}/recoverable-costs           the project's vendor costs and what is billed
  PATCH /vendor-bills/{id}/recovery                 bill this cost to the client, and the markup
  POST  /projects/{id}/recoverable-costs/invoice    put chosen costs on a new draft invoice

Rules (cost basis, what counts as billed) live in core/recoverable_costs.py.
The draft invoice is made by the normal invoice create, so numbering, the
client snapshot, the GST check and the audit record are the same as by hand.
Nothing is posted to the accounts until someone sends the invoice.
"""
from typing import List, Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request
from pydantic import Field

from core.access_control import get_visible_project
from core.audit import audit
from core.db import db
from core.deps import require_user
from core.helpers import iso_now
from core.locks import doc_lock
from core.rbac import has_permission
from core.recoverable_costs import invoice_line, project_recovery, studio_has_gstin, summarize
from core.scoped_db import sdb
from models.base import FiniteModel

router = APIRouter()


class RecoveryIn(FiniteModel):
    recover: bool
    markup_pct: float = Field(default=0, ge=0, le=100)


class RecoveryInvoiceIn(FiniteModel):
    bill_ids: List[str] = Field(min_length=1, max_length=100)


def _require_cost_read(user: dict) -> None:
    if not has_permission(user, "finance.read"):
        raise HTTPException(status_code=403, detail="Missing permission: finance.read")


def _require_cost_update(user: dict) -> None:
    if not has_permission(user, "finance.update"):
        raise HTTPException(status_code=403, detail="Missing permission: finance.update")


def _require_cost_invoice(user: dict) -> None:
    _require_cost_read(user)
    if not has_permission(user, "invoices.create"):
        raise HTTPException(status_code=403, detail="Missing permission: invoices.create")


async def _rows(user: dict, project_id: str) -> list:
    return await project_recovery(sdb, project_id, await studio_has_gstin(db, user.get("org_id")))


@router.get("/projects/{project_id}/recoverable-costs")
async def list_recoverable_costs(project_id: str, request: Request,
                                 session_token: Optional[str] = Cookie(default=None),
                                 authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require_cost_read(user)
    project = await get_visible_project(user, project_id, projection={"_id": 0, "id": 1, "client_id": 1})
    has_gstin = await studio_has_gstin(db, user.get("org_id"))
    rows = await project_recovery(sdb, project_id, has_gstin)
    return {"rows": rows, "summary": summarize(rows),
            "basis": "before_gst" if has_gstin else "with_gst",
            "has_client": bool(project.get("client_id")),
            "can_edit": has_permission(user, "finance.update"),
            "can_invoice": has_permission(user, "invoices.create")}


@router.patch("/vendor-bills/{bill_id}/recovery")
async def set_bill_recovery(bill_id: str, payload: RecoveryIn, request: Request,
                            session_token: Optional[str] = Cookie(default=None),
                            authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require_cost_update(user)
    bill = await sdb.vendor_bills.find_one({"id": bill_id}, {"_id": 0, "id": 1, "project_id": 1, "status": 1})
    if not bill:
        raise HTTPException(status_code=404, detail="Bill not found")
    if not bill.get("project_id"):
        raise HTTPException(status_code=400, detail="Link this bill to a project first")
    await get_visible_project(user, bill["project_id"], projection={"_id": 0, "id": 1})
    row = next((r for r in await _rows(user, bill["project_id"]) if r["bill_id"] == bill_id), None)
    if row is None:
        raise HTTPException(status_code=409, detail="Only a received bill can be billed to the client")
    if row["state"] == "billed":
        raise HTTPException(status_code=409, detail=(
            f"This cost is on invoice {row['invoice']['number']}. Remove its line from that invoice, "
            "or delete or cancel the invoice, before changing it."))
    update = {"recover_from_client": payload.recover,
              "markup_pct": round(payload.markup_pct, 2) if payload.recover else 0.0,
              "recovery_updated_at": iso_now(), "recovery_updated_by": user["user_id"]}
    await sdb.vendor_bills.update_one({"id": bill_id}, {"$set": update})
    await audit(user, "vendor_bill.recovery", target=bill_id, target_type="vendor_bill",
                meta={"project_id": bill["project_id"], "recover": payload.recover,
                      "markup_pct": update["markup_pct"]})
    return next(r for r in await _rows(user, bill["project_id"]) if r["bill_id"] == bill_id)


@router.post("/projects/{project_id}/recoverable-costs/invoice")
async def invoice_recoverable_costs(project_id: str, payload: RecoveryInvoiceIn, request: Request,
                                    session_token: Optional[str] = Cookie(default=None),
                                    authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require_cost_invoice(user)
    project = await get_visible_project(user, project_id, projection={"_id": 0, "id": 1, "client_id": 1})
    if not project.get("client_id"):
        raise HTTPException(status_code=400, detail="This project has no client yet. Add the client to the project first.")
    from server import InvoiceIn, InvoiceItem, create_invoice

    # One biller per project at a time, so a double click cannot bill a cost twice.
    async with doc_lock(sdb.projects, project_id):
        wanted = set(payload.bill_ids)
        chosen = [r for r in await _rows(user, project_id) if r["bill_id"] in wanted and r["state"] == "to_bill"]
        if not chosen:
            raise HTTPException(status_code=409, detail=(
                "Nothing to bill: these costs are already on an invoice, or are not marked to bill the client."))
        bills = {b["id"]: b for b in await sdb.vendor_bills.find(
            {"id": {"$in": [r["bill_id"] for r in chosen]}}, {"_id": 0}).to_list(len(chosen))}
        invoice = await create_invoice(InvoiceIn(
            client_id=project["client_id"], project_id=project_id, tax_rate=0, status="draft",
            doc_type="invoice",
            notes="Costs paid by the studio on your behalf for this project.",
            items=[InvoiceItem(description=invoice_line(bills.get(r["bill_id"]) or {}), quantity=1,
                               rate=r["charge"], vendor_bill_id=r["bill_id"]) for r in chosen],
        ), request, session_token, authorization)
        await sdb.vendor_bills.update_many({"id": {"$in": [r["bill_id"] for r in chosen]}},
                                           {"$set": {"rebill_invoice_id": invoice["id"], "rebilled_at": iso_now(),
                                                     "rebilled_by": user["user_id"]}})
    await audit(user, "project.costs_billed", target=project_id, target_type="project",
                meta={"invoice_id": invoice["id"], "number": invoice.get("number"),
                      "bills": [r["bill_id"] for r in chosen], "amount": invoice.get("total")})
    return {"invoice": {"id": invoice["id"], "number": invoice.get("number"), "status": invoice.get("status"),
                        "total": invoice.get("total")},
            "billed": len(chosen)}
