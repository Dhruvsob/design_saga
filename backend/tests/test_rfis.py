"""Project RFIs: raise -> answer -> close / reopen, numbering, permissions, input checks and the
daily overdue reminder. Runs against the real test database, like test_snags.py."""

import asyncio
import os
import uuid

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient
from pydantic import ValidationError

from routes import notifications as rn
from routes import rfis as rf


def _rfi(**overrides):
    fields = {"subject": "Beam size at grid C3", "question": "Is the RCC beam 300x600 or 300x750?",
              "discipline": "Structure", "priority": "normal", "due_date": None,
              "assignee_user_id": None, "drawing_ref": None}
    fields.update(overrides)
    return rf.RFIIn(**fields)


def _status(action, note=None):
    return rf.RFIStatusIn(action=action, note=note)


def test_rfi_lifecycle_permissions_and_overdue_reminder(monkeypatch):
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
    outsider = {"org_id": org, "role": "Employee", "user_id": f"out_{org}", "name": "Outsider",
                "permissions": ["projects.read"]}
    current = {"user": pm}

    async def visible(_user, project_id, permission="projects.read", projection=None):
        return {"id": project_id}

    async def require(*_a, **_k):
        return current["user"]

    def has(user, permission):
        return permission in user["permissions"]

    def has_any(user, *names):
        return any(n in user["permissions"] for n in names)

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, scoped_db_module, audit_module, notif_module):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(rf, "get_visible_project", visible)
        monkeypatch.setattr(rf, "require_user", require)
        monkeypatch.setattr(rf, "has_permission", has)
        monkeypatch.setattr(rf, "has_any_permission", has_any)
        set_scope_from_user(pm)
        try:
            # Notices only reach people who exist in this company's users collection.
            await db.users.insert_many([
                {"user_id": pm["user_id"], "org_id": org, "name": "PM"},
                {"user_id": architect["user_id"], "org_id": org, "name": "Asha"},
            ])

            # Raise and assign: the person asked is told.
            first = await rf.raise_rfi("prj_1", _rfi(due_date="2099-12-31", assignee_user_id=architect["user_id"]),
                                       None, None, None)
            assert first["number"] == "RFI-001" and first["status"] == "open"
            assert first["assignee_name"] == "Asha" and first["overdue"] is False
            assert await db.notifications.count_documents(
                {"org_id": org, "kind": "rfi_assigned", "user_id": architect["user_id"]}) == 1

            # Outsiders cannot raise or answer.
            current["user"] = outsider
            with pytest.raises(HTTPException) as exc:
                await rf.raise_rfi("prj_1", _rfi(), None, None, None)
            assert exc.value.status_code == 403
            with pytest.raises(HTTPException) as exc:
                await rf.answer_rfi(first["id"], rf.RFIAnswerIn(answer="Not mine to answer"), None, None, None)
            assert exc.value.status_code == 403

            # The person asked answers in writing; the raiser is told.
            current["user"] = architect
            answered = await rf.answer_rfi(first["id"], rf.RFIAnswerIn(answer="Use 300x750, see revised S-102"),
                                           None, None, None)
            assert answered["status"] == "answered" and answered["answered_by_name"] == "Asha"
            assert await db.notifications.count_documents(
                {"org_id": org, "kind": "rfi_answered", "user_id": pm["user_id"]}) == 1
            with pytest.raises(HTTPException) as exc:           # answering is not closing
                await rf.change_rfi_status(first["id"], _status("close"), None, None, None)
            assert exc.value.status_code == 403

            # A manager closes it; a closed RFI is locked until reopened with a reason.
            current["user"] = pm
            closed = await rf.change_rfi_status(first["id"], _status("close"), None, None, None)
            assert closed["status"] == "closed" and closed["closed_by_name"] == "PM"
            with pytest.raises(HTTPException) as exc:
                await rf.edit_rfi(first["id"], rf.RFIUpdate(priority="high"), None, None, None)
            assert exc.value.status_code == 409
            current["user"] = architect
            with pytest.raises(HTTPException) as exc:
                await rf.answer_rfi(first["id"], rf.RFIAnswerIn(answer="Late answer"), None, None, None)
            assert exc.value.status_code == 409
            current["user"] = pm
            with pytest.raises(HTTPException):
                await rf.change_rfi_status(first["id"], _status("reopen"), None, None, None)
            reopened = await rf.change_rfi_status(first["id"], _status("reopen", "Answer does not cover the column"),
                                                  None, None, None)
            assert reopened["status"] == "answered" and reopened["reopen_count"] == 1
            assert [h["action"] for h in reopened["history"]] == ["raised", "answered", "closed", "reopened"]

            # Raised by mistake and never answered: removable. Answered or reopened: kept on record.
            current["user"] = architect
            mistake = await rf.raise_rfi("prj_1", _rfi(subject="Wrong sheet reference"), None, None, None)
            assert mistake["number"] == "RFI-002"
            await rf.delete_rfi(mistake["id"], None, None, None)
            assert await db.rfis.count_documents({"id": mistake["id"]}) == 0
            current["user"] = pm
            with pytest.raises(HTTPException) as exc:
                await rf.delete_rfi(first["id"], None, None, None)
            assert exc.value.status_code == 409

            # Withdrawn without an answer: the manager must say why. Edits belong to the raiser or a manager.
            open_one = await rf.raise_rfi("prj_1", _rfi(subject="Lift shaft dimension"), None, None, None)
            assert open_one["number"] == "RFI-003"
            edited = await rf.edit_rfi(open_one["id"], rf.RFIUpdate(subject="Lift shaft dimension, revised"),
                                       None, None, None)
            assert edited["subject"] == "Lift shaft dimension, revised"
            current["user"] = architect
            with pytest.raises(HTTPException) as exc:
                await rf.edit_rfi(open_one["id"], rf.RFIUpdate(priority="urgent"), None, None, None)
            assert exc.value.status_code == 403
            current["user"] = pm
            with pytest.raises(HTTPException) as exc:
                await rf.change_rfi_status(open_one["id"], _status("close"), None, None, None)
            assert exc.value.status_code == 400
            withdrawn = await rf.change_rfi_status(open_one["id"], _status("close", "Lift shaft no longer in scope"),
                                                   None, None, None)
            assert withdrawn["status"] == "closed" and withdrawn["history"][-1]["action"] == "withdrawn"

            # Overdue with no answer: one reminder per RFI per day through the daily scan.
            late = await rf.raise_rfi("prj_1", _rfi(subject="Stair riser height", due_date="2020-01-01",
                                                    assignee_user_id=architect["user_id"]), None, None, None)
            assert late["number"] == "RFI-004" and late["overdue"] is True
            assert (await rn.run_scan(org))["emitted"]["rfi_overdue"] == 1
            assert (await rn.run_scan(org))["emitted"]["rfi_overdue"] == 0
            reminders = [n async for n in db.notifications.find({"org_id": org, "kind": "rfi_overdue"})]
            assert len(reminders) == 1 and reminders[0]["user_id"] == architect["user_id"]
            assert reminders[0]["title"] == "RFI overdue · RFI-004"

            # The register counts what each tab needs.
            listed = await rf.list_rfis("prj_1", None, None, None)
            assert listed["counts"] == {"open": 1, "answered": 1, "closed": 1, "overdue": 1}
            assert sorted(r["number"] for r in listed["rfis"]) == ["RFI-001", "RFI-003", "RFI-004"]

            # Input checks.
            with pytest.raises(HTTPException) as exc:
                await rf.raise_rfi("prj_1", _rfi(assignee_user_id="ghost"), None, None, None)
            assert exc.value.status_code == 400
            with pytest.raises(ValidationError):    # the model refuses a non-date before the route runs
                _rfi(due_date="20-11-2026")
            with pytest.raises(HTTPException):      # and the route refuses one that gets through anyway
                rf._check_date("20-11-2026")
        finally:
            clear_scope()
            for name in ("rfis", "users", "employees", "audit_log", "counters", "notifications"):
                await db[name].delete_many({"org_id": org})
            client.close()

    asyncio.run(main())
