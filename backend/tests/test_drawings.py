"""Drawing register: numbering, revision letters, supersession, decisions, archive-not-delete."""

import asyncio
import os
import uuid

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

from routes import drawings as dr


def test_revision_letters_continue_like_spreadsheet_columns():
    assert [dr.next_revision(x) for x in (None, "A", "B", "Y", "Z", "AA", "AZ")] == ["A", "B", "C", "Z", "AA", "AB", "BA"]


def test_drawing_number_is_normalised_and_validated():
    assert dr._clean_number("  a-101 ") == "A-101"
    assert dr._clean_number("ID/02.3") == "ID/02.3"
    with pytest.raises(HTTPException):
        dr._clean_number("<script>")


def test_register_lifecycle(monkeypatch):
    import core.audit as audit_module
    import core.db as db_module
    import core.scoped_db as scoped_db_module
    from core.scoped_db import set_scope_from_user, clear_scope, sdb
    org = f"org_test_{uuid.uuid4().hex[:8]}"
    user = {"org_id": org, "role": "Admin", "user_id": f"u_{org}", "name": "Architect", "permissions": ["*.*"]}

    async def visible(_user, project_id, permission="projects.read", projection=None):
        found = await sdb.projects.find_one({"id": project_id}, projection or {"_id": 0})
        return found or {"id": project_id, "name": "Villa"}

    async def require(*_a, **_k):
        return user

    def run(coro):
        return coro

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, scoped_db_module, audit_module):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(dr, "get_visible_project", visible)
        monkeypatch.setattr(dr, "require_user", require)
        set_scope_from_user(user)
        try:
            await sdb.files.insert_many([
                {"id": f"f1_{org}", "project_id": "prj_1", "name": "plan-a.pdf", "url": "/api/files/f1/content"},
                {"id": f"f2_{org}", "project_id": "prj_1", "name": "plan-b.pdf", "url": "/api/files/f2/content"},
                {"id": f"fx_{org}", "project_id": "prj_other", "name": "x.pdf", "url": "/api/files/fx/content"},
            ])
            d = await dr.create_drawing("prj_1", dr.DrawingIn(number="a-101", title="Ground floor plan"), None)
            assert d["number"] == "A-101" and d["current"] is None
            with pytest.raises(HTTPException) as exc:
                await dr.create_drawing("prj_1", dr.DrawingIn(number="A-101", title="Dup"), None)
            assert exc.value.status_code == 409
            with pytest.raises(HTTPException):     # file from another project
                await dr.issue_revision(d["id"], dr.RevisionIn(file_id=f"fx_{org}"), None)

            a = await dr.issue_revision(d["id"], dr.RevisionIn(file_id=f"f1_{org}", purpose="approval", issued_to="Client"), None)
            assert a["current"]["rev"] == "A" and a["current"]["status"] == "issued"
            with pytest.raises(HTTPException):     # rejection needs a reason
                await dr.decide_revision(d["id"], "A", dr.DecisionIn(decision="rejected"), None)
            r = await dr.decide_revision(d["id"], "A", dr.DecisionIn(decision="rejected", comment="Move the kitchen"), None)
            assert r["current"]["status"] == "rejected"
            with pytest.raises(HTTPException):     # already decided
                await dr.decide_revision(d["id"], "A", dr.DecisionIn(decision="approved"), None)

            b = await dr.issue_revision(d["id"], dr.RevisionIn(file_id=f"f2_{org}", purpose="construction"), None)
            assert [x["rev"] for x in b["revisions"]] == ["A", "B"]
            assert b["revisions"][0]["status"] == "rejected" and b["revisions"][0]["superseded_by"] == "B"
            with pytest.raises(HTTPException):     # only the current revision can be decided
                await dr.decide_revision(d["id"], "A", dr.DecisionIn(decision="approved"), None)
            ok = await dr.decide_revision(d["id"], "b", dr.DecisionIn(decision="approved"), None)
            assert ok["current"]["status"] == "approved" and ok["current"]["decided_by_name"] == "Architect"
            # A newer revision for review (C) must not silently replace the
            # approved construction set (B): the site keeps building from B.
            c = await dr.issue_revision(d["id"], dr.RevisionIn(file_id=f"f2_{org}"), None)
            assert c["current"]["rev"] == "C" and c["current"]["purpose"] == "review"
            assert c["revisions"][1]["status"] == "approved" and not c["revisions"][1].get("superseded_by")
            assert c["site_copy"]["rev"] == "B" and c["site_copy_differs"] is True
            assert dr.is_superseded_file(c["revisions"], "B") is False
            assert dr.is_superseded_file(c["revisions"], "A") is True
            listed = await dr.list_drawings("prj_1", None)
            assert listed["counts"]["construction"] == 1
            # Issuing D for construction replaces both B and the C draft.
            dd = await dr.issue_revision(d["id"], dr.RevisionIn(file_id=f"f2_{org}", purpose="construction"), None)
            assert [x["status"] for x in dd["revisions"]] == ["rejected", "superseded", "superseded", "issued"]
            assert dd["revisions"][1]["superseded_by"] == "D" and dd["site_copy"]["rev"] == "D"
            assert dd["site_copy_differs"] is False
            assert dr.is_superseded_file(dd["revisions"], "B") is True

            with pytest.raises(HTTPException):     # number fixed once issued
                await dr.update_drawing(d["id"], dr.DrawingUpdate(number="A-102"), None)
            with pytest.raises(HTTPException):     # issued drawings are archived, not deleted
                await dr.delete_drawing(d["id"], None)
            await dr.update_drawing(d["id"], dr.DrawingUpdate(archived=True), None)
            listed = await dr.list_drawings("prj_1", None)
            assert listed["drawings"] == []
            listed = await dr.list_drawings("prj_1", None, include_archived=True)
            assert listed["drawings"][0]["revision_count"] == 4

            draft = await dr.create_drawing(
                "prj_1",
                dr.DrawingIn(
                    number="ID-01", title="Ceiling", discipline="Interior",
                    category="Ceiling Plan", prepared_by="Riya", checked_by="Dhruv",
                ),
                None,
            )
            assert draft["category"] == "Ceiling Plan" and draft["prepared_by"] == "Riya" and draft["checked_by"] == "Dhruv"
            frozen = await dr.update_drawing(draft["id"], dr.DrawingUpdate(design_frozen=True), None)
            assert frozen["design_frozen"] is True and frozen["frozen_by_name"] == "Architect"
            with pytest.raises(HTTPException) as fexc:   # frozen drawing refuses new revision
                await dr.issue_revision(draft["id"], dr.RevisionIn(file_id=f"f1_{org}"), None)
            assert fexc.value.status_code == 409
            unfrozen = await dr.update_drawing(draft["id"], dr.DrawingUpdate(design_frozen=False), None)
            assert unfrozen["design_frozen"] is False
            await dr.delete_drawing(draft["id"], None)
            assert await sdb.drawings.find_one({"id": draft["id"]}) is None

            # Design brief embedded on project + safe link validation
            await sdb.projects.insert_one({"id": "prj_1", "org_id": org, "name": "Villa"})
            saved_brief = await dr.save_design_brief(
                "prj_1",
                dr.DesignBriefIn(
                    property_subtype="4BHK Penthouse", carpet_area_sqft=3200,
                    style_preferences="Warm Minimalist", objectives="Quiet luxury home",
                    reference_links=["https://example.com/moodboard"],
                ),
                None,
            )
            assert saved_brief["design_brief"]["property_subtype"] == "4BHK Penthouse"
            loaded_brief = await dr.get_design_brief("prj_1", None)
            assert loaded_brief["design_brief"]["carpet_area_sqft"] == 3200
            with pytest.raises(HTTPException):
                await dr.save_design_brief(
                    "prj_1", dr.DesignBriefIn(reference_links=["javascript:alert(1)"]), None)

            resp = await dr.drawing_register_export("prj_1", None)
            assert resp.body[:2] == b"PK"
        finally:
            clear_scope()
            for name in ("drawings", "files", "audit_log", "projects"):
                await db[name].delete_many({"org_id": org})
            client.close()

    asyncio.run(main())
