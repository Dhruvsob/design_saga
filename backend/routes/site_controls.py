"""Site Inspections (QA Checklists) & Numbered Site Instructions.

Extends the project Site workspace without duplicating Snags, Site Visits, or
Daily Progress Reports.
"""
from typing import List, Literal, Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request
from pydantic import Field

from core.access_control import get_visible_project
from core.audit import audit
from core.deps import require_user
from core.helpers import business_today, iso_now, new_id
from core.limits import MAX_LIST_ROWS
from core.rbac import has_any_permission, has_permission
from core.scoped_db import sdb
from models.base import FiniteModel

router = APIRouter()


def _clean_opt(v: Optional[str]) -> Optional[str]:
    s = str(v or "").strip()
    return s or None


class InspectionItemIn(FiniteModel):
    parameter: str = Field(min_length=1, max_length=200)
    result: Literal["pass", "fail", "na"] = "pass"
    note: Optional[str] = Field(default=None, max_length=400)


class InspectionIn(FiniteModel):
    title: str = Field(min_length=2, max_length=180)
    area: Optional[str] = Field(default=None, max_length=100)
    inspection_date: Optional[str] = None
    inspector_name: Optional[str] = Field(default=None, max_length=120)
    corrective_action: Optional[str] = Field(default=None, max_length=1000)
    items: List[InspectionItemIn] = Field(min_length=1)


class SiteInstructionIn(FiniteModel):
    title: str = Field(min_length=2, max_length=180)
    description: str = Field(min_length=2, max_length=2000)
    assigned_to_name: Optional[str] = Field(default=None, max_length=120)
    due_date: Optional[str] = None


def _inspection_outcome(items: List[dict]) -> str:
    if any(x.get("result") == "fail" for x in items):
        return "fail"
    if any(x.get("result") == "pass" for x in items):
        return "pass"
    return "na"


async def _next_si_number(project_id: str) -> str:
    rows = await sdb.site_instructions.find(
        {"project_id": project_id}, {"_id": 0, "number": 1},
    ).sort("created_at", -1).limit(1).to_list(1)
    n = 1
    if rows:
        try:
            n = int(str(rows[0].get("number", "")).rsplit("-", 1)[-1]) + 1
        except Exception:
            pass
    return f"SI-{n:03d}"


@router.get("/projects/{project_id}/site-controls")
async def get_site_controls(project_id: str, request: Request,
                            session_token: Optional[str] = Cookie(default=None),
                            authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1})
    inspections = await sdb.site_inspections.find({"project_id": project_id}, {"_id": 0}) \
        .sort("created_at", -1).to_list(MAX_LIST_ROWS)
    instructions = await sdb.site_instructions.find({"project_id": project_id}, {"_id": 0}) \
        .sort("created_at", -1).to_list(MAX_LIST_ROWS)
    return {
        "inspections": inspections,
        "instructions": instructions,
        "can_write": has_any_permission(user, "projects.update", "tasks.create", "tasks.update"),
        "can_manage": has_permission(user, "projects.update"),
    }


@router.post("/projects/{project_id}/inspections")
async def create_inspection(project_id: str, payload: InspectionIn, request: Request,
                            session_token: Optional[str] = Cookie(default=None),
                            authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_any_permission(user, "projects.update", "tasks.create", "tasks.update"):
        raise HTTPException(403, "You cannot record site inspections")
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1})
    items = [{"parameter": x.parameter.strip(), "result": x.result, "note": _clean_opt(x.note)}
             for x in payload.items[:50]]
    now = iso_now()
    doc = {
        "id": new_id("ins_"),
        "project_id": project_id,
        "title": payload.title.strip(),
        "area": _clean_opt(payload.area),
        "inspection_date": payload.inspection_date or business_today().isoformat(),
        "inspector_name": _clean_opt(payload.inspector_name) or user.get("name"),
        "corrective_action": _clean_opt(payload.corrective_action),
        "items": items,
        "outcome": _inspection_outcome(items),
        "created_at": now,
        "created_by": user["user_id"],
    }
    await sdb.site_inspections.insert_one(dict(doc))
    await audit(user, "inspection.create", target=doc["id"], target_type="inspection",
                meta={"project_id": project_id, "outcome": doc["outcome"]})
    return doc


@router.delete("/inspections/{inspection_id}")
async def delete_inspection(inspection_id: str, request: Request,
                            session_token: Optional[str] = Cookie(default=None),
                            authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    row = await sdb.site_inspections.find_one({"id": inspection_id}, {"_id": 0, "id": 1, "project_id": 1, "created_by": 1})
    if not row:
        raise HTTPException(404, "Inspection not found")
    await get_visible_project(user, row["project_id"], projection={"_id": 0, "id": 1})
    if row.get("created_by") != user["user_id"] and not has_permission(user, "projects.update"):
        raise HTTPException(403, "Only the inspector or a manager can delete this inspection")
    await sdb.site_inspections.delete_one({"id": inspection_id})
    await audit(user, "inspection.delete", target=inspection_id, target_type="inspection")
    return {"ok": True}


@router.post("/projects/{project_id}/site-instructions")
async def create_site_instruction(project_id: str, payload: SiteInstructionIn, request: Request,
                                  session_token: Optional[str] = Cookie(default=None),
                                  authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "projects.update"):
        raise HTTPException(403, "Only project managers can issue site instructions")
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1})
    now = iso_now()
    doc = {
        "id": new_id("si_"),
        "project_id": project_id,
        "number": await _next_si_number(project_id),
        "title": payload.title.strip(),
        "description": payload.description.strip(),
        "assigned_to_name": _clean_opt(payload.assigned_to_name),
        "due_date": payload.due_date,
        "issued_by": user["user_id"],
        "issued_by_name": user.get("name"),
        "status": "open",
        "acknowledged_at": None,
        "acknowledged_by_name": None,
        "created_at": now,
    }
    await sdb.site_instructions.insert_one(dict(doc))
    await audit(user, "site_instruction.create", target=doc["id"], target_type="site_instruction",
                meta={"project_id": project_id, "number": doc["number"]})
    return doc


@router.post("/site-instructions/{instruction_id}/acknowledge")
async def acknowledge_site_instruction(instruction_id: str, request: Request,
                                       session_token: Optional[str] = Cookie(default=None),
                                       authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_any_permission(user, "projects.update", "tasks.create", "tasks.update"):
        raise HTTPException(403, "You cannot acknowledge site instructions")
    row = await sdb.site_instructions.find_one({"id": instruction_id}, {"_id": 0})
    if not row:
        raise HTTPException(404, "Site instruction not found")
    await get_visible_project(user, row["project_id"], projection={"_id": 0, "id": 1})
    if row.get("status") == "acknowledged":
        return row
    now = iso_now()
    await sdb.site_instructions.update_one(
        {"id": instruction_id},
        {"$set": {"status": "acknowledged", "acknowledged_at": now,
                  "acknowledged_by": user["user_id"], "acknowledged_by_name": user.get("name")}},
    )
    await audit(user, "site_instruction.acknowledge", target=instruction_id, target_type="site_instruction")
    return await sdb.site_instructions.find_one({"id": instruction_id}, {"_id": 0})


@router.delete("/site-instructions/{instruction_id}")
async def delete_site_instruction(instruction_id: str, request: Request,
                                  session_token: Optional[str] = Cookie(default=None),
                                  authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not has_permission(user, "projects.update"):
        raise HTTPException(403, "Only project managers can delete site instructions")
    row = await sdb.site_instructions.find_one({"id": instruction_id}, {"_id": 0, "id": 1, "project_id": 1, "status": 1})
    if not row:
        raise HTTPException(404, "Site instruction not found")
    await get_visible_project(user, row["project_id"], projection={"_id": 0, "id": 1})
    if row.get("status") == "acknowledged":
        raise HTTPException(409, "Acknowledged site instructions stay on record")
    await sdb.site_instructions.delete_one({"id": instruction_id})
    await audit(user, "site_instruction.delete", target=instruction_id, target_type="site_instruction")
    return {"ok": True}
