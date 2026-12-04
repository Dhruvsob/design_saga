"""Lessons learned on a project (owner, 2026-12-04).

  GET    /projects/{id}/lessons    this project's lessons, and lessons from earlier
                                   projects of the same type
  POST   /projects/{id}/lessons    record one
  PATCH  /lessons/{id}             change it (the author, or a manager)
  DELETE /lessons/{id}             remove it (the author, or a manager)
  GET    /lessons                  search every lesson on projects the person can see

A lesson is short: what happened (went well or to improve), its area, and what
to do next time. Anyone who works on the project can add one, the same rule as
raising a snag. Each lesson keeps the project's type, so a new Residential
project shows what earlier Residential projects taught.
"""
import re
from typing import Literal, Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Query, Request
from pydantic import Field

from core.access_control import get_visible_project, require_permission, visible_project_ids
from core.audit import audit
from core.deps import require_user
from core.helpers import iso_now, new_id
from core.rbac import has_any_permission, has_permission
from core.scoped_db import sdb
from models.base import FiniteModel

router = APIRouter()

CATEGORIES = ("design", "client", "cost", "schedule", "site", "vendor", "team", "other")
KINDS = ("went_well", "improve")
RELATED_LIMIT = 8
SEARCH_LIMIT = 200


class LessonIn(FiniteModel):
    kind: Literal[KINDS] = "improve"           # type: ignore[valid-type]
    category: Literal[CATEGORIES] = "other"    # type: ignore[valid-type]
    title: str = Field(min_length=3, max_length=200)
    detail: Optional[str] = Field(default=None, max_length=2000)
    next_time: Optional[str] = Field(default=None, max_length=1000)


class LessonUpdate(FiniteModel):
    kind: Optional[Literal[KINDS]] = None          # type: ignore[valid-type]
    category: Optional[Literal[CATEGORIES]] = None  # type: ignore[valid-type]
    title: Optional[str] = Field(default=None, min_length=3, max_length=200)
    detail: Optional[str] = Field(default=None, max_length=2000)
    next_time: Optional[str] = Field(default=None, max_length=1000)


def _can_write(user: dict) -> bool:
    return has_any_permission(user, "tasks.create", "tasks.update", "projects.update")


def _require_write(user: dict) -> None:
    if not _can_write(user):
        raise HTTPException(status_code=403, detail="You cannot record lessons")


def _clean(value: Optional[str]) -> Optional[str]:
    return (value or "").strip() or None


def _public(row: dict, user: dict) -> dict:
    out = {k: v for k, v in row.items() if k != "_id"}
    out["can_edit"] = row.get("created_by") == user["user_id"] or has_permission(user, "projects.update")
    return out


async def _lesson(user: dict, lesson_id: str) -> dict:
    row = await sdb.project_lessons.find_one({"id": lesson_id}, {"_id": 0})
    if not row:
        raise HTTPException(status_code=404, detail="Lesson not found")
    await get_visible_project(user, row["project_id"], projection={"_id": 0, "id": 1})
    return row


def _require_author_or_manager(user: dict, row: dict) -> None:
    if row.get("created_by") != user["user_id"] and not has_permission(user, "projects.update"):
        raise HTTPException(status_code=403, detail="Only the person who wrote it or a manager can change this lesson")


@router.get("/projects/{project_id}/lessons")
async def project_lessons(project_id: str, request: Request,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    project = await get_visible_project(user, project_id, projection={"_id": 0, "id": 1, "project_type": 1})
    rows = await sdb.project_lessons.find({"project_id": project_id}, {"_id": 0}) \
        .sort("created_at", -1).to_list(SEARCH_LIMIT)
    related = []
    project_type = project.get("project_type")
    if project_type:
        others = [pid for pid in await visible_project_ids(user) if pid != project_id]
        if others:
            related = await sdb.project_lessons.find(
                {"project_type": project_type, "project_id": {"$in": others}}, {"_id": 0},
            ).sort("created_at", -1).to_list(RELATED_LIMIT)
    return {"lessons": [_public(r, user) for r in rows],
            "related": [_public(r, user) for r in related],
            "project_type": project_type, "can_write": _can_write(user)}


@router.post("/projects/{project_id}/lessons")
async def add_lesson(project_id: str, payload: LessonIn, request: Request,
                     session_token: Optional[str] = Cookie(default=None),
                     authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require_write(user)
    project = await get_visible_project(user, project_id,
                                        projection={"_id": 0, "id": 1, "name": 1, "project_type": 1})
    title = payload.title.strip()
    if len(title) < 3:
        raise HTTPException(status_code=400, detail="Write the lesson in at least 3 characters")
    now = iso_now()
    doc = {"id": new_id("lsn_"), "project_id": project_id, "project_name": project.get("name"),
           "project_type": project.get("project_type"), "kind": payload.kind, "category": payload.category,
           "title": title, "detail": _clean(payload.detail), "next_time": _clean(payload.next_time),
           "created_by": user["user_id"], "created_by_name": user.get("name"),
           "created_at": now, "updated_at": now}
    await sdb.project_lessons.insert_one(dict(doc))
    await audit(user, "lesson.add", target=doc["id"], target_type="lesson",
                meta={"project_id": project_id, "kind": doc["kind"], "category": doc["category"]})
    return _public(doc, user)


@router.patch("/lessons/{lesson_id}")
async def edit_lesson(lesson_id: str, payload: LessonUpdate, request: Request,
                      session_token: Optional[str] = Cookie(default=None),
                      authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require_write(user)
    row = await _lesson(user, lesson_id)
    _require_author_or_manager(user, row)
    patch = payload.model_dump(exclude_unset=True)
    if "title" in patch:
        title = (patch["title"] or "").strip()
        if len(title) < 3:
            raise HTTPException(status_code=400, detail="Write the lesson in at least 3 characters")
        patch["title"] = title
    for key in ("detail", "next_time"):
        if key in patch:
            patch[key] = _clean(patch[key])
    for key in ("kind", "category"):
        if key in patch and patch[key] is None:
            patch.pop(key)
    if patch:
        patch["updated_at"] = iso_now()
        await sdb.project_lessons.update_one({"id": lesson_id}, {"$set": patch})
        await audit(user, "lesson.update", target=lesson_id, target_type="lesson",
                    meta={"project_id": row["project_id"], "fields": sorted(k for k in patch if k != "updated_at")})
    return _public({**row, **patch}, user)


@router.delete("/lessons/{lesson_id}")
async def delete_lesson(lesson_id: str, request: Request,
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require_write(user)
    row = await _lesson(user, lesson_id)
    _require_author_or_manager(user, row)
    await sdb.project_lessons.delete_one({"id": lesson_id})
    await audit(user, "lesson.delete", target=lesson_id, target_type="lesson",
                meta={"project_id": row["project_id"], "title": row.get("title")})
    return {"ok": True}


@router.get("/lessons")
async def search_lessons(request: Request,
                         q: Optional[str] = Query(None, max_length=100),
                         category: Optional[str] = Query(None, max_length=20),
                         kind: Optional[str] = Query(None, max_length=20),
                         project_type: Optional[str] = Query(None, max_length=60),
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    require_permission(user, "projects.read")
    ids = await visible_project_ids(user)
    if not ids:
        return {"lessons": []}
    query: dict = {"project_id": {"$in": ids}}
    if category in CATEGORIES:
        query["category"] = category
    if kind in KINDS:
        query["kind"] = kind
    if project_type:
        query["project_type"] = project_type
    words = (q or "").strip()
    if words:
        pattern = {"$regex": re.escape(words), "$options": "i"}
        query["$or"] = [{"title": pattern}, {"detail": pattern}, {"next_time": pattern}, {"project_name": pattern}]
    rows = await sdb.project_lessons.find(query, {"_id": 0}).sort("created_at", -1).to_list(SEARCH_LIMIT)
    return {"lessons": [_public(r, user) for r in rows]}
