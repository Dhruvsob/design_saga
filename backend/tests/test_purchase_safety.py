"""Regression coverage for retry-safe goods receipts."""

import asyncio
import hashlib
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from starlette.requests import Request

from core import access_control
from core.indexes import _INDEXES
from core.financial_pdfs import generate_purchase_order_pdf
from routes import purchase
from models.purchase import GRNCreateIn


class _Cursor:
    def __init__(self, rows):
        self.rows = [dict(row) for row in rows]

    def __aiter__(self):
        async def iterate():
            for row in self.rows:
                yield dict(row)
        return iterate()


def _matches(row, query):
    for key, value in query.items():
        actual = row.get(key)
        if isinstance(value, dict) and "$nin" in value:
            if actual in value["$nin"]:
                return False
        elif actual != value:
            return False
    return True


class _Collection:
    def __init__(self, rows=()):
        self.rows = [dict(row) for row in rows]

    async def find_one(self, query, *_args, **_kwargs):
        return next((dict(row) for row in self.rows if _matches(row, query)), None)

    def find(self, query, *_args, **_kwargs):
        return _Cursor(row for row in self.rows if _matches(row, query))

    async def insert_one(self, row):
        self.rows.append(dict(row))

    async def update_one(self, query, update):
        for row in self.rows:
            if _matches(row, query):
                row.update(update.get("$set", {}))
                return SimpleNamespace(matched_count=1, modified_count=1)
        return SimpleNamespace(matched_count=0, modified_count=0)

    async def count_documents(self, query):
        return sum(1 for row in self.rows if _matches(row, query))


def test_po_receipt_totals_are_rebuilt_from_grns(monkeypatch):
    pos = _Collection([{
        "id": "po_1", "status": "sent",
        "lines": [
            {"id": "line_1", "quantity": 10, "received_qty_total": 9},
            {"id": "line_2", "quantity": 2, "received_qty_total": 2},
        ],
    }])
    receipts = _Collection([
        {"id": "grn_1", "po_id": "po_1", "lines": [
            {"po_line_id": "line_1", "received_qty": 3},
            {"po_line_id": "line_2", "received_qty": 2},
        ]},
        {"id": "grn_2", "po_id": "po_1", "lines": [
            {"po_line_id": "line_1", "received_qty": 2},
        ]},
    ])
    monkeypatch.setattr(purchase, "sdb", SimpleNamespace(
        purchase_orders=pos, goods_receipts=receipts,
    ))

    result = asyncio.run(purchase._reconcile_po_receipts("po_1"))

    assert [line["received_qty_total"] for line in result["lines"]] == [5, 2]
    assert result["status"] == "partial"


def test_grn_retry_recovers_existing_journal_without_reposting(monkeypatch):
    user = {"user_id": "admin", "name": "Admin", "org_id": "org_a"}
    request_key = "org_a:po_1:header:retry-key"
    grn_id = "grn_" + hashlib.sha256(request_key.encode("utf-8")).hexdigest()[:24]
    pos = _Collection([{
        "id": "po_1", "po_number": "PO-1", "vendor_id": "vendor_1",
        "vendor_name": "Vendor", "status": "sent",
        "lines": [{
            "id": "line_1", "item_name": "Chair", "unit": "nos",
            "unit_price": 100, "quantity": 10, "received_qty_total": 0,
        }],
    }])
    receipts = _Collection()
    journals = _Collection([{
        "id": "je_existing", "idempotency_key": f"org_a:grn:{grn_id}",
    }])
    monkeypatch.setattr(purchase, "sdb", SimpleNamespace(
        purchase_orders=pos, goods_receipts=receipts, journal_entries=journals,
    ))

    async def account(*_args, **_kwargs):
        return "account_1"

    async def number():
        return "GRN-1"

    async def no_audit(*_args, **_kwargs):
        return None

    async def unexpected_post(*_args, **_kwargs):
        raise AssertionError("Retry posted a duplicate GRN journal")

    monkeypatch.setattr(purchase, "_ensure_account", account)
    monkeypatch.setattr(purchase, "_next_grn_number", number)
    monkeypatch.setattr(purchase, "audit", no_audit)
    from routes import accounting
    monkeypatch.setattr(accounting, "_post_journal", unexpected_post)

    payload = GRNCreateIn(
        po_id="po_1", delivery_challan_no="DC-1",
        lines=[{"po_line_id": "line_1", "received_qty": 4}],
    )
    result = asyncio.run(purchase._create_grn_locked(
        user, payload, "header:retry-key", request_key
    ))

    assert result["id"] == grn_id
    assert result["journal_id"] == "je_existing"
    assert result["request_key"] == request_key
    assert len(receipts.rows) == 1
    assert pos.rows[0]["lines"][0]["received_qty_total"] == 4
    assert pos.rows[0]["status"] == "partial"


def test_grn_reversal_corrects_journal_and_po_quantities(monkeypatch):
    user = {"user_id": "admin", "org_id": "org_a"}
    receipts = _Collection([{
        "id": "grn_1", "po_id": "po_1", "status": "received",
        "received_date": "2026-10-31", "journal_id": "je_1",
        "lines": [{"po_line_id": "line_1", "received_qty": 4}],
    }])
    journals = _Collection([{"id": "je_1", "source": "grn", "source_id": "grn_1"}])
    bills = _Collection()
    monkeypatch.setattr(purchase, "sdb", SimpleNamespace(
        goods_receipts=receipts, journal_entries=journals, vendor_bills=bills,
    ))
    reconciled = []
    audited = []

    async def reverse(_user, journal, **kwargs):
        assert journal["id"] == "je_1"
        assert kwargs["hide_from_books"] is True
        return {"id": "je_reverse"}

    async def reconcile(po_id):
        reconciled.append(po_id)

    async def audit(*args, **kwargs):
        audited.append((args, kwargs))

    from routes import accounting
    monkeypatch.setattr(accounting, "_reverse_journal_entry", reverse)
    monkeypatch.setattr(purchase, "_reconcile_po_receipts", reconcile)
    monkeypatch.setattr(purchase, "audit", audit)

    result = asyncio.run(purchase._reverse_grn_locked(user, "grn_1"))

    assert result == {"ok": True, "reversed": True, "reversal_je_id": "je_reverse"}
    assert receipts.rows[0]["status"] == "reversed"
    assert receipts.rows[0]["reversal_je_id"] == "je_reverse"
    assert reconciled == ["po_1"]
    assert len(audited) == 1


def test_read_only_purchase_visibility_is_limited_to_visible_projects(monkeypatch):
    async def visible_projects(_user):
        return ["project_visible"]

    monkeypatch.setattr(access_control, "visible_project_ids", visible_projects)
    user = {
        "user_id": "employee_1", "role": "Employee",
        "permissions": ["purchase_orders.read", "projects.read"],
    }

    query = asyncio.run(access_control.purchase_order_visibility_query(user))

    assert query == {"project_id": {"$in": ["project_visible"]}}


def test_finance_or_purchase_manager_can_read_all_purchase_orders():
    for permission in ("finance.read", "purchase_orders.update"):
        user = {"user_id": "manager", "permissions": [permission]}
        assert asyncio.run(access_control.purchase_order_visibility_query(user)) == {}


def test_vendor_permission_cannot_bypass_purchase_order_permission(monkeypatch):
    async def user(*_args, **_kwargs):
        return {"user_id": "vendor_manager", "permissions": ["vendors.read"]}

    async def module_enabled(*_args, **_kwargs):
        return None

    monkeypatch.setattr(purchase, "require_user", user)
    monkeypatch.setattr(purchase, "require_module", module_enabled)
    request = Request({
        "type": "http", "method": "GET", "path": "/api/purchase-orders",
        "headers": [], "client": ("203.0.113.10", 1234),
        "scheme": "https", "server": ("gamaa.in", 443),
    })

    with pytest.raises(HTTPException) as exc:
        asyncio.run(purchase.list_pos(request))

    assert exc.value.status_code == 403
    assert exc.value.detail == "Missing permission: purchase_orders.read"


def test_purchase_project_visibility_query_is_indexed():
    assert any(
        collection == "purchase_orders" and keys == [("org_id", 1), ("project_id", 1)]
        for collection, keys, _options in _INDEXES
    )


def test_purchase_order_pdf_renders_vendor_project_lines_and_totals():
    pdf = generate_purchase_order_pdf(
        {
            "id": "po_1", "po_number": "PO-2026-0001", "order_date": "2026-11-09",
            "expected_delivery": "2026-11-20", "status": "sent", "payment_terms": "Net 30",
            "lines": [{"item_name": "Plywood", "description": "18 mm", "quantity": 10,
                       "unit": "sheet", "unit_price": 2000, "tax_rate": 18}],
            "subtotal": 20000, "tax_total": 3600, "grand_total": 23600,
        },
        {"display_name": "Sample Studio", "branding": {"primary_color": "#8B7F6A"}},
        vendor={"name": "Vendor One", "phone": "9999999999"},
        project={"name": "Residence"},
    )
    assert pdf.startswith(b"%PDF") and len(pdf) > 1800


def test_unapproved_selection_blocks_po_without_manager_override(monkeypatch):
    selections = _Collection([
        {"id": "sel_draft", "project_id": "prj_1", "status": "proposed", "item": "Italian Marble"},
        {"id": "sel_ok", "project_id": "prj_1", "status": "approved", "item": "Brass Faucet"},
    ])
    monkeypatch.setattr(purchase, "sdb", SimpleNamespace(project_selections=selections))

    async def fake_visible(_user, project_id):
        return {"id": project_id}

    monkeypatch.setattr(purchase, "get_visible_project", fake_visible)
    buyer = {"user_id": "u_buy", "org_id": "org_1", "permissions": ["purchase_orders.create"]}
    manager = {"user_id": "u_mgr", "org_id": "org_1", "permissions": ["purchase_orders.create", "projects.update"]}

    assert asyncio.run(purchase._validate_selection_lines(
        buyer, "prj_1", [{"selection_id": "sel_ok"}])) == []

    with pytest.raises(HTTPException) as exc:
        asyncio.run(purchase._validate_selection_lines(
            buyer, "prj_1", [{"selection_id": "sel_draft"}]))
    assert exc.value.status_code == 409

    with pytest.raises(HTTPException) as exc2:
        asyncio.run(purchase._validate_selection_lines(
            buyer, "prj_1", [{"selection_id": "sel_draft"}],
            allow_override=True, override_reason="Client approved verbally"))
    assert exc2.value.status_code == 409

    with pytest.raises(HTTPException) as exc3:
        asyncio.run(purchase._validate_selection_lines(
            manager, "prj_other", [{"selection_id": "sel_ok"}]))
    assert exc3.value.status_code == 400

    overrides = asyncio.run(purchase._validate_selection_lines(
        manager, "prj_1", [{"selection_id": "sel_draft"}],
        allow_override=True, override_reason="Urgent long-lead verbal signoff"))
    assert len(overrides) == 1 and overrides[0]["selection_id"] == "sel_draft"
