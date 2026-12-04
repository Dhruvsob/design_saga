"""Possible duplicates before a client, vendor or lead is added.

  POST /duplicates/check   {kind, name, company, phone, email, gstin, exclude_id}
                           -> {"matches": [{id, kind, name, company, archived, matched_on}]}

POST, not GET, so phone numbers and emails never travel in a URL. The answer is
advice: the screen shows it and the person decides. Matching rules live in
core/duplicates.py.

A new lead is compared with open leads only. A won, lost or converted lead is a
closed enquiry, so a new one from the same person is new business; when that
person is already a client, the client match says so.
"""
from typing import Literal, Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request
from pydantic import BaseModel, Field

from core.deps import require_user
from core.duplicates import MAX_MATCHES, find_matches
from core.rbac import has_permission
from core.scoped_db import sdb

router = APIRouter()

# A studio has hundreds of parties, not tens of thousands; this caps the scan.
SCAN_LIMIT = 5000
_FIELDS = {"_id": 0, "id": 1, "name": 1, "company": 1, "phone": 1, "email": 1,
           "gstin": 1, "archived": 1, "active": 1}
_LEAD_FIELDS = {**_FIELDS, "stage": 1, "converted_project_id": 1}
CLOSED_LEAD_STAGES = ("Won", "Lost")


def _open_lead(lead: dict) -> bool:
    return not lead.get("converted_project_id") and lead.get("stage") not in CLOSED_LEAD_STAGES


class DuplicateCheckIn(BaseModel):
    kind: Literal["client", "vendor", "lead"]
    name: Optional[str] = Field(default=None, max_length=200)
    company: Optional[str] = Field(default=None, max_length=200)
    phone: Optional[str] = Field(default=None, max_length=40)
    email: Optional[str] = Field(default=None, max_length=200)
    gstin: Optional[str] = Field(default=None, max_length=20)
    exclude_id: Optional[str] = Field(default=None, max_length=80)


def _need(user: dict, perm: str) -> None:
    if not has_permission(user, perm):
        raise HTTPException(status_code=403, detail=f"Missing permission: {perm}")


@router.post("/duplicates/check")
async def check_duplicates(payload: DuplicateCheckIn, request: Request,
                           session_token: Optional[str] = Cookie(default=None),
                           authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    candidate = payload.model_dump()
    matches: list = []

    if payload.kind == "vendor":
        _need(user, "vendors.read")
        # Same rule as the vendor list search: a person who cannot see vendor
        # phone numbers, emails and GSTINs cannot match on them either.
        from routes.vendors import _can_read_vendor_contacts
        rows = await sdb.vendors_acc.find({}, _FIELDS).to_list(SCAN_LIMIT)
        matches = find_matches(candidate, rows, use_contacts=_can_read_vendor_contacts(user),
                               exclude_id=payload.exclude_id, kind="vendor")
    else:
        if payload.kind == "client":
            _need(user, "clients.read")
        else:
            _need(user, "leads.read")
            leads = await sdb.leads.find({"archived": {"$ne": True}}, _LEAD_FIELDS).to_list(SCAN_LIMIT)
            open_leads = [row for row in leads if _open_lead(row)]
            matches += find_matches(candidate, open_leads, exclude_id=payload.exclude_id, kind="lead")
        # A lead from someone who is already a client is a returning client:
        # worth knowing before a second client record is made for them.
        if has_permission(user, "clients.read"):
            clients = await sdb.clients.find({}, _FIELDS).to_list(SCAN_LIMIT)
            matches += find_matches(candidate, clients, exclude_id=payload.exclude_id, kind="client")
        matches.sort(key=lambda m: (-len(m["matched_on"]), m["archived"], m["kind"] != "client"))

    return {"matches": matches[:MAX_MATCHES]}
