"""Overdue task escalation and assignee resolution for task reminders.

Escalation: 3 days late goes to the project manager (or the admins when there is
none), 7 days late to the admins and the manager. The assignees never get an
escalation, each level is sent once per task and due date, and a level is only
sent in its first week.

Assignee resolution: tasks made on the Tasks board store employee ids, so the
daily overdue reminder and the due-soon digest must resolve them to users.
"""
import asyncio
import copy
from datetime import date
from types import SimpleNamespace

import core.access_control as access_control
import core.collection_reminders as collection_reminders
import core.notifications as notifications_module
import core.task_escalation as te
import routes.notifications as notification_routes

TODAY = "2026-12-04"


# ---------------------------------------------------------------- in-memory database
def _match(doc, query):
    for key, cond in (query or {}).items():
        if key == "$or":
            if not any(_match(doc, alt) for alt in cond):
                return False
            continue
        if key == "$and":
            if not all(_match(doc, part) for part in cond):
                return False
            continue
        value = doc.get(key)
        if isinstance(cond, dict) and any(str(op).startswith("$") for op in cond):
            for op, arg in cond.items():
                if op == "$in" and value not in arg:
                    return False
                if op == "$nin" and value in arg:
                    return False
                if op == "$ne" and value == arg:
                    return False
                if op == "$exists" and (key in doc) != bool(arg):
                    return False
        elif value != cond:
            return False
    return True


class _Cursor:
    def __init__(self, rows):
        self._rows = rows

    def __aiter__(self):
        self._it = iter(copy.deepcopy(self._rows))
        return self

    async def __anext__(self):
        try:
            return next(self._it)
        except StopIteration as exc:
            raise StopAsyncIteration from exc


class _Collection:
    def __init__(self, rows=()):
        self.rows = [dict(r) for r in rows]
        self.queries = []

    def find(self, query=None, projection=None):
        self.queries.append(query)
        return _Cursor([r for r in self.rows if _match(r, query)])

    async def find_one(self, query=None, projection=None):
        self.queries.append(query)
        for row in self.rows:
            if _match(row, query):
                return copy.deepcopy(row)
        return None

    async def update_one(self, query, update, upsert=False):
        for row in self.rows:
            if _match(row, query):
                return SimpleNamespace(matched_count=1, upserted_id=None)
        if upsert:
            self.rows.append(copy.deepcopy(update.get("$setOnInsert") or {}))
            return SimpleNamespace(matched_count=0, upserted_id=query.get("dedup_id"))
        return SimpleNamespace(matched_count=0, upserted_id=None)


USERS = [
    {"user_id": "user_admin", "org_id": "org_a", "role": "Admin", "name": "Owner"},
    {"user_id": "user_dir", "org_id": "org_a", "role": "Director", "name": "Director"},
    {"user_id": "user_pm", "org_id": "org_a", "role": "Employee", "name": "Priya"},
    {"user_id": "user_asha", "org_id": "org_a", "role": "Employee", "name": "Asha"},
    {"user_id": "user_gone", "org_id": "org_a", "role": "Admin", "is_active": False},
    {"user_id": "user_b_admin", "org_id": "org_b", "role": "Admin", "name": "Other studio"},
]
PROJECTS = [
    {"id": "p_villa", "name": "Villa", "project_manager_id": "emp_pm"},
    {"id": "p_shop", "name": "Shop"},
    {"id": "p_old", "name": "Old", "project_manager_id": "user_pm"},
]
EMPLOYEES = [
    {"id": "emp_pm", "user_id": "user_pm", "email": "priya@studio.test"},
    {"id": "emp_asha", "user_id": "user_asha", "email": "asha@studio.test"},
    {"id": "emp_nolink", "email": "dev@studio.test"},
]


def _escalation_world(monkeypatch):
    sent = []

    async def fake_emit(user_ids, kind, title, body="", link=None, priority="normal",
                        meta=None, dedup_key=None, expires_at=None):
        sent.append({"user_ids": list(user_ids), "kind": kind, "title": title, "body": body,
                     "link": link, "priority": priority, "meta": meta, "dedup_key": dedup_key})
        return len(user_ids)

    monkeypatch.setattr(te, "emit", fake_emit)
    monkeypatch.setattr(te, "sdb", SimpleNamespace(
        projects=_Collection(PROJECTS), employees=_Collection(EMPLOYEES)))
    monkeypatch.setattr(te, "db", SimpleNamespace(users=_Collection(USERS)))
    return sent


def _task(**fields):
    base = {"id": "t1", "title": "Issue tender drawings", "due_date": "2026-12-01",
            "project_id": "p_villa", "project_name": "Villa", "assignee_name": "Asha"}
    base.update(fields)
    return base


def _run(overdue):
    return asyncio.run(te.escalate_overdue_tasks("org_a", TODAY, overdue))


# ---------------------------------------------------------------- the ladder
def test_days_late_and_escalation_ladder():
    assert te.days_late("2026-12-01", TODAY) == 3
    assert te.days_late("2026-12-01T09:00:00", TODAY) == 3
    assert te.days_late("", TODAY) is None
    assert te.days_late("not a date", TODAY) is None
    assert [te.escalation_level(d) for d in (None, 0, 2, 3, 6, 7, 13, 14, 40)] == [0, 0, 0, 1, 1, 2, 2, 0, 0]


def test_three_days_late_goes_to_the_project_manager_only(monkeypatch):
    sent = _escalation_world(monkeypatch)

    assert _run([(_task(), ["user_asha"])]) == 1

    assert sent == [{
        "user_ids": ["user_pm"], "kind": "task_escalation",
        "title": "Task 3 days overdue · Issue tender drawings",
        "body": "Asha · Villa · was due 01/12/2026",
        "link": "/tasks/t1", "priority": "high",
        "meta": {"task_id": "t1", "level": 1, "days_late": 3, "project_id": "p_villa"},
        "dedup_key": "task_escalation:t1:2026-12-01:1",
    }]


def test_without_a_manager_level_one_goes_to_this_studios_admins(monkeypatch):
    sent = _escalation_world(monkeypatch)

    _run([(_task(project_id="p_shop", project_name="Shop"), ["user_asha"])])

    assert sent[0]["user_ids"] == ["user_admin", "user_dir"]
    # Studio tasks with no project escalate the same way.
    sent.clear()
    _run([(_task(project_id=None, project_name=None), ["user_asha"])])
    assert sent[0]["user_ids"] == ["user_admin", "user_dir"]
    assert sent[0]["body"] == "Asha · was due 01/12/2026"


def test_a_manager_who_is_the_assignee_is_passed_over(monkeypatch):
    sent = _escalation_world(monkeypatch)

    _run([(_task(assignee_name="Priya"), ["user_pm"])])

    assert sent[0]["user_ids"] == ["user_admin", "user_dir"]


def test_seven_days_late_reaches_admins_and_manager_but_never_the_assignee(monkeypatch):
    sent = _escalation_world(monkeypatch)

    _run([(_task(due_date="2026-11-27", assignee_name="Owner"), ["user_admin"])])

    assert sent[0]["user_ids"] == ["user_dir", "user_pm"]
    assert sent[0]["title"] == "Task 7 days overdue · Issue tender drawings"
    assert sent[0]["dedup_key"] == "task_escalation:t1:2026-11-27:2"
    assert sent[0]["meta"]["level"] == 2


def test_no_escalation_outside_the_windows(monkeypatch):
    sent = _escalation_world(monkeypatch)

    count = _run([
        (_task(id="t_two", due_date="2026-12-02"), ["user_asha"]),     # 2 days late
        (_task(id="t_old", due_date="2026-11-20"), ["user_asha"]),     # 14 days late
        (_task(id="t_bad", due_date="someday"), ["user_asha"]),
        (_task(id=None), ["user_asha"]),
    ])

    assert count == 0
    assert sent == []


def test_older_projects_that_store_the_manager_as_a_user_id(monkeypatch):
    sent = _escalation_world(monkeypatch)

    _run([(_task(project_id="p_old", project_name="Old"), ["user_asha"])])

    assert sent[0]["user_ids"] == ["user_pm"]


def test_agency_tasks_name_the_agency(monkeypatch):
    sent = _escalation_world(monkeypatch)

    _run([(_task(task_type="vendor", assignee_name=None,
                 vendor_contact={"vendor_name": "Shah Fabricators"}), [])])

    assert sent[0]["body"] == "Agency: Shah Fabricators · Villa · was due 01/12/2026"
    assert sent[0]["user_ids"] == ["user_pm"]


def test_repeat_scans_do_not_repeat_an_escalation(monkeypatch):
    """Through the real emit(): the dedup key makes the second run a no-op."""
    _escalation_world(monkeypatch)
    monkeypatch.setattr(te, "emit", notifications_module.emit)
    notifications = _Collection()
    monkeypatch.setattr(notifications_module, "db", SimpleNamespace(
        users=_Collection(USERS), notifications=notifications,
        notification_preferences=_Collection()))

    first = _run([(_task(), ["user_asha"])])
    second = _run([(_task(), ["user_asha"])])

    assert (first, second) == (1, 0)
    assert [(n["user_id"], n["kind"]) for n in notifications.rows] == [("user_pm", "task_escalation")]
    # A new due date starts the ladder again.
    assert _run([(_task(due_date="2026-11-30"), ["user_asha"])]) == 1


def test_escalation_kind_is_known_and_stays_out_of_email():
    from core.email_outbox import EMAIL_KINDS

    assert "task_escalation" in notifications_module.VALID_KINDS
    assert notifications_module.NOTIFICATION_CATEGORY_BY_KIND["task_escalation"] == "tasks"
    assert "task_escalation" not in EMAIL_KINDS


# ---------------------------------------------------------------- assignee resolution
def test_task_assignees_resolve_from_employee_ids_user_ids_and_legacy_names(monkeypatch):
    users = _Collection(USERS + [{"user_id": "user_dev", "org_id": "org_a", "email": "dev@studio.test"}])
    monkeypatch.setattr(access_control, "db", SimpleNamespace(users=users))
    monkeypatch.setattr(access_control, "sdb", SimpleNamespace(employees=_Collection(EMPLOYEES)))
    resolve = access_control.task_assignee_user_ids

    # Board tasks: employee ids, including one linked only by email, and an
    # older object-shaped entry.
    assert asyncio.run(resolve("org_a", "emp_asha", ["emp_asha", "emp_nolink", {"id": "emp_pm"}])) \
        == ["user_asha", "user_dev", "user_pm"]
    # Self-created tasks store the user id.
    assert asyncio.run(resolve("org_a", "user_asha", [])) == ["user_asha"]
    # A user id from another studio is not resolved.
    assert asyncio.run(resolve("org_a", "user_b_admin", [])) == []

    async def legacy(org_id, name):
        return "user_asha" if (org_id, name) == ("org_a", "Asha") else None

    monkeypatch.setattr(access_control, "unique_legacy_assignee_user_id", legacy)
    assert asyncio.run(resolve("org_a", None, [], "Asha")) == ["user_asha"]
    assert asyncio.run(resolve("org_a", None, None, None)) == []


async def _zero(*_args, **_kwargs):
    return 0


def test_daily_scan_reminds_board_assignees_and_hands_late_tasks_to_escalation(monkeypatch):
    emitted, handed = [], []

    async def fake_emit(user_ids, kind, title, body="", **kwargs):
        emitted.append({"user_ids": list(user_ids), "kind": kind, "body": body})
        return len(user_ids)

    async def fake_resolve(org_id, assignee_id=None, assignees=None, assignee_name=None):
        return ["user_asha"] if "emp_asha" in [assignee_id, *(assignees or [])] else []

    async def fake_escalate(org_id, today, overdue):
        handed.append((org_id, today, [(t["id"], ids) for t, ids in overdue]))
        return 2

    monkeypatch.setattr(notification_routes, "business_today", lambda: date(2026, 12, 4))
    monkeypatch.setattr(notification_routes, "emit", fake_emit)
    monkeypatch.setattr(notification_routes, "emit_finance", _zero)
    monkeypatch.setattr(notification_routes, "close_stale_asks", _zero)
    monkeypatch.setattr(notification_routes, "task_assignee_user_ids", fake_resolve)
    monkeypatch.setattr(notification_routes, "escalate_overdue_tasks", fake_escalate)
    monkeypatch.setattr(collection_reminders, "refresh_all_open", _zero)
    monkeypatch.setattr(notification_routes, "sdb", SimpleNamespace(
        vendor_bills=_Collection(), invoices=_Collection(), payment_milestones=_Collection(),
        vendor_commissions=_Collection(), collection_receivables=_Collection(), rfis=_Collection(),
        tasks=_Collection([
            {"id": "t_board", "title": "Plan", "status": "todo", "due_date": "2026-12-01",
             "assignee_id": "emp_asha", "assignees": ["emp_asha"]},
            {"id": "t_yday", "title": "Brief", "status": "todo", "due_date": "2026-12-03",
             "assignees": ["emp_asha"]},
            {"id": "t_nobody", "title": "Survey", "status": "todo", "due_date": "2026-11-26"},
        ]),
    ))

    result = asyncio.run(notification_routes.run_scan("org_a"))

    overdue = [e for e in emitted if e["kind"] == "task_overdue"]
    assert [e["user_ids"] for e in overdue] == [["user_asha"], ["user_asha"]]
    assert overdue[0]["body"] == "Was due 01/12/2026"
    # Only tasks inside an escalation window are handed on, unassigned ones too.
    assert handed == [("org_a", "2026-12-04", [("t_board", ["user_asha"]), ("t_nobody", [])])]
    assert result["emitted"]["task_overdue"] == 2
    assert result["emitted"]["task_escalation"] == 2
