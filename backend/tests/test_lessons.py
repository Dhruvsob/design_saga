"""Lessons learned on a project (2026-12-04). Real test database, like
test_plan_sent_invoices.py."""
import asyncio
import os
import uuid

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

from routes import lessons


def test_lessons_are_kept_shared_by_project_type_and_searchable(monkeypatch):
    import core.audit as audit_module
    import core.db as db_module
    import core.scoped_db as scoped_db_module
    from core.scoped_db import clear_scope, set_scope_from_user

    org = f"org_test_{uuid.uuid4().hex[:8]}"
    manager = {"org_id": org, "role": "Admin", "user_id": f"mgr_{org}", "name": "Manager",
               "permissions": ["projects.read", "projects.update", "finance.read"]}   # sees every project
    staff = {"org_id": org, "role": "Designer", "user_id": f"stf_{org}", "name": "Asha",
             "permissions": ["projects.read", "tasks.create"]}
    colleague = {"org_id": org, "role": "Designer", "user_id": f"col_{org}", "name": "Ravi",
                 "permissions": ["projects.read", "tasks.create"]}
    viewer = {"org_id": org, "role": "Viewer", "user_id": f"vw_{org}", "name": "Viewer",
              "permissions": ["projects.read"]}
    current = {"user": manager}

    async def as_user(*_a, **_k):
        return current["user"]

    def act(user):
        current["user"] = user
        set_scope_from_user(user)

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, scoped_db_module, audit_module):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(lessons, "require_user", as_user)
        act(manager)
        team = [staff["user_id"], colleague["user_id"], viewer["user_id"]]
        try:
            await db.projects.insert_many([
                {"id": f"p1_{org}", "org_id": org, "name": "Shah Villa", "project_type": "Residential", "team_ids": team},
                {"id": f"p2_{org}", "org_id": org, "name": "Mehta Flat", "project_type": "Residential", "team_ids": []},
                {"id": f"p3_{org}", "org_id": org, "name": "Cafe Brew", "project_type": "Retail", "team_ids": team},
                {"id": f"p4_{org}", "org_id": org, "name": "Patel Home", "project_type": "Residential", "team_ids": team},
            ])
            p1, p2, p3, p4 = (f"p{n}_{org}" for n in (1, 2, 3, 4))

            older = await lessons.add_lesson(p2, lessons.LessonIn(
                kind="improve", category="vendor", title="Order the kitchen shutters before civil work ends",
                next_time="Place the order at the tender stage"), None, None, None)
            await lessons.add_lesson(p3, lessons.LessonIn(title="Retail signage needs landlord approval"),
                                     None, None, None)
            assert older["project_type"] == "Residential" and older["project_name"] == "Mehta Flat"

            act(staff)
            mine = await lessons.add_lesson(p1, lessons.LessonIn(
                kind="went_well", category="client", title="  Weekly site walk with the client kept approvals fast  "),
                None, None, None)
            assert mine["title"] == "Weekly site walk with the client kept approvals fast" and mine["can_edit"]

            # A new Residential project shows what earlier Residential projects taught,
            # but only from projects this person can see.
            seen = await lessons.project_lessons(p4, None, None, None)
            assert [r["id"] for r in seen["related"]] == [mine["id"]]
            act(manager)
            seen = await lessons.project_lessons(p4, None, None, None)
            assert {r["id"] for r in seen["related"]} == {mine["id"], older["id"]}     # not the Retail one

            # Only the author or a manager changes a lesson; a viewer cannot add one.
            act(colleague)
            with pytest.raises(HTTPException) as not_theirs:
                await lessons.edit_lesson(mine["id"], lessons.LessonUpdate(title="Changed"), None, None, None)
            assert not_theirs.value.status_code == 403
            act(viewer)
            with pytest.raises(HTTPException) as cannot:
                await lessons.add_lesson(p1, lessons.LessonIn(title="Nope nope"), None, None, None)
            assert cannot.value.status_code == 403
            assert not (await lessons.project_lessons(p1, None, None, None))["can_write"]
            act(manager)
            edited = await lessons.edit_lesson(mine["id"], lessons.LessonUpdate(category="site", detail="  "),
                                               None, None, None)
            assert edited["category"] == "site" and edited["detail"] is None

            found = (await lessons.search_lessons(None, q="kitchen", category=None, kind=None, project_type=None,
                                                  session_token=None, authorization=None))["lessons"]
            assert [r["id"] for r in found] == [older["id"]]
            found = (await lessons.search_lessons(None, q=None, category=None, kind="went_well",
                                                  project_type="Residential", session_token=None,
                                                  authorization=None))["lessons"]
            assert [r["id"] for r in found] == [mine["id"]]
            act(staff)                                         # p2 is not this person's project
            found = (await lessons.search_lessons(None, q="kitchen", category=None, kind=None, project_type=None,
                                                  session_token=None, authorization=None))["lessons"]
            assert found == []
            with pytest.raises(HTTPException) as hidden:
                await lessons.project_lessons(p2, None, None, None)
            assert hidden.value.status_code == 404

            await lessons.delete_lesson(mine["id"], None, None, None)
            assert await db.project_lessons.count_documents({"id": mine["id"]}) == 0
            actions = sorted({a["action"] async for a in db.audit_log.find({"org_id": org}, {"_id": 0})})
            assert actions == ["lesson.add", "lesson.delete", "lesson.update"]
        finally:
            clear_scope()
            for name in ("projects", "project_lessons", "audit_log"):
                await db[name].delete_many({"org_id": org})
            await db.audit_chain.delete_many({"chain": org})
            client.close()

    asyncio.run(main())
