"""Escalation of overdue tasks, sent by the daily notification scan.

A task that stays late is raised to the people who can unblock it:

* level 1, from 3 days after the due date: the manager of the task's project.
  When the project has no manager, or the manager is the person the task is
  assigned to, it goes to the studio admins (Admin and Director) instead.
* level 2, from 7 days after the due date: the admins, and the project manager.

The people the task is assigned to never get an escalation; they already get
the daily overdue reminder. Each level is sent once per task and due date (the
dedup key holds both), so the scan can run any number of times, and moving the
due date starts the ladder again.

A level is only sent in its first week (level 1 from day 3 to day 6, level 2
from day 7 to day 13). The daily scan always reaches a task inside that window,
and tasks that were already long overdue when escalation was switched on do not
flood the bell on the first run.

Escalations stay in the bell. They are not emailed: email reminders only go to
the person they are about (see core.email_outbox.EMAIL_KINDS).
"""
from __future__ import annotations

from datetime import date
from typing import Iterable, Optional

from core.db import db
from core.notifications import emit
from core.scoped_db import sdb
from core.tenancy import scoped_org_query

# (level, first day late, last day late)
LEVELS = ((1, 3, 6), (2, 7, 13))
ADMIN_ROLES = ("Admin", "Director")


def days_late(due_date, today: str) -> Optional[int]:
    """Whole days between the due date and today; None when either is not a date."""
    try:
        due = date.fromisoformat(str(due_date or "")[:10])
        return (date.fromisoformat(str(today or "")[:10]) - due).days
    except ValueError:
        return None


def escalation_level(late: Optional[int]) -> int:
    """The level due for a task this many days late, or 0 for none."""
    if late is None:
        return 0
    for level, first_day, last_day in LEVELS:
        if first_day <= late <= last_day:
            return level
    return 0


def _dmy(value) -> str:
    v = str(value or "")[:10]
    return f"{v[8:10]}/{v[5:7]}/{v[0:4]}" if len(v) == 10 else v


async def _admin_user_ids(org_id: str) -> list[str]:
    ids = set()
    async for u in db.users.find(
            scoped_org_query(org_id, {"role": {"$in": list(ADMIN_ROLES)}, "is_active": {"$ne": False}}),
            {"_id": 0, "user_id": 1}):
        if u.get("user_id"):
            ids.add(u["user_id"])
    return sorted(ids)


async def _project_manager_user_id(org_id: str, project_id: Optional[str], cache: dict) -> Optional[str]:
    """The user who manages a project. `project_manager_id` is normally an
    employee id; older projects may hold a user id (core.refs accepts both)."""
    if not project_id:
        return None
    if project_id in cache:
        return cache[project_id]
    user_id = None
    project = await sdb.projects.find_one({"id": project_id}, {"_id": 0, "project_manager_id": 1})
    manager = (project or {}).get("project_manager_id")
    if manager:
        employee = await sdb.employees.find_one({"id": manager}, {"_id": 0, "user_id": 1, "email": 1})
        if employee:
            user_id = employee.get("user_id")
            if not user_id and employee.get("email"):
                found = await db.users.find_one(
                    scoped_org_query(org_id, {"email": employee["email"]}), {"_id": 0, "user_id": 1})
                user_id = (found or {}).get("user_id")
        else:
            found = await db.users.find_one(
                scoped_org_query(org_id, {"user_id": manager}), {"_id": 0, "user_id": 1})
            user_id = (found or {}).get("user_id")
    cache[project_id] = user_id
    return user_id


def _owner_label(task: dict) -> str:
    if task.get("task_type") == "vendor":
        vendor = task.get("vendor_name") or (task.get("vendor_contact") or {}).get("vendor_name")
        if vendor:
            return f"Agency: {vendor}"
    return task.get("assignee_name") or "No one assigned"


async def escalate_overdue_tasks(org_id: str, today: str,
                                 overdue: Iterable[tuple[dict, list]]) -> int:
    """Send the escalations due today. `overdue` holds each overdue task with the
    user ids of its assignees, as the daily scan resolved them. Returns the
    number of notices written."""
    sent = 0
    managers: dict = {}
    admins: Optional[list[str]] = None
    for task, assignee_ids in overdue:
        late = days_late(task.get("due_date"), today)
        level = escalation_level(late)
        if not level or not task.get("id"):
            continue
        assignees = set(assignee_ids or [])
        manager = await _project_manager_user_id(org_id, task.get("project_id"), managers)
        if manager in assignees:
            manager = None
        if level == 2 or not manager:
            if admins is None:
                admins = await _admin_user_ids(org_id)
        if level == 1:
            recipients = {manager} if manager else set(admins or [])
        else:
            recipients = set(admins or []) | ({manager} if manager else set())
        recipients -= assignees
        recipients.discard(None)
        if not recipients:
            continue
        due = str(task.get("due_date"))[:10]
        title = (task.get("title") or "Task")[:60]
        project = task.get("project_name")
        body = " · ".join(filter(None, [_owner_label(task), project, f"was due {_dmy(due)}"]))
        sent += await emit(
            sorted(recipients), "task_escalation",
            f"Task {late} days overdue · {title}", body,
            link=f"/tasks/{task['id']}", priority="high",
            meta={"task_id": task["id"], "level": level, "days_late": late,
                  "project_id": task.get("project_id")},
            dedup_key=f"task_escalation:{task['id']}:{due}:{level}",
        )
    return sent
