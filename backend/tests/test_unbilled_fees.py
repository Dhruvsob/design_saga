"""Unbilled fees: fee earned through completed phases but not yet invoiced, before GST."""
import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

import routes.accounting as acc
from core.unbilled_fees import (
    invoice_before_gst, invoiced_before_gst, phase_shares, portfolio_totals, project_position, sort_rows,
)

LUMP_1M = {"id": "p1", "name": "Villa", "fee_structure_type": "lump_sum", "fee_lump_sum_amount": 1000000}


def phase(status, fee_pct):
    return {"status": status, "fee_pct": fee_pct}


def invoice(status, *, subtotal=None, total=None, tax=None, doc_type="invoice"):
    return {"status": status, "doc_type": doc_type, "subtotal": subtotal, "total": total, "tax": tax}


# ---- pure rules ------------------------------------------------------------------------------

def test_only_done_phases_earn_their_share_of_the_fee():
    row = project_position(LUMP_1M, [phase("done", 5), phase("in_progress", 15), phase("not_started", 80)], [])
    assert row["earned"] == 50000
    assert row["unbilled"] == 50000
    assert row["status"] == "unbilled"
    assert (row["phases_done"], row["phases_total"]) == (1, 3)


def test_percentage_fee_is_project_value_times_rate():
    project = {"id": "p1", "name": "Hotel", "fee_structure_type": "percentage_consultancy",
               "fee_project_value": 6000000, "fee_percentage": 10}
    row = project_position(project, [phase("done", 50), phase("not_started", 50)], [])
    assert row["agreed_fee"] == 600000
    assert row["earned"] == 300000


def test_unset_fee_never_falls_back_to_the_project_value():
    project = {"id": "p1", "name": "Unset", "fee_structure_type": None, "budget": 5000000}
    row = project_position(project, [phase("done", 100)], [])
    assert row["status"] == "fee_not_set"
    assert row["agreed_fee"] is None
    assert row["earned"] is None and row["unbilled"] is None


def test_turnkey_without_a_contract_value_is_fee_not_set():
    project = {"id": "p1", "name": "Turnkey", "fee_structure_type": "turnkey", "budget": 4000000}
    assert project_position(project, [phase("done", 100)], [])["status"] == "fee_not_set"


def test_zero_fee_is_a_real_fee_not_a_missing_one():
    project = {"id": "p1", "name": "Pro bono", "fee_structure_type": "lump_sum", "fee_lump_sum_amount": 0}
    row = project_position(project, [phase("done", 100)], [])
    assert row["agreed_fee"] == 0
    assert row["earned"] == 0
    assert row["status"] == "up_to_date"


def test_fee_without_a_phase_plan_has_no_earned_figure_but_keeps_its_invoices():
    row = project_position(LUMP_1M, [], [invoice("paid", subtotal=100000, total=118000, tax=18000)])
    assert row["status"] == "no_phase_plan"
    assert row["earned"] is None and row["unbilled"] is None
    assert row["invoiced"] == 100000


def test_invoices_count_before_gst_and_only_once_raised():
    invoices = [
        invoice("sent", subtotal=100, total=118, tax=18),                  # 100
        invoice("paid", total=59, tax=9),                                   # no subtotal stored: 50
        invoice("overdue", subtotal=200, total=236, tax=36),               # 200
        invoice("partially_paid", subtotal=30, total=35.4, tax=5.4),       # 30
        invoice("draft", subtotal=1000, total=1180, tax=180),              # not raised yet
        invoice("cancelled", subtotal=500, total=590, tax=90),             # cancelled
        invoice("sent", subtotal=700, total=826, tax=126, doc_type="quotation"),  # a quotation
    ]
    assert invoice_before_gst(invoices[1]) == 50
    assert invoiced_before_gst(invoices) == 380


@pytest.mark.parametrize("invoiced, status, unbilled", [
    (30000, "unbilled", 20000),
    (50000, "up_to_date", 0),
    (70000, "billed_ahead", -20000),
])
def test_the_sign_of_unbilled_sets_the_status(invoiced, status, unbilled):
    row = project_position(LUMP_1M, [phase("done", 5)], [invoice("sent", subtotal=invoiced)])
    assert row["status"] == status
    assert row["unbilled"] == unbilled


def test_phase_share_total_is_reported_so_a_gap_is_visible():
    phases = [phase("done", 5), phase("not_started", 10)]
    assert phase_shares(phases) == (15, 5)
    assert project_position(LUMP_1M, phases, [])["phase_share_total_pct"] == 15


def test_sort_and_totals_cover_only_projects_with_a_fee_and_a_plan():
    def fee_project(pid, name, done_pct, invoiced):
        project = {"id": pid, "name": name, "fee_structure_type": "lump_sum", "fee_lump_sum_amount": 1000000}
        return project_position(project, [phase("done", done_pct)], [invoice("sent", subtotal=invoiced)])
    rows = [
        project_position({"id": "e", "name": "Epsilon", "fee_structure_type": "lump_sum",
                          "fee_lump_sum_amount": 1000000}, [], []),
        project_position({"id": "d", "name": "Delta", "fee_structure_type": None, "budget": 1},
                         [phase("done", 100)], [invoice("paid", subtotal=40000)]),
        fee_project("c", "Gamma", 5, 70000),      # billed ahead by 20,000
        fee_project("a", "Alpha", 5, 30000),      # 20,000 to invoice
        fee_project("b", "Beta", 10, 20000),      # 80,000 to invoice
    ]
    ordered = [r["project_name"] for r in sort_rows(rows)]
    assert ordered == ["Beta", "Alpha", "Gamma", "Epsilon", "Delta"]
    totals = portfolio_totals(rows)
    assert totals == {
        "projects": 5, "positioned": 3, "fee_not_set": 1, "no_phase_plan": 1,
        "earned": 200000, "invoiced": 120000, "to_invoice": 100000, "billed_ahead": 20000,
    }


# ---- route ------------------------------------------------------------------------------------

class _Cursor:
    def __init__(self, rows):
        self._rows = rows

    def __aiter__(self):
        return self._iterate()

    async def _iterate(self):
        for row in self._rows:
            yield row

    async def to_list(self, _limit):
        return list(self._rows)


def _matches(doc, query):
    for key, cond in query.items():
        value = doc.get(key)
        if isinstance(cond, dict):
            for op, arg in cond.items():
                if op == "$in" and value not in arg:
                    return False
                if op == "$nin" and value in arg:
                    return False
                if op == "$ne" and value == arg:
                    return False
        elif value != cond:
            return False
    return True


class _Collection:
    def __init__(self, rows):
        self.rows = rows

    def find(self, query=None, projection=None):
        return _Cursor([dict(r) for r in self.rows if _matches(r, query or {})])


def _call_route(monkeypatch, *, projects, phases, invoices, visible=None):
    async def fake_user(*_a, **_k):
        return {"user_id": "u1", "org_id": "org_a", "role": "Owner"}

    async def visibility(_user):
        return visible or {}

    fake_db = SimpleNamespace(
        projects=_Collection(projects), project_phases=_Collection(phases), invoices=_Collection(invoices))
    monkeypatch.setattr(acc, "require_user", fake_user)
    monkeypatch.setattr(acc, "project_visibility_query", visibility)
    monkeypatch.setattr(acc, "sdb", fake_db)
    return asyncio.run(acc.unbilled_fees(request=None, session_token=None, authorization=None))


def test_the_accounting_router_guard_requires_finance_read(monkeypatch):
    async def fake_user(*_a, **_k):
        return {"user_id": "u2", "org_id": "org_a", "role": "Employee"}

    monkeypatch.setattr(acc, "require_user", fake_user)
    monkeypatch.setattr(acc, "has_permission", lambda _user, _perm: False)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(acc._require_finance_read(request=None, session_token=None, authorization=None))
    assert exc.value.status_code == 403


PROJECTS = [
    {"id": "p1", "name": "Villa", "fee_structure_type": "lump_sum", "fee_lump_sum_amount": 1000000},
    {"id": "p2", "name": "Shop", "fee_structure_type": None, "budget": 900000},
    {"id": "p3", "name": "Hidden", "fee_structure_type": "lump_sum", "fee_lump_sum_amount": 500000},
    {"id": "p4", "name": "Empty", "fee_structure_type": None, "budget": 1},
]
PHASES = [
    {"project_id": "p1", "status": "done", "fee_pct": 5},
    {"project_id": "p1", "status": "in_progress", "fee_pct": 15},
    {"project_id": "p3", "status": "done", "fee_pct": 100},
]
INVOICES = [
    {"id": "i1", "project_id": "p1", "status": "sent", "doc_type": "invoice",
     "subtotal": 100000, "tax": 18000, "total": 118000},
    {"id": "i2", "project_id": "p1", "status": "draft", "doc_type": "invoice", "subtotal": 999, "tax": 0, "total": 999},
    {"id": "i3", "project_id": "p1", "status": "cancelled", "doc_type": "invoice",
     "subtotal": 888, "tax": 0, "total": 888},
    {"id": "i4", "project_id": "p1", "status": "sent", "doc_type": "quotation",
     "subtotal": 777, "tax": 0, "total": 777},
    {"id": "i5", "project_id": "p2", "status": "paid", "doc_type": "invoice", "subtotal": 40000, "tax": 0, "total": 40000},
    {"id": "i6", "project_id": "p3", "status": "paid", "doc_type": "invoice",
     "subtotal": 500000, "tax": 0, "total": 500000},
]


def test_route_counts_only_visible_projects_and_issued_invoices(monkeypatch):
    result = _call_route(monkeypatch, projects=PROJECTS, phases=PHASES, invoices=INVOICES,
                         visible={"id": {"$in": ["p1", "p2"]}})
    by_id = {r["project_id"]: r for r in result["rows"]}
    assert set(by_id) == {"p1", "p2"}                      # p3 is not visible; p4 has nothing to show
    assert by_id["p1"]["earned"] == 50000
    assert by_id["p1"]["invoiced"] == 100000               # sent invoice, before GST; draft, cancelled, quotation left out
    assert by_id["p1"]["status"] == "billed_ahead" and by_id["p1"]["unbilled"] == -50000
    assert by_id["p2"]["status"] == "fee_not_set" and by_id["p2"]["invoiced"] == 40000
    assert result["rows"][0]["project_id"] == "p1"         # billed ahead sorts before fee not set
    assert result["totals"] == {
        "projects": 2, "positioned": 1, "fee_not_set": 1, "no_phase_plan": 0,
        "earned": 50000, "invoiced": 100000, "to_invoice": 0, "billed_ahead": 50000,
    }


def test_finance_users_see_every_project_with_something_to_show(monkeypatch):
    result = _call_route(monkeypatch, projects=PROJECTS, phases=PHASES, invoices=INVOICES, visible=None)
    ids = [r["project_id"] for r in result["rows"]]
    assert "p3" in ids and "p4" not in ids
    p3 = next(r for r in result["rows"] if r["project_id"] == "p3")
    assert p3["status"] == "up_to_date" and p3["earned"] == 500000
