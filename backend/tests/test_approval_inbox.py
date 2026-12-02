"""Approval asks: decided items close their bell notices, stale asks are
reconciled, late/correction notices keep their own kinds, and the approval
inbox lists only what is still waiting.

Runs the real functions against a small in-memory collection fake, so no
database server is needed.
"""
import asyncio
import copy
import re
from types import SimpleNamespace

import core.notifications as notifications
import routes.attendance as att

TODAY = "2026-11-19"
YESTERDAY = "2026-11-18"

_MISSING = object()


# ---------------------------------------------------------------- fake Mongo
def _value(doc, key):
    cur = doc
    for part in key.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return _MISSING
        cur = cur[part]
    return cur


def _match(doc, query):
    for key, cond in (query or {}).items():
        if key == "$or":
            if not any(_match(doc, sub) for sub in cond):
                return False
            continue
        val = _value(doc, key)
        present = None if val is _MISSING else val
        if isinstance(cond, dict) and cond and all(k.startswith("$") for k in cond):
            for op, arg in cond.items():
                if op == "$in":
                    ok = present in arg
                elif op == "$nin":
                    ok = present not in arg
                elif op == "$ne":
                    ok = present != arg
                elif op == "$exists":
                    ok = (val is not _MISSING) == bool(arg)
                elif op == "$regex":
                    ok = isinstance(present, str) and re.search(arg, present) is not None
                else:
                    raise AssertionError(f"unsupported operator {op}")
                if not ok:
                    return False
        elif present != cond:
            return False
    return True


def _apply(doc, update, *, inserting=False):
    for op, fields in update.items():
        if op == "$set" or (op == "$setOnInsert" and inserting):
            doc.update(copy.deepcopy(fields))


class _Res:
    def __init__(self, matched=0, modified=0, upserted_id=None):
        self.matched_count = matched
        self.modified_count = modified
        self.upserted_id = upserted_id


class _Cursor:
    def __init__(self, rows):
        self.rows = rows

    def sort(self, key, direction=1):
        self.rows = sorted(self.rows, key=lambda r: (r.get(key) is None, r.get(key) or ""),
                           reverse=direction == -1)
        return self

    def limit(self, n):
        self.rows = self.rows[:n]
        return self

    async def to_list(self, n=None):
        return copy.deepcopy(self.rows[:n] if n else self.rows)

    def __aiter__(self):
        self._it = iter(copy.deepcopy(self.rows))
        return self

    async def __anext__(self):
        try:
            return next(self._it)
        except StopIteration:
            raise StopAsyncIteration


class _Coll:
    def __init__(self, rows=()):
        self.rows = [copy.deepcopy(r) for r in rows]

    def find(self, q=None, _p=None):
        return _Cursor([copy.deepcopy(r) for r in self.rows if _match(r, q or {})])

    async def find_one(self, q=None, _p=None):
        return next((copy.deepcopy(r) for r in self.rows if _match(r, q or {})), None)

    async def count_documents(self, q=None):
        return sum(1 for r in self.rows if _match(r, q or {}))

    async def insert_one(self, doc):
        self.rows.append(copy.deepcopy(doc))

    async def insert_many(self, docs):
        self.rows.extend(copy.deepcopy(d) for d in docs)

    async def update_one(self, q, update, upsert=False):
        for r in self.rows:
            if _match(r, q):
                _apply(r, update)
                return _Res(1, 1)
        if upsert:
            new = {k: v for k, v in q.items() if not k.startswith("$") and not isinstance(v, dict)}
            _apply(new, update, inserting=True)
            self.rows.append(new)
            return _Res(0, 0, upserted_id=new.get("id") or "new")
        return _Res()

    async def update_many(self, q, update):
        n = 0
        for r in self.rows:
            if _match(r, q):
                _apply(r, update)
                n += 1
        return _Res(n, n)


def _notice(nid, org, user, kind, **extra):
    row = {"id": nid, "org_id": org, "user_id": user, "kind": kind, "read": False,
           "meta": {}, "dedup_key": None}
    row.update(extra)
    return row


def _read(store, nid):
    return next(r for r in store.rows if r["id"] == nid)["read"]


# ---------------------------------------------------------------- emit kinds
def test_late_and_correction_notices_keep_their_kind_and_preferences(monkeypatch):
    import core.scoped_db as scoped
    monkeypatch.setattr(scoped, "current_org_id", lambda: None)
    users = _Coll([{"user_id": "u1", "org_id": "org_a", "is_active": True, "approval_status": "approved"},
                   {"user_id": "u2", "org_id": "org_a", "is_active": True, "approval_status": "approved"}])
    prefs = _Coll([{"user_id": "u2", "org_id": "org_a", "attendance": False}])
    store = _Coll([])
    fake = SimpleNamespace(users=users, notification_preferences=prefs, notifications=store)
    monkeypatch.setattr(notifications, "db", fake)

    asyncio.run(notifications.emit(["u1", "u2"], "late_decided", "Late arrival approved",
                                   meta={"attendance_id": "att_1"}))
    asyncio.run(notifications.emit(["u1", "u2"], "attendance_correction", "Attendance correction: A",
                                   meta={"correction_id": "corr_1"}))

    kinds = sorted((r["user_id"], r["kind"]) for r in store.rows)
    # Before this fix both kinds were coerced to "info" (mandatory, so they ignored
    # preferences). Now they are real kinds: u2 switched attendance off, so only u1 gets them.
    assert kinds == [("u1", "attendance_correction"), ("u1", "late_decided")]


# ---------------------------------------------------------------- closing asks
def _ask_store():
    return _Coll([
        _notice("n_leave_hr1", "org_a", "hr1", "leave_request", meta={"leave_id": "lv_1"}),
        _notice("n_leave_hr2", "org_a", "hr2", "leave_request", meta={"leave_id": "lv_1"}),
        _notice("n_leave_other", "org_a", "hr1", "leave_request", meta={"leave_id": "lv_2"}),
        _notice("n_leave_decided", "org_a", "emp1", "leave_decided", meta={"leave_id": "lv_1"}),
        _notice("n_att_ask", "org_a", "hr1", "attendance_pending", meta={"attendance_id": "att_1"}),
        _notice("n_leave_orgb", "org_b", "hr9", "leave_request", meta={"leave_id": "lv_1"}),
    ])


def test_deciding_a_leave_closes_every_approver_ask_for_that_leave_only(monkeypatch):
    store = _ask_store()
    monkeypatch.setattr(notifications, "db", SimpleNamespace(notifications=store))

    closed = asyncio.run(notifications.close_approval_notices("org_a", leave_id="lv_1"))

    assert closed == 2
    assert _read(store, "n_leave_hr1") and _read(store, "n_leave_hr2")
    assert not _read(store, "n_leave_other")        # another leave stays open
    assert not _read(store, "n_leave_decided")      # the employee's decision notice is not an ask
    assert not _read(store, "n_att_ask")
    assert not _read(store, "n_leave_orgb")         # other workspace untouched
    closed_row = next(r for r in store.rows if r["id"] == "n_leave_hr1")
    assert closed_row["resolved"] is True and closed_row["read_at"]


def test_reconcile_closes_asks_no_longer_waiting_and_yesterdays_reminders(monkeypatch):
    store = _Coll([
        _notice("n_lv_pending", "org_a", "hr1", "leave_request", meta={"leave_id": "lv_1"}),
        _notice("n_lv_gone", "org_a", "hr1", "leave_request", meta={"leave_id": "lv_2"}),
        _notice("n_att_pending", "org_a", "hr1", "attendance_pending", meta={"attendance_id": "att_1"}),
        _notice("n_att_gone", "org_a", "hr1", "attendance_pending", meta={"attendance_id": "att_2"}),
        _notice("n_corr_pending", "org_a", "hr1", "attendance_correction", meta={"correction_id": "c_1"}),
        _notice("n_corr_gone", "org_a", "hr1", "attendance_correction", meta={"correction_id": "c_2"}),
        _notice("n_rem_old", "org_a", "emp1", "attendance_pending", meta={"date": YESTERDAY},
                dedup_key=f"checkout-reminder:{YESTERDAY}"),
        _notice("n_rem_today", "org_a", "emp1", "checkout_reminder", meta={"date": TODAY},
                dedup_key=f"checkout-reminder:{TODAY}"),
        _notice("n_other_org", "org_b", "hr9", "leave_request", meta={"leave_id": "lv_2"}),
    ])
    monkeypatch.setattr(notifications, "db", SimpleNamespace(notifications=store))

    closed = asyncio.run(notifications.reconcile_approval_notices(
        "org_a", pending_leave_ids=["lv_1"], pending_attendance_ids=["att_1"],
        pending_correction_ids=["c_1"], today=TODAY))

    assert closed == 4
    for keep in ("n_lv_pending", "n_att_pending", "n_corr_pending", "n_rem_today"):
        assert not _read(store, keep), keep
    for gone in ("n_lv_gone", "n_att_gone", "n_corr_gone", "n_rem_old"):
        assert _read(store, gone), gone
    assert not _read(store, "n_other_org")


def test_reconcile_with_nothing_pending_clears_every_open_ask(monkeypatch):
    store = _Coll([_notice("n1", "org_a", "hr1", "leave_request", meta={"leave_id": "lv_9"})])
    monkeypatch.setattr(notifications, "db", SimpleNamespace(notifications=store))
    closed = asyncio.run(notifications.reconcile_approval_notices(
        "org_a", pending_leave_ids=[], pending_attendance_ids=[], pending_correction_ids=[], today=TODAY))
    assert closed == 1 and _read(store, "n1")


def test_refresh_clears_asks_whose_leave_was_decided_elsewhere(monkeypatch):
    import routes.notifications as rn
    store = _Coll([
        _notice("n_lv_1", "org_a", "hr1", "leave_request", meta={"leave_id": "lv_1"}),
        _notice("n_lv_2", "org_a", "hr1", "leave_request", meta={"leave_id": "lv_2"}),
    ])
    monkeypatch.setattr(notifications, "db", SimpleNamespace(notifications=store))
    monkeypatch.setattr(rn, "sdb", SimpleNamespace(
        leaves=_Coll([{"id": "lv_1", "status": "pending"}, {"id": "lv_2", "status": "approved"}]),
        attendance=_Coll([]), attendance_corrections=_Coll([])))

    closed = asyncio.run(rn.close_stale_asks("org_a"))

    assert closed == 1
    assert not _read(store, "n_lv_1") and _read(store, "n_lv_2")


def test_checkout_reminder_closes_only_for_that_person(monkeypatch):
    key = f"checkout-reminder:{TODAY}"
    store = _Coll([
        _notice("n_me", "org_a", "u_open", "checkout_reminder", dedup_key=key),
        _notice("n_colleague", "org_a", "u_other", "checkout_reminder", dedup_key=key),
    ])
    monkeypatch.setattr(notifications, "db", SimpleNamespace(notifications=store))

    closed = asyncio.run(notifications.close_user_notice("org_a", "u_open", key))

    assert closed == 1
    assert _read(store, "n_me") and not _read(store, "n_colleague")


# ---------------------------------------------------------------- approval inbox
def _inbox_sdb():
    return SimpleNamespace(
        leaves=_Coll([
            {"id": "lv_new", "employee_id": "emp_a", "leave_type": "Casual", "from_date": "2026-11-25",
             "to_date": "2026-11-26", "days": 2, "reason": "Family", "status": "pending",
             "created_at": "2026-11-20T09:00:00+00:00"},
            {"id": "lv_old", "employee_id": "emp_b", "leave_type": "Sick", "from_date": "2026-11-10",
             "to_date": "2026-11-10", "days": 1, "status": "pending",
             "created_at": "2026-11-09T09:00:00+00:00"},
            {"id": "lv_done", "employee_id": "emp_c", "leave_type": "Casual", "from_date": "2026-11-01",
             "to_date": "2026-11-01", "days": 1, "status": "approved",
             "created_at": "2026-10-30T09:00:00+00:00"},
        ]),
        attendance=_Coll([
            {"id": "att_late", "employee_id": "emp_a", "date": TODAY, "late_approval_status": "pending",
             "late_minutes": 14, "late_reason": "Metro delay", "check_in": "2026-11-19T04:44:00+00:00"},
            {"id": "att_late_done", "employee_id": "emp_b", "date": TODAY,
             "late_approval_status": "approved", "check_in": "2026-11-19T04:50:00+00:00"},
            {"id": "att_site", "employee_id": "emp_b", "date": "2026-11-19", "approval_status": "pending",
             "attendance_type": "site_visit", "site_location": "Cloud-9 site",
             "check_in": "2026-11-19T05:00:00+00:00"},
        ]),
        attendance_corrections=_Coll([
            {"id": "corr_1", "employee_id": "emp_c", "date": "2026-11-17", "status": "pending",
             "requested_check_in": "2026-11-17T04:30:00+00:00", "reason": "Forgot to punch out",
             "created_at": "2026-11-18T10:00:00+00:00"},
            {"id": "corr_done", "employee_id": "emp_c", "date": "2026-11-16", "status": "approved",
             "created_at": "2026-11-15T10:00:00+00:00"},
        ]),
    )


def test_inbox_lists_only_items_still_waiting_oldest_first(monkeypatch):
    async def user(*_a, **_k):
        return {"user_id": "hr1", "org_id": "org_a", "can_decide": True}

    async def names(ids):
        return {i: {"emp_a": "Asha", "emp_b": "Bhavesh", "emp_c": "Chirag"}.get(i, i) for i in ids}

    monkeypatch.setattr(att, "sdb", _inbox_sdb())
    monkeypatch.setattr(att, "require_user", user)
    monkeypatch.setattr(att, "_can_manage_attendance", lambda u: u.get("can_decide", False))
    monkeypatch.setattr(att, "_employee_name_map", names)

    out = asyncio.run(att.approval_inbox(request=None))

    assert out["can_decide"] is True
    assert out["counts"] == {"leave": 2, "late": 1, "correction": 1, "attendance": 1, "total": 5}
    ids = [(i["kind"], i["id"]) for i in out["items"]]
    # Oldest request first, across all four kinds; the approved leave and the
    # already-approved late arrival and correction are not listed.
    assert ids == [("leave", "lv_old"), ("correction", "corr_1"), ("late", "att_late"),
                   ("attendance", "att_site"), ("leave", "lv_new")]
    by_id = {i["id"]: i for i in out["items"]}
    assert by_id["lv_new"]["employee_name"] == "Asha"
    assert by_id["lv_new"]["detail"] == "2026-11-25 → 2026-11-26 · 2 day(s)"
    assert by_id["att_late"]["detail"].endswith("14 min late")
    assert by_id["att_site"]["title"] == "Site visit check-in"
    assert "Cloud-9 site" in by_id["att_site"]["detail"]


def test_users_who_cannot_decide_get_an_empty_inbox_without_touching_records(monkeypatch):
    async def user(*_a, **_k):
        return {"user_id": "emp1", "org_id": "org_a", "can_decide": False}

    # An empty namespace: any collection access would raise AttributeError.
    monkeypatch.setattr(att, "sdb", SimpleNamespace())
    monkeypatch.setattr(att, "require_user", user)
    monkeypatch.setattr(att, "_can_manage_attendance", lambda u: u.get("can_decide", False))

    out = asyncio.run(att.approval_inbox(request=None))

    assert out == {"can_decide": False, "items": [],
                   "counts": {"leave": 0, "late": 0, "correction": 0, "attendance": 0, "total": 0}}


def test_a_decision_closes_the_matching_bell_ask(monkeypatch):
    store = _ask_store()
    monkeypatch.setattr(notifications, "db", SimpleNamespace(notifications=store))

    asyncio.run(att._close_asks({"user_id": "hr1", "org_id": "org_a"}, leave_id="lv_1"))

    assert _read(store, "n_leave_hr1") and not _read(store, "n_leave_other")


def test_a_failure_while_closing_never_fails_the_saved_decision(monkeypatch):
    class Broken:
        async def update_many(self, *_a, **_k):
            raise RuntimeError("database hiccup")

    monkeypatch.setattr(notifications, "db", SimpleNamespace(notifications=Broken()))
    # Must return normally: the decision was already written.
    assert asyncio.run(att._close_asks({"user_id": "hr1", "org_id": "org_a"}, leave_id="lv_1")) is None
