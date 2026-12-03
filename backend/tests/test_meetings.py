"""Meeting minutes: record a draft, issue it (owned action items become tasks, owners and attendees
are told), tick actions through their linked tasks, and the lock and permission rules.
Runs against the real test database, like test_rfis.py."""

import asyncio
import os
import uuid

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient
from pydantic import ValidationError

from routes import meetings as mt


def _mtg(**overrides):
    fields = {"title": "Kitchen layout review", "meeting_type": "Client review", "meeting_date": "2026-12-03",
              "start_time": "11:00", "location": "Studio, Indiranagar", "agenda": "1. Layout\n2. Finishes",
              "attendees": [], "decisions": [], "actions": []}
    fields.update(overrides)
    return mt.MeetingIn(**fields)


def test_minutes_issue_into_tasks_lock_and_track(monkeypatch):
    import core.access_control as access_control_module
    import core.audit as audit_module
    import core.db as db_module
    import core.notifications as notif_module
    import core.scoped_db as scoped_db_module
    from core.scoped_db import clear_scope, set_scope_from_user

    org = f"org_test_{uuid.uuid4().hex[:8]}"
    pm = {"org_id": org, "role": "ProjectManager", "user_id": f"pm_{org}", "name": "PM",
          "permissions": ["projects.update", "tasks.create", "projects.read"]}
    architect = {"org_id": org, "role": "Employee", "user_id": f"arch_{org}", "name": "Asha",
                 "permissions": ["tasks.update", "projects.read"]}
    viewer = {"org_id": org, "role": "Employee", "user_id": f"view_{org}", "name": "Viewer",
              "permissions": ["projects.read"]}
    current = {"user": pm}

    async def visible(_user, project_id, permission="projects.read", projection=None):
        return {"id": project_id, "name": "Lake View Residence"}

    async def require(*_a, **_k):
        return current["user"]

    def has(user, permission):
        return permission in user["permissions"]

    def has_any(user, *names):
        return any(n in user["permissions"] for n in names)

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        # Task assignee lookups live in core.access_control (routes.tasks delegates there).
        for module in (db_module, scoped_db_module, audit_module, notif_module, access_control_module):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(mt, "get_visible_project", visible)
        monkeypatch.setattr(mt, "require_user", require)
        monkeypatch.setattr(mt, "has_permission", has)
        monkeypatch.setattr(mt, "has_any_permission", has_any)
        set_scope_from_user(pm)
        try:
            await db.users.insert_many([
                {"user_id": pm["user_id"], "org_id": org, "name": "PM"},
                {"user_id": architect["user_id"], "org_id": org, "name": "Asha"},
            ])

            # Input that must be refused before anything is stored.
            with pytest.raises(ValidationError):
                _mtg(meeting_type="Party")
            with pytest.raises(ValidationError):
                _mtg(meeting_date="03-12-2026")

            # Record a draft. Nothing is sent and no task exists yet.
            draft = await mt.create_meeting("prj_1", _mtg(
                attendees=[{"name": "Asha", "user_id": architect["user_id"]},
                           {"name": "Ravi Mehta", "organisation": "Client"}],
                decisions=[{"text": "Go with the oak veneer for the kitchen"}],
                actions=[{"text": "Send revised kitchen elevation", "owner_user_id": architect["user_id"],
                          "due_date": "2099-01-15"},
                         {"text": "Confirm the appliance list with the client"}]), None, None, None)
            assert draft["number"] == "MOM-001" and draft["status"] == "draft"
            assert draft["attendees"][0]["name"] == "Asha" and draft["attendees"][1]["user_id"] is None
            assert draft["actions"][0]["owner_name"] == "Asha" and draft["actions"][1]["owner_user_id"] is None
            assert await db.tasks.count_documents({"org_id": org}) == 0
            assert await db.notifications.count_documents({"org_id": org}) == 0

            # An owner must be someone in the company; a refused draft does not use up a number.
            with pytest.raises(HTTPException) as exc:
                await mt.create_meeting("prj_1", _mtg(actions=[{"text": "Ghost item", "owner_user_id": "ghost"}]),
                                        None, None, None)
            assert exc.value.status_code == 400
            with pytest.raises(HTTPException) as exc:
                await mt.create_meeting("prj_1", _mtg(start_time="25:99"), None, None, None)
            assert exc.value.status_code == 400

            # Only the organiser or a manager may change or issue a draft.
            current["user"] = architect
            with pytest.raises(HTTPException) as exc:
                await mt.edit_meeting(draft["id"], mt.MeetingUpdate(title="Changed by someone else"), None, None, None)
            assert exc.value.status_code == 403
            with pytest.raises(HTTPException) as exc:
                await mt.issue_meeting(draft["id"], None, None, None)
            assert exc.value.status_code == 403
            current["user"] = viewer                     # cannot record at all
            with pytest.raises(HTTPException) as exc:
                await mt.create_meeting("prj_1", _mtg(), None, None, None)
            assert exc.value.status_code == 403

            current["user"] = pm
            edited = await mt.edit_meeting(draft["id"], mt.MeetingUpdate(location="Client site, Whitefield"),
                                           None, None, None)
            assert edited["location"] == "Client site, Whitefield" and edited["number"] == "MOM-001"

            # Issue: owned action items become tasks, the owner and the attendee are told.
            issued = await mt.issue_meeting(draft["id"], None, None, None)
            assert issued["status"] == "issued"
            owned = issued["actions"][0]
            assert owned["task_id"] and owned["status"] == "open" and owned["task_lane"] == "todo"
            assert issued["actions"][1]["task_id"] is None
            task = await db.tasks.find_one({"id": owned["task_id"]}, {"_id": 0})
            assert task["title"] == "Send revised kitchen elevation"
            assert task["assignee_id"] == architect["user_id"] and task["due_date"] == "2099-01-15"
            assert task["status"] == "todo" and task["status_detail"] == "Pending"
            assert task["source"]["number"] == "MOM-001"
            assert await db.tasks.count_documents({"org_id": org}) == 1
            assert await db.notifications.count_documents(
                {"org_id": org, "kind": "task_assigned", "user_id": architect["user_id"]}) == 1
            assert await db.notifications.count_documents(
                {"org_id": org, "kind": "meeting", "user_id": architect["user_id"]}) == 1

            # Issued minutes are locked.
            for call in (lambda: mt.edit_meeting(draft["id"], mt.MeetingUpdate(title="Too late"), None, None, None),
                         lambda: mt.issue_meeting(draft["id"], None, None, None),
                         lambda: mt.delete_meeting(draft["id"], None, None, None)):
                with pytest.raises(HTTPException) as exc:
                    await call()
                assert exc.value.status_code == 409

            # The owner ticks the action and its task is done; an unowned action is for a manager.
            current["user"] = architect
            ticked = await mt.set_action_status(draft["id"], owned["id"], mt.ActionStatusIn(status="done"),
                                                None, None, None)
            assert ticked["actions"][0]["status"] == "done"
            done_task = await db.tasks.find_one({"id": owned["task_id"]}, {"_id": 0})
            assert done_task["status"] == "done" and done_task["status_detail"] == "Completed"
            with pytest.raises(HTTPException) as exc:
                await mt.set_action_status(draft["id"], issued["actions"][1]["id"], mt.ActionStatusIn(status="done"),
                                           None, None, None)
            assert exc.value.status_code == 403
            reopened = await mt.set_action_status(draft["id"], owned["id"], mt.ActionStatusIn(status="open"),
                                                  None, None, None)
            assert reopened["actions"][0]["status"] == "open"
            assert (await db.tasks.find_one({"id": owned["task_id"]}))["status"] == "todo"

            current["user"] = pm
            by_manager = await mt.set_action_status(draft["id"], issued["actions"][1]["id"],
                                                    mt.ActionStatusIn(status="done"), None, None, None)
            assert by_manager["actions"][1]["status"] == "done"

            # A task finished in the Tasks module shows as done in the minutes, and open again if it goes back.
            await db.tasks.update_one({"id": owned["task_id"]}, {"$set": {"status": "done"}})
            listed = await mt.list_meetings("prj_1", None, None, None)
            assert listed["meetings"][0]["actions"][0]["status"] == "done"
            await db.tasks.update_one({"id": owned["task_id"]}, {"$set": {"status": "review"}})
            listed = await mt.list_meetings("prj_1", None, None, None)
            assert listed["meetings"][0]["actions"][0]["status"] == "open"
            assert listed["meetings"][0]["actions"][0]["task_lane"] == "review"
            assert listed["counts"] == {"draft": 0, "issued": 1, "open_actions": 1}

            # Numbering continues; only a draft can be removed.
            second = await mt.create_meeting("prj_1", _mtg(title="Site visit debrief", meeting_type="Site meeting"),
                                             None, None, None)
            assert second["number"] == "MOM-002"
            assert await mt.delete_meeting(second["id"], None, None, None) == {"ok": True}
            assert await db.meetings.count_documents({"id": second["id"]}) == 0
        finally:
            clear_scope()
            for name in ("meetings", "tasks", "users", "audit_log", "counters", "notifications"):
                await db[name].delete_many({"org_id": org})
            client.close()

    asyncio.run(main())
