"""Daily site reports (owner, 2026-12-04).

  GET    /projects/{id}/site-reports   the project's reports, newest first, with the
                                       photos of each day's site visits
  POST   /projects/{id}/site-reports   one report per project per day
  PATCH  /site-reports/{id}            change it (the author within 7 days, or a manager)
  DELETE /site-reports/{id}            remove it (the author within 7 days, or a manager)

A report says what happened on site that day: the weather, who worked (trade,
contractor and head count), the work done, materials received, hold-ups and
whether work stopped, visitors, progress, and the plan for the next day.

Photos are not uploaded twice. A report shows the photos of that day's site
visits on the project, only to people who may see those visits (the same rule
as the site visit list), through the existing private photo links.

Anyone who works on the project writes a report, the same rule as raising a
snag. The screen can copy a short update for the client, or open WhatsApp with
it; the update leaves out hold-ups and head counts.
"""
from datetime import date as _date, timedelta
from typing import List, Literal, Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request
from pydantic import Field
from pymongo.errors import DuplicateKeyError

from core.access_control import get_visible_project, merge_query
from core.audit import audit
from core.deps import require_user
from core.helpers import business_today, iso_now, new_id
from core.rbac import has_any_permission, has_permission
from core.scoped_db import sdb
from models.base import FiniteModel

router = APIRouter()

WEATHER = ("clear", "cloudy", "rain", "heavy_rain", "very_hot", "cold")
MAX_CREW_ROWS = 30
MAX_REPORTS = 60
MAX_PHOTOS_SHOWN = 12
EDIT_DAYS = 7
BACKDATE_DAYS = 90


class CrewRow(FiniteModel):
    trade: str = Field(min_length=1, max_length=60)
    count: int = Field(ge=0, le=500)
    contractor: Optional[str] = Field(default=None, max_length=80)


class SiteReportIn(FiniteModel):
    report_date: Optional[str] = Field(default=None, max_length=10)
    weather: Optional[Literal[WEATHER]] = None      # type: ignore[valid-type]
    crew: List[CrewRow] = Field(default_factory=list, max_length=MAX_CREW_ROWS)
    work_done: str = Field(min_length=3, max_length=3000)
    materials: Optional[str] = Field(default=None, max_length=1500)
    issues: Optional[str] = Field(default=None, max_length=1500)
    work_stopped: bool = False
    visitors: Optional[str] = Field(default=None, max_length=500)
    next_day_plan: Optional[str] = Field(default=None, max_length=1500)
    progress_pct: Optional[int] = Field(default=None, ge=0, le=100)


class SiteReportUpdate(FiniteModel):
    weather: Optional[Literal[WEATHER]] = None      # type: ignore[valid-type]
    crew: Optional[List[CrewRow]] = Field(default=None, max_length=MAX_CREW_ROWS)
    work_done: Optional[str] = Field(default=None, min_length=3, max_length=3000)
    materials: Optional[str] = Field(default=None, max_length=1500)
    issues: Optional[str] = Field(default=None, max_length=1500)
    work_stopped: Optional[bool] = None
    visitors: Optional[str] = Field(default=None, max_length=500)
    next_day_plan: Optional[str] = Field(default=None, max_length=1500)
    progress_pct: Optional[int] = Field(default=None, ge=0, le=100)


def _can_write(user: dict) -> bool:
    return has_any_permission(user, "tasks.create", "tasks.update", "projects.update")


def _require_write(user: dict) -> None:
    if not _can_write(user):
        raise HTTPException(status_code=403, detail="You cannot write site reports")


def _clean(value: Optional[str]) -> Optional[str]:
    return (value or "").strip() or None


def _crew(rows) -> list:
    out = []
    for row in rows or []:
        row = row if isinstance(row, dict) else row.model_dump()
        trade = str(row.get("trade") or "").strip()
        if trade:
            out.append({"trade": trade[:60], "count": int(row.get("count") or 0),
                        "contractor": _clean(row.get("contractor"))})
    return out


def _report_day(value: Optional[str]) -> str:
    today = business_today()
    if not value:
        return today.isoformat()
    try:
        day = _date.fromisoformat(value)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail="Report date must be a date like 2026-12-04") from exc
    if day > today:
        raise HTTPException(status_code=400, detail="A site report cannot be written for a future day")
    if day < today - timedelta(days=BACKDATE_DAYS):
        raise HTTPException(status_code=400, detail=f"A site report can be written for the last {BACKDATE_DAYS} days only")
    return day.isoformat()


def _editable(user: dict, report: dict) -> bool:
    if has_permission(user, "projects.update"):
        return True
    if report.get("created_by") != user["user_id"]:
        return False
    try:
        day = _date.fromisoformat(str(report.get("report_date")))
    except ValueError:
        return False
    return business_today() - day <= timedelta(days=EDIT_DAYS)


def _require_editable(user: dict, report: dict) -> None:
    if not _editable(user, report):
        raise HTTPException(status_code=403, detail=(
            f"Only the person who wrote it can change a report, for {EDIT_DAYS} days; after that, a manager can."))


async def _day_photos(user: dict, project_id: str, days: list) -> dict:
    """{day: [photo refs]} from the project's site visits that this person may see."""
    if not days or not has_any_permission(user, "attendance.read", "attendance.create",
                                          "attendance.update", "attendance.approve"):
        return {}
    from routes.site_visits import visit_scope
    scope, _ = await visit_scope(user)
    visits = await sdb.site_visits.find(
        merge_query({"project_id": project_id, "date": {"$in": days}}, scope),
        {"_id": 0, "id": 1, "date": 1, "employee_name": 1, "photos": 1},
    ).sort("check_in_at", 1).to_list(500)
    out: dict = {}
    for visit in visits:
        for photo in visit.get("photos") or []:
            out.setdefault(visit.get("date"), []).append({
                "visit_id": visit["id"], "photo_id": photo.get("id"), "caption": photo.get("caption"),
                "by": visit.get("employee_name")})
    return out


def _public(report: dict, user: dict, photos: Optional[list] = None) -> dict:
    out = {k: v for k, v in report.items() if k != "_id"}
    shown = photos or []
    out["photos"] = shown[:MAX_PHOTOS_SHOWN]
    out["photo_count"] = len(shown)
    out["can_edit"] = _editable(user, report)
    return out


async def _report(user: dict, report_id: str) -> dict:
    report = await sdb.site_reports.find_one({"id": report_id}, {"_id": 0})
    if not report:
        raise HTTPException(status_code=404, detail="Site report not found")
    await get_visible_project(user, report["project_id"], projection={"_id": 0, "id": 1})
    return report


async def _client_whatsapp(user: dict, project: dict) -> Optional[str]:
    """The client's WhatsApp number, only for people who may see client details."""
    if not project.get("client_id") or not has_permission(user, "clients.read"):
        return None
    client = await sdb.clients.find_one({"id": project["client_id"]}, {"_id": 0, "phone": 1})
    from routes.money_in import whatsapp_number
    return whatsapp_number((client or {}).get("phone"))


@router.get("/projects/{project_id}/site-reports")
async def list_site_reports(project_id: str, request: Request,
                            session_token: Optional[str] = Cookie(default=None),
                            authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    project = await get_visible_project(user, project_id,
                                        projection={"_id": 0, "id": 1, "name": 1, "client_id": 1})
    rows = await sdb.site_reports.find({"project_id": project_id}, {"_id": 0}) \
        .sort("report_date", -1).to_list(MAX_REPORTS)
    photos = await _day_photos(user, project_id, sorted({r["report_date"] for r in rows}
                                                        | {business_today().isoformat()}))
    return {"reports": [_public(r, user, photos.get(r["report_date"])) for r in rows],
            "today": business_today().isoformat(),
            "photos_today": len(photos.get(business_today().isoformat()) or []),
            "project_name": project.get("name"),
            "client_whatsapp": await _client_whatsapp(user, project),
            "can_write": _can_write(user)}


@router.post("/projects/{project_id}/site-reports")
async def add_site_report(project_id: str, payload: SiteReportIn, request: Request,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require_write(user)
    project = await get_visible_project(user, project_id, projection={"_id": 0, "id": 1, "name": 1})
    day = _report_day(payload.report_date)
    if await sdb.site_reports.find_one({"project_id": project_id, "report_date": day}, {"_id": 0, "id": 1}):
        raise HTTPException(status_code=409, detail="This day already has a site report. Open it and add to it.")
    crew = _crew(payload.crew)
    now = iso_now()
    doc = {"id": new_id("dsr_"), "project_id": project_id, "project_name": project.get("name"),
           "report_date": day, "weather": payload.weather, "crew": crew,
           "total_workers": sum(r["count"] for r in crew), "work_done": payload.work_done.strip(),
           "materials": _clean(payload.materials), "issues": _clean(payload.issues),
           "work_stopped": payload.work_stopped, "visitors": _clean(payload.visitors),
           "next_day_plan": _clean(payload.next_day_plan), "progress_pct": payload.progress_pct,
           "created_by": user["user_id"], "created_by_name": user.get("name"),
           "created_at": now, "updated_at": now}
    if len(doc["work_done"]) < 3:
        raise HTTPException(status_code=400, detail="Say what work was done, in at least 3 characters")
    try:
        await sdb.site_reports.insert_one(dict(doc))
    except DuplicateKeyError as exc:      # two people saving the same day at once
        raise HTTPException(status_code=409, detail="This day already has a site report. Open it and add to it.") from exc
    await audit(user, "site_report.add", target=doc["id"], target_type="site_report",
                meta={"project_id": project_id, "date": day, "workers": doc["total_workers"],
                      "work_stopped": doc["work_stopped"]})
    photos = await _day_photos(user, project_id, [day])
    return _public(doc, user, photos.get(day))


@router.patch("/site-reports/{report_id}")
async def edit_site_report(report_id: str, payload: SiteReportUpdate, request: Request,
                           session_token: Optional[str] = Cookie(default=None),
                           authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require_write(user)
    report = await _report(user, report_id)
    _require_editable(user, report)
    patch = payload.model_dump(exclude_unset=True)
    if "crew" in patch:
        patch["crew"] = _crew(patch["crew"])
        patch["total_workers"] = sum(r["count"] for r in patch["crew"])
    if "work_done" in patch:
        work = (patch["work_done"] or "").strip()
        if len(work) < 3:
            raise HTTPException(status_code=400, detail="Say what work was done, in at least 3 characters")
        patch["work_done"] = work
    for key in ("materials", "issues", "visitors", "next_day_plan"):
        if key in patch:
            patch[key] = _clean(patch[key])
    if "work_stopped" in patch and patch["work_stopped"] is None:
        patch.pop("work_stopped")
    if patch:
        patch["updated_at"] = iso_now()
        patch["updated_by_name"] = user.get("name")
        await sdb.site_reports.update_one({"id": report_id}, {"$set": patch})
        await audit(user, "site_report.update", target=report_id, target_type="site_report",
                    meta={"project_id": report["project_id"], "date": report["report_date"],
                          "fields": sorted(k for k in patch if k not in ("updated_at", "updated_by_name"))})
    merged = {**report, **patch}
    photos = await _day_photos(user, report["project_id"], [report["report_date"]])
    return _public(merged, user, photos.get(report["report_date"]))


@router.delete("/site-reports/{report_id}")
async def delete_site_report(report_id: str, request: Request,
                             session_token: Optional[str] = Cookie(default=None),
                             authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require_write(user)
    report = await _report(user, report_id)
    _require_editable(user, report)
    await sdb.site_reports.delete_one({"id": report_id})
    await audit(user, "site_report.delete", target=report_id, target_type="site_report",
                meta={"project_id": report["project_id"], "date": report["report_date"]})
    return {"ok": True}
