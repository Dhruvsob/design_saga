"""Drawing register: one row per drawing number, revisions A, B, C ... per row.

Files are not stored here. Each revision points at a project file uploaded
through the existing project Files workflow (`files` collection), so there is
one file engine, one permission check and one storage/backup path.

Lifecycle of a revision: issued (for review / approval / construction / as
built) -> approved | rejected | commented. Issuing a new revision supersedes
the previous one; history is never rewritten. A drawing with issued
revisions is archived, not deleted.

Site copy: the latest revision issued for construction (or as built) stays
what the site builds from until a newer construction revision is issued. A
later revision issued only for review, approval or information does not
supersede it, so an unapproved draft never silently replaces the GFC sheet.
"""
import re
from datetime import date as _date
from typing import Literal, Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request
from fastapi.responses import Response
from pydantic import Field
from pymongo.errors import DuplicateKeyError

from core.access_control import get_visible_project
from core.audit import audit
from core.deps import require_user
from core.downloads import content_disposition
from core.helpers import business_today, iso_now, new_id
from core.limits import MAX_LIST_ROWS
from core.rbac import has_permission
from core.scoped_db import sdb
from core.xlsx import build_xlsx
from models.base import FiniteModel

router = APIRouter()

DISCIPLINES = ("Architecture", "Interior", "Furniture", "Structure", "MEP", "Landscape", "Other")
CATEGORIES = (
    "Floor Plan", "Elevation", "Section", "Furniture Layout", "Ceiling Plan",
    "Electrical", "Lighting", "Plumbing", "Flooring", "Joinery Detail",
    "3D Render", "Material Board", "Other",
)
PURPOSES = {
    "review": "For review", "approval": "For approval",
    "construction": "For construction (GFC)", "as_built": "As built", "information": "For information",
}
_NUMBER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,39}$")


def _clean_opt_str(val: Optional[str]) -> Optional[str]:
    cleaned = str(val or "").strip()
    return cleaned or None


def _clean_ref_links(links: Optional[list[str]]) -> list[str]:
    out = []
    for raw in (links or [])[:20]:
        s = str(raw or "").strip()
        if not s:
            continue
        if not (s.startswith("https://") or s.startswith("http://")):
            raise HTTPException(status_code=400, detail="Reference links must start with http:// or https://")
        out.append(s[:500])
    return out


class DrawingIn(FiniteModel):
    number: str = Field(min_length=1, max_length=40)
    title: str = Field(min_length=1, max_length=160)
    discipline: Literal[DISCIPLINES] = "Architecture"   # type: ignore[valid-type]
    category: Optional[Literal[CATEGORIES]] = None      # type: ignore[valid-type]
    scale: Optional[str] = Field(default=None, max_length=30)
    prepared_by: Optional[str] = Field(default=None, max_length=120)
    checked_by: Optional[str] = Field(default=None, max_length=120)
    related_drawing_ids: Optional[list[str]] = None


class DrawingUpdate(FiniteModel):
    number: Optional[str] = Field(default=None, min_length=1, max_length=40)
    title: Optional[str] = Field(default=None, min_length=1, max_length=160)
    discipline: Optional[Literal[DISCIPLINES]] = None   # type: ignore[valid-type]
    category: Optional[Literal[CATEGORIES]] = None      # type: ignore[valid-type]
    scale: Optional[str] = Field(default=None, max_length=30)
    prepared_by: Optional[str] = Field(default=None, max_length=120)
    checked_by: Optional[str] = Field(default=None, max_length=120)
    related_drawing_ids: Optional[list[str]] = None
    design_frozen: Optional[bool] = None
    archived: Optional[bool] = None


class DesignBriefIn(FiniteModel):
    property_subtype: Optional[str] = Field(default=None, max_length=80)
    carpet_area_sqft: Optional[float] = Field(default=None, ge=0, le=10_000_000)
    built_up_area_sqft: Optional[float] = Field(default=None, ge=0, le=10_000_000)
    style_preferences: Optional[str] = Field(default=None, max_length=300)
    objectives: Optional[str] = Field(default=None, max_length=2000)
    room_requirements: Optional[str] = Field(default=None, max_length=2000)
    functional_requirements: Optional[str] = Field(default=None, max_length=2000)
    target_budget: Optional[float] = Field(default=None, ge=0, le=10_000_000_000)
    target_timeline: Optional[str] = Field(default=None, max_length=160)
    reference_links: Optional[list[str]] = None
    notes: Optional[str] = Field(default=None, max_length=2000)


class RevisionIn(FiniteModel):
    file_id: str
    purpose: Literal[tuple(PURPOSES)] = "review"   # type: ignore[valid-type]
    issued_to: Optional[str] = Field(default=None, max_length=160)
    issued_on: Optional[str] = None
    note: Optional[str] = Field(default=None, max_length=500)


class DecisionIn(FiniteModel):
    decision: Literal["approved", "rejected", "commented"]
    comment: Optional[str] = Field(default=None, max_length=500)


def _require(user: dict, perm: str) -> None:
    if not has_permission(user, perm):
        raise HTTPException(status_code=403, detail=f"Missing permission: {perm}")


def next_revision(previous: Optional[str]) -> str:
    """A, B, ... Z, AA, AB ... (spreadsheet-style)."""
    if not previous:
        return "A"
    letters = [ord(c) - 64 for c in previous.upper() if "A" <= c <= "Z"]
    n = 0
    for x in letters:
        n = n * 26 + x
    n += 1
    out = ""
    while n:
        n, r = divmod(n - 1, 26)
        out = chr(65 + r) + out
    return out


def _clean_number(raw: str) -> str:
    number = re.sub(r"\s+", " ", str(raw or "")).strip().upper()
    if not _NUMBER.match(number):
        raise HTTPException(status_code=400, detail="Drawing number may use letters, digits, space, . _ / - (e.g. A-101)")
    return number


SITE_PURPOSES = ("construction", "as_built")


def site_copy(revs: list[dict]) -> Optional[dict]:
    """The revision the site should use: the latest construction / as-built
    issue that no later construction issue has replaced."""
    for r in reversed(revs or []):
        if r.get("purpose") in SITE_PURPOSES and r.get("status") not in ("superseded", "rejected"):
            return r
    return None


def is_superseded_file(revs: list[dict], rev: Optional[str]) -> bool:
    """Stamp a sheet SUPERSEDED unless it is the latest revision or the site copy."""
    if not revs or not rev:
        return False
    site = site_copy(revs)
    return rev != revs[-1].get("rev") and rev != (site or {}).get("rev")


def _shape(d: dict) -> dict:
    revs = d.get("revisions") or []
    current = revs[-1] if revs else None
    site = site_copy(revs)
    return {**d, "current": current, "revision_count": len(revs),
            "site_copy": site, "site_copy_differs": bool(site and current and site.get("rev") != current.get("rev"))}


async def _drawing(user: dict, drawing_id: str, perm: str) -> dict:
    d = await sdb.drawings.find_one({"id": drawing_id}, {"_id": 0})
    if not d:
        raise HTTPException(status_code=404, detail="Drawing not found")
    await get_visible_project(user, d["project_id"], permission=perm)
    return d


@router.get("/projects/{project_id}/drawings")
async def list_drawings(project_id: str, request: Request, include_archived: bool = False,
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require(user, "files.read")
    await get_visible_project(user, project_id)
    q = {"project_id": project_id}
    if not include_archived:
        q["archived"] = {"$ne": True}
    rows = await sdb.drawings.find(q, {"_id": 0}).sort("number", 1).to_list(MAX_LIST_ROWS)
    shaped = [_shape(d) for d in rows]
    counts = {"total": len(shaped), "approved": 0, "awaiting": 0, "construction": 0, "frozen": 0}
    for d in shaped:
        cur = d["current"] or {}
        if cur.get("status") == "approved":
            counts["approved"] += 1
        if cur.get("status") == "issued" and cur.get("purpose") in ("review", "approval"):
            counts["awaiting"] += 1
        if d.get("site_copy"):
            counts["construction"] += 1
        if d.get("design_frozen"):
            counts["frozen"] += 1
    return {"drawings": shaped, "counts": counts, "purposes": PURPOSES,
            "disciplines": list(DISCIPLINES), "categories": list(CATEGORIES)}


@router.post("/projects/{project_id}/drawings")
async def create_drawing(project_id: str, payload: DrawingIn, request: Request,
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require(user, "files.create")
    await get_visible_project(user, project_id)
    number = _clean_number(payload.number)
    if await sdb.drawings.find_one({"project_id": project_id, "number": number}, {"_id": 0, "id": 1}):
        raise HTTPException(status_code=409, detail=f"Drawing {number} already exists in this project")
    doc = {"id": new_id("drw_"), "project_id": project_id, "number": number,
           "title": payload.title.strip(), "discipline": payload.discipline,
           "category": payload.category, "scale": _clean_opt_str(payload.scale),
           "prepared_by": _clean_opt_str(payload.prepared_by),
           "checked_by": _clean_opt_str(payload.checked_by),
           "related_drawing_ids": [x for x in (payload.related_drawing_ids or [])[:20] if isinstance(x, str) and x],
           "design_frozen": False,
           "revisions": [], "rev_count": 0, "archived": False,
           "created_at": iso_now(), "created_by": user["user_id"], "created_by_name": user.get("name")}
    try:
        await sdb.drawings.insert_one(dict(doc))
    except DuplicateKeyError:
        raise HTTPException(status_code=409, detail=f"Drawing {number} already exists in this project")
    await audit(user, "drawing.create", target=doc["id"], target_type="drawing",
                meta={"project_id": project_id, "number": number})
    return _shape(doc)


@router.patch("/drawings/{drawing_id}")
async def update_drawing(drawing_id: str, payload: DrawingUpdate, request: Request,
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require(user, "files.create")
    d = await _drawing(user, drawing_id, "projects.read")
    patch = {k: v for k, v in payload.model_dump(exclude_unset=True).items() if v is not None}
    if "number" in patch:
        patch["number"] = _clean_number(patch["number"])
        clash = await sdb.drawings.find_one(
            {"project_id": d["project_id"], "number": patch["number"], "id": {"$ne": drawing_id}}, {"_id": 0, "id": 1})
        if clash:
            raise HTTPException(status_code=409, detail=f"Drawing {patch['number']} already exists in this project")
        if d.get("revisions") and patch["number"] != d["number"]:
            raise HTTPException(status_code=409, detail="This drawing has been issued; its number is fixed. Add a new drawing instead.")
    if "title" in patch:
        patch["title"] = patch["title"].strip()
    for opt_field in ("scale", "prepared_by", "checked_by"):
        if opt_field in patch:
            patch[opt_field] = _clean_opt_str(patch[opt_field])
    if "related_drawing_ids" in patch:
        patch["related_drawing_ids"] = [x for x in (patch["related_drawing_ids"] or [])[:20]
                                        if isinstance(x, str) and x and x != drawing_id]
    if "design_frozen" in patch:
        _require(user, "projects.update")
        if patch["design_frozen"]:
            patch["frozen_at"] = iso_now()
            patch["frozen_by"] = user["user_id"]
            patch["frozen_by_name"] = user.get("name")
        else:
            patch["frozen_at"] = None
            patch["frozen_by"] = None
            patch["frozen_by_name"] = None
    if not patch:
        return _shape(d)
    patch["updated_at"] = iso_now()
    await sdb.drawings.update_one({"id": drawing_id}, {"$set": patch})
    action = ("drawing.freeze" if patch.get("design_frozen") is True
              else "drawing.unfreeze" if patch.get("design_frozen") is False
              else "drawing.archive" if patch.get("archived")
              else "drawing.update")
    await audit(user, action, target=drawing_id,
                target_type="drawing", meta={k: v for k, v in patch.items() if k != "updated_at"})
    return _shape(await sdb.drawings.find_one({"id": drawing_id}, {"_id": 0}))


@router.delete("/drawings/{drawing_id}")
async def delete_drawing(drawing_id: str, request: Request,
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require(user, "files.create")
    d = await _drawing(user, drawing_id, "projects.read")
    if d.get("revisions"):
        raise HTTPException(status_code=409, detail="This drawing has issued revisions. Archive it instead so its history stays.")
    result = await sdb.drawings.delete_one({"id": drawing_id, "rev_count": {"$in": [0, None]}})
    if not result.deleted_count:
        raise HTTPException(status_code=409, detail="A revision was issued meanwhile. Archive it instead.")
    await audit(user, "drawing.delete", target=drawing_id, target_type="drawing", meta={"number": d.get("number")})
    return {"ok": True}


@router.post("/drawings/{drawing_id}/revisions")
async def issue_revision(drawing_id: str, payload: RevisionIn, request: Request,
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require(user, "files.create")
    d = await _drawing(user, drawing_id, "projects.read")
    if d.get("archived"):
        raise HTTPException(status_code=409, detail="Restore this drawing before issuing a revision")
    if d.get("design_frozen"):
        raise HTTPException(status_code=409, detail="This drawing is frozen. Unfreeze it before issuing a new revision.")
    f = await sdb.files.find_one({"id": payload.file_id}, {"_id": 0, "id": 1, "project_id": 1, "name": 1, "url": 1})
    if not f or f.get("project_id") != d["project_id"]:
        raise HTTPException(status_code=400, detail="Choose a file uploaded to this project")
    issued_on = payload.issued_on or business_today().isoformat()
    try:
        _date.fromisoformat(issued_on)
    except ValueError:
        raise HTTPException(status_code=400, detail="Issue date must be a date like 2026-11-09")
    revs = d.get("revisions") or []
    rev = {"rev": next_revision(revs[-1]["rev"] if revs else None), "file_id": f["id"], "file_name": f.get("name"),
           "file_url": f.get("url"), "purpose": payload.purpose, "issued_to": (payload.issued_to or "").strip() or None,
           "issued_on": issued_on, "note": (payload.note or "").strip() or None, "status": "issued",
           "created_at": iso_now(), "created_by": user["user_id"], "created_by_name": user.get("name")}
    # Compare-and-set on the revision count so two people cannot issue the same letter.
    new_revs = [dict(r) for r in revs]
    for_site = payload.purpose in SITE_PURPOSES
    for prev in new_revs:
        if prev.get("superseded_by") or prev.get("status") == "superseded":
            continue
        # A review/approval/information issue replaces earlier drafts but
        # leaves the construction set in force until a new one is issued.
        if prev.get("purpose") in SITE_PURPOSES and prev.get("status") != "rejected" and not for_site:
            continue
        prev["superseded_by"] = rev["rev"]
        if prev.get("status") != "rejected":
            prev["status"] = "superseded"
    new_revs.append(rev)
    updates = {"$set": {"revisions": new_revs, "rev_count": len(new_revs), "updated_at": iso_now()}}
    current = {"rev_count": len(revs)} if len(revs) else {"rev_count": {"$in": [0, None]}}
    result = await sdb.drawings.update_one({"id": drawing_id, **current}, updates)
    if not result.modified_count:
        raise HTTPException(status_code=409, detail="Someone issued a revision just now. Refresh and try again.")
    await audit(user, "drawing.revision.issue", target=drawing_id, target_type="drawing",
                meta={"number": d["number"], "rev": rev["rev"], "purpose": rev["purpose"], "file_id": f["id"]})
    from routes.approvals import close_for_drawing
    await close_for_drawing(drawing_id, f"Revision {rev['rev']} was issued")
    return _shape(await sdb.drawings.find_one({"id": drawing_id}, {"_id": 0}))


@router.post("/drawings/{drawing_id}/revisions/{rev}/decision")
async def decide_revision(drawing_id: str, rev: str, payload: DecisionIn, request: Request,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require(user, "projects.update")
    d = await _drawing(user, drawing_id, "projects.read")
    revs = d.get("revisions") or []
    if not revs or revs[-1]["rev"] != rev.upper():
        raise HTTPException(status_code=409, detail="Only the current revision can be approved or rejected")
    if revs[-1]["status"] != "issued":
        raise HTTPException(status_code=409, detail=f"Revision {rev.upper()} is already {revs[-1]['status']}")
    if payload.decision == "rejected" and not (payload.comment or "").strip():
        raise HTTPException(status_code=400, detail="Say what needs to change")
    i = len(revs) - 1
    result = await sdb.drawings.update_one(
        {"id": drawing_id, f"revisions.{i}.rev": revs[i]["rev"], f"revisions.{i}.status": "issued"},
        {"$set": {f"revisions.{i}.status": payload.decision, f"revisions.{i}.decision": payload.decision,
                  f"revisions.{i}.decided_at": iso_now(),
                  f"revisions.{i}.decided_by": user["user_id"], f"revisions.{i}.decided_by_name": user.get("name"),
                  f"revisions.{i}.comment": (payload.comment or "").strip() or None, "updated_at": iso_now()}})
    if not result.modified_count:
        raise HTTPException(status_code=409, detail="This revision changed meanwhile. Refresh and check.")
    await audit(user, f"drawing.revision.{payload.decision}", target=drawing_id, target_type="drawing",
                meta={"number": d["number"], "rev": revs[i]["rev"], "comment": payload.comment})
    from routes.approvals import close_for_drawing
    await close_for_drawing(drawing_id, f"Decided in the studio by {user.get('name') or 'the team'}",
                            rev=revs[i]["rev"], status="withdrawn")
    return _shape(await sdb.drawings.find_one({"id": drawing_id}, {"_id": 0}))


@router.get("/drawings/{drawing_id}/revisions/{rev}/file")
async def revision_file(drawing_id: str, rev: str, request: Request,
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    """Open one revision's file; superseded revisions come back stamped (core.stamp)."""
    user = await require_user(request, session_token, authorization)
    _require(user, "files.read")
    d = await _drawing(user, drawing_id, "projects.read")
    revs = d.get("revisions") or []
    r = next((x for x in revs if x.get("rev") == rev.upper()), None)
    if not r or not r.get("file_id"):
        raise HTTPException(status_code=404, detail="Revision not found")
    f = await sdb.files.find_one({"id": r["file_id"], "project_id": d["project_id"]}, {"_id": 0})
    from core.stamp import serve_drawing_file
    current = revs[-1].get("rev")
    return await serve_drawing_file(f, current, superseded=is_superseded_file(revs, r["rev"]))


@router.get("/projects/{project_id}/drawings/register.xlsx")
async def drawing_register_export(project_id: str, request: Request,
                                  session_token: Optional[str] = Cookie(default=None),
                                  authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require(user, "files.read")
    project = await get_visible_project(user, project_id, projection={"_id": 0, "id": 1, "name": 1})
    rows = await sdb.drawings.find({"project_id": project_id}, {"_id": 0}).sort("number", 1).to_list(MAX_LIST_ROWS)
    fmt = lambda iso: _date.fromisoformat(iso[:10]).strftime("%d/%m/%Y") if iso else ""   # noqa: E731
    register = [["Number", "Title", "Discipline", "Category", "Scale", "Prepared by", "Checked by",
                 "Current rev", "Purpose", "Status", "Frozen", "Issued on", "Issued to", "Archived"]]
    history = [["Number", "Rev", "Purpose", "Status", "Issued on", "Issued to", "File", "Decided by", "Comment / note"]]
    for d in rows:
        cur = (d.get("revisions") or [{}])[-1] if d.get("revisions") else {}
        register.append([d["number"], d.get("title"), d.get("discipline"), d.get("category") or "", d.get("scale"),
                         d.get("prepared_by") or "", d.get("checked_by") or "", cur.get("rev", "—"),
                         PURPOSES.get(cur.get("purpose"), ""), (cur.get("status") or "not issued").title(),
                         bool(d.get("design_frozen")), fmt(cur.get("issued_on")), cur.get("issued_to"),
                         bool(d.get("archived"))])
        for r in d.get("revisions") or []:
            status = r.get("status", "").title()
            if r.get("decision") and r.get("decision") != r.get("status"):
                status = f"{status} ({r['decision']})"     # e.g. "Superseded (approved)"
            history.append([d["number"], r["rev"], PURPOSES.get(r.get("purpose"), r.get("purpose")), status,
                            fmt(r.get("issued_on")), r.get("issued_to"), r.get("file_name"), r.get("decided_by_name"),
                            r.get("comment") or r.get("note")])
    data = build_xlsx([("Drawing register", register), ("Revision history", history)])
    name = f"drawing-register-{re.sub(r'[^A-Za-z0-9]+', '-', project.get('name') or project_id).strip('-')[:60]}.xlsx"
    return Response(content=data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": content_disposition("attachment", name)})


# ------------------------------------------------------------------
# Structured Design Brief (embedded on `projects.design_brief` so it
# inherits tenant isolation, visibility scope, archival & export).
# ------------------------------------------------------------------
@router.get("/projects/{project_id}/design-brief")
async def get_design_brief(project_id: str, request: Request,
                           session_token: Optional[str] = Cookie(default=None),
                           authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require(user, "projects.read")
    project = await get_visible_project(
        user, project_id, projection={"_id": 0, "id": 1, "name": 1, "design_brief": 1})
    return {"project_id": project_id, "design_brief": project.get("design_brief") or {}}


@router.put("/projects/{project_id}/design-brief")
async def save_design_brief(project_id: str, payload: DesignBriefIn, request: Request,
                            session_token: Optional[str] = Cookie(default=None),
                            authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require(user, "projects.update")
    await get_visible_project(user, project_id, projection={"_id": 0, "id": 1, "name": 1})
    raw = payload.model_dump()
    brief = {
        "property_subtype": _clean_opt_str(raw.get("property_subtype")),
        "carpet_area_sqft": raw.get("carpet_area_sqft"),
        "built_up_area_sqft": raw.get("built_up_area_sqft"),
        "style_preferences": _clean_opt_str(raw.get("style_preferences")),
        "objectives": _clean_opt_str(raw.get("objectives")),
        "room_requirements": _clean_opt_str(raw.get("room_requirements")),
        "functional_requirements": _clean_opt_str(raw.get("functional_requirements")),
        "target_budget": raw.get("target_budget"),
        "target_timeline": _clean_opt_str(raw.get("target_timeline")),
        "reference_links": _clean_ref_links(raw.get("reference_links")),
        "notes": _clean_opt_str(raw.get("notes")),
        "updated_at": iso_now(),
        "updated_by": user["user_id"],
        "updated_by_name": user.get("name"),
    }
    await sdb.projects.update_one({"id": project_id}, {"$set": {"design_brief": brief, "updated_at": brief["updated_at"]}})
    await audit(user, "project.design_brief.update", target=project_id, target_type="project",
                meta={"has_budget": brief["target_budget"] is not None, "links": len(brief["reference_links"])})
    return {"project_id": project_id, "design_brief": brief}
