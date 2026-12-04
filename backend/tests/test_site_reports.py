"""Daily site reports (2026-12-04). Real test database, like test_plan_sent_invoices.py."""
import asyncio
import os
import uuid
from datetime import timedelta

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

from core.helpers import business_today
from routes import site_reports


def test_one_report_a_day_with_that_days_visit_photos(monkeypatch):
    import core.audit as audit_module
    import core.db as db_module
    import core.scoped_db as scoped_db_module
    from core.scoped_db import clear_scope, set_scope_from_user

    org = f"org_test_{uuid.uuid4().hex[:8]}"
    supervisor = {"org_id": org, "role": "Site Supervisor", "user_id": f"sup_{org}", "name": "Imran",
                  "permissions": ["projects.read", "tasks.create", "attendance.create", "clients.read"]}
    other = {"org_id": org, "role": "Site Supervisor", "user_id": f"oth_{org}", "name": "Kiran",
             "permissions": ["projects.read", "tasks.create", "attendance.create"]}
    manager = {"org_id": org, "role": "Admin", "user_id": f"mgr_{org}", "name": "Manager",
               "permissions": ["projects.read", "projects.update", "finance.read", "attendance.update"]}
    current = {"user": supervisor}

    async def as_user(*_a, **_k):
        return current["user"]

    def act(user):
        current["user"] = user
        set_scope_from_user(user)

    today = business_today()
    day = today.isoformat()

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, scoped_db_module, audit_module):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(site_reports, "require_user", as_user)
        act(supervisor)
        pid = f"prj_{org}"
        try:
            await db.projects.insert_one({"id": pid, "org_id": org, "name": "Shah Villa", "client_id": f"cli_{org}",
                                          "team_ids": [supervisor["user_id"], other["user_id"]]})
            await db.clients.insert_one({"id": f"cli_{org}", "org_id": org, "name": "Ritika", "phone": "98250 12345"})
            await db.site_visits.insert_many([
                {"id": f"sv1_{org}", "org_id": org, "project_id": pid, "date": day, "user_id": supervisor["user_id"],
                 "employee_name": "Imran", "check_in_at": "2026-12-04T04:00:00+00:00",
                 "photos": [{"id": "ph1", "caption": "Kitchen shutters"}, {"id": "ph2"}]},
                {"id": f"sv2_{org}", "org_id": org, "project_id": pid, "date": day, "user_id": other["user_id"],
                 "employee_name": "Kiran", "check_in_at": "2026-12-04T06:00:00+00:00", "photos": [{"id": "ph3"}]},
            ])

            report = await site_reports.add_site_report(pid, site_reports.SiteReportIn(
                weather="rain", work_done="  False ceiling framing in the living room  ",
                crew=[{"trade": "Carpenter", "count": 6, "contractor": "Raju & Sons"},
                      {"trade": "Electrician", "count": 2}, {"trade": "  ", "count": 9}],
                issues="Tiles short by 20 boxes", work_stopped=False, next_day_plan="Start the kitchen",
                progress_pct=45), None, None, None)
            assert report["report_date"] == day and report["total_workers"] == 8
            assert report["work_done"] == "False ceiling framing in the living room"
            # This person sees the photos of their own visit only; a manager sees every visit's.
            assert report["photo_count"] == 2 and report["photos"][0]["caption"] == "Kitchen shutters"

            with pytest.raises(HTTPException) as twice:
                await site_reports.add_site_report(pid, site_reports.SiteReportIn(work_done="Another one"),
                                                   None, None, None)
            assert twice.value.status_code == 409
            for bad in ((today + timedelta(days=1)).isoformat(), (today - timedelta(days=91)).isoformat()):
                with pytest.raises(HTTPException) as refused:
                    await site_reports.add_site_report(pid, site_reports.SiteReportIn(
                        report_date=bad, work_done="Some work"), None, None, None)
                assert refused.value.status_code == 400

            listed = await site_reports.list_site_reports(pid, None, None, None)
            assert listed["today"] == day and listed["photos_today"] == 2 and listed["can_write"]
            assert listed["client_whatsapp"] == "919825012345"

            # Someone else on the team cannot change it; a manager can, any time.
            act(other)
            with pytest.raises(HTTPException) as not_theirs:
                await site_reports.edit_site_report(report["id"], site_reports.SiteReportUpdate(work_done="Changed"),
                                                    None, None, None)
            assert not_theirs.value.status_code == 403
            assert (await site_reports.list_site_reports(pid, None, None, None))["client_whatsapp"] is None
            act(manager)
            edited = await site_reports.edit_site_report(report["id"], site_reports.SiteReportUpdate(
                crew=[{"trade": "Carpenter", "count": 4}], work_stopped=True), None, None, None)
            assert edited["total_workers"] == 4 and edited["work_stopped"] and edited["photo_count"] == 3

            # The author may change a report for 7 days; after that only a manager.
            act(supervisor)
            old_day = (today - timedelta(days=8)).isoformat()
            old = await site_reports.add_site_report(pid, site_reports.SiteReportIn(
                report_date=old_day, work_done="Back-filled report"), None, None, None)
            assert not old["can_edit"]
            with pytest.raises(HTTPException) as too_late:
                await site_reports.delete_site_report(old["id"], None, None, None)
            assert too_late.value.status_code == 403
            act(manager)
            await site_reports.delete_site_report(old["id"], None, None, None)
            assert await db.site_reports.count_documents({"org_id": org}) == 1
            actions = sorted({a["action"] async for a in db.audit_log.find({"org_id": org}, {"_id": 0})})
            assert actions == ["site_report.add", "site_report.delete", "site_report.update"]
        finally:
            clear_scope()
            for name in ("projects", "clients", "site_visits", "site_reports", "audit_log"):
                await db[name].delete_many({"org_id": org})
            await db.audit_chain.delete_many({"chain": org})
            client.close()

    asyncio.run(main())
