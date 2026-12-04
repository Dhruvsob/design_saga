"""Vendor costs passed on to the client with a markup (2026-12-04).

Rules in core/recoverable_costs.py; the endpoints in routes/recoverable_costs.py
run against a real test database, like test_plan_sent_invoices.py, and make the
draft invoice through the normal invoice create in server.py.
"""
import asyncio
import os
import uuid

import pytest
from fastapi import HTTPException
from motor.motor_asyncio import AsyncIOMotorClient

from core.recoverable_costs import charge_for, cost_basis, invoice_line, recovery_rows, summarize


def test_cost_is_before_gst_only_when_the_studio_claims_it_back():
    bill = {"subtotal": 40000.0, "tax_amount": 7200.0, "tds_amount": 4000.0}
    assert cost_basis(bill, has_gstin=True) == 40000.0
    assert cost_basis(bill, has_gstin=False) == 47200.0        # TDS never changes the cost
    assert charge_for(40000.0, 10) == 44000.0
    assert charge_for(333.33, 15) == 383.33                    # paise rounded half-up
    assert charge_for(1000.0, None) == 1000.0
    assert invoice_line({"vendor_name": "Shah Structurals", "bill_number": "SS/45",
                         "items": [{"description": "  "}, {"description": "Structural design, stage 2"}]}) \
        == "Reimbursable: Structural design, stage 2 – Shah Structurals (bill SS/45)"
    assert invoice_line({}) == "Reimbursable: consultant charges – vendor"


def test_a_cost_is_billed_only_while_a_live_invoice_has_its_line():
    def bill(bill_id, **extra):
        return {"id": bill_id, "status": "received", "subtotal": 1000.0, "tax_amount": 180.0,
                "vendor_name": "V", "bill_date": "2026-12-01", **extra}
    bills = [
        bill("b_recover", recover_from_client=True, markup_pct=10),
        bill("b_studio"),
        bill("b_draft", status="draft", recover_from_client=True),
        bill("b_billed", recover_from_client=True, markup_pct=10),
        bill("b_cancelled_invoice", recover_from_client=True),
        bill("b_cancelled", status="cancelled", recover_from_client=True),
        bill("b_quoted", recover_from_client=True),
    ]
    invoices = [
        {"id": "inv_live", "number": "INV-9", "status": "draft",
         "items": [{"description": "x", "quantity": 1, "rate": 1250.0, "amount": 1250.0, "vendor_bill_id": "b_billed"}]},
        {"id": "inv_gone", "number": "INV-8", "status": "cancelled",
         "items": [{"description": "x", "quantity": 1, "rate": 1000.0, "vendor_bill_id": "b_cancelled_invoice"}]},
        {"id": "quo", "number": "Q-1", "status": "sent", "doc_type": "quotation",
         "items": [{"description": "x", "quantity": 1, "rate": 1000.0, "vendor_bill_id": "b_quoted"}]},
    ]
    rows = {r["bill_id"]: r for r in recovery_rows(bills, invoices, has_gstin=True)}
    assert set(rows) == {"b_recover", "b_studio", "b_billed", "b_cancelled_invoice", "b_quoted"}
    assert rows["b_recover"]["state"] == "to_bill" and rows["b_recover"]["charge"] == 1100.0
    assert rows["b_studio"]["state"] == "studio" and rows["b_studio"]["charge"] == 0.0
    # Billed: the amount is what the invoice line says now, even if someone edited it.
    assert rows["b_billed"]["state"] == "billed" and rows["b_billed"]["charge"] == 1250.0
    assert rows["b_billed"]["invoice"]["number"] == "INV-9"
    assert rows["b_cancelled_invoice"]["state"] == "to_bill"    # its invoice was cancelled
    assert rows["b_quoted"]["state"] == "to_bill"               # a quotation bills nothing
    summary = summarize(list(rows.values()))
    assert summary["to_bill_count"] == 3 and summary["to_bill_charge"] == 3100.0
    assert summary["billed_charge"] == 1250.0 and summary["studio_cost"] == 1000.0


def test_costs_go_on_one_draft_invoice_once(monkeypatch):
    import core.audit as audit_module
    import core.db as db_module
    import core.scoped_db as scoped_db_module
    import server
    from core.scoped_db import clear_scope, set_scope_from_user
    from routes import recoverable_costs

    org = f"org_test_{uuid.uuid4().hex[:8]}"
    admin = {"org_id": org, "role": "Admin", "user_id": f"adm_{org}", "name": "Admin",
             "permissions": ["projects.read", "finance.read", "finance.update", "invoices.create",
                             "invoices.update", "invoices.read"]}
    reader = {"org_id": org, "role": "Employee", "user_id": f"rd_{org}", "name": "Reader",
              "permissions": ["projects.read", "finance.read"]}
    current = {"user": admin}

    async def as_user(*_a, **_k):
        return current["user"]

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, scoped_db_module, audit_module, server, recoverable_costs):
            monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(recoverable_costs, "require_user", as_user)
        monkeypatch.setattr(server, "require_user", as_user)
        set_scope_from_user(admin)
        pid = f"prj_{org}"
        try:
            await db.projects.insert_many([
                {"id": pid, "org_id": org, "name": "Mehta Residence", "client_id": f"cli_{org}"},
                {"id": f"{pid}_noclient", "org_id": org, "name": "Studio fit-out"},
            ])
            await db.clients.insert_one({"id": f"cli_{org}", "org_id": org, "name": "Ritika Mehta"})

            def bill(suffix, subtotal, **extra):
                return {"id": f"vb_{suffix}_{org}", "org_id": org, "project_id": pid, "status": "received",
                        "bill_number": f"SS/{suffix}", "bill_date": "2026-12-01", "vendor_name": "Shah Structurals",
                        "subtotal": subtotal, "tax_amount": round(subtotal * 0.18, 2),
                        "items": [{"description": f"Structural design {suffix}"}], **extra}
            await db.vendor_bills.insert_many([
                bill("1", 40000.0, recover_from_client=True, markup_pct=10),
                bill("2", 10000.0),
                bill("3", 5000.0, status="draft"),
                bill("4", 2000.0, project_id=f"{pid}_noclient", recover_from_client=True),
            ])
            b1, b2 = f"vb_1_{org}", f"vb_2_{org}"

            out = await recoverable_costs.list_recoverable_costs(pid, None, None, None)
            assert out["basis"] == "with_gst" and out["has_client"] and out["can_invoice"]
            assert [(r["bill_id"], r["state"]) for r in out["rows"]] == [(b1, "to_bill"), (b2, "studio")]
            assert out["rows"][0]["cost"] == 47200.0 and out["rows"][0]["charge"] == 51920.0

            # With a GSTIN the studio claims the GST back, so the cost is before GST.
            await db.organizations.insert_one({"org_id": org, "gstin": "24ABCDE1234F1Z5"})
            out = await recoverable_costs.list_recoverable_costs(pid, None, None, None)
            assert out["basis"] == "before_gst" and out["summary"]["to_bill_charge"] == 44000.0

            row = await recoverable_costs.set_bill_recovery(
                b2, recoverable_costs.RecoveryIn(recover=True, markup_pct=12.5), None, None, None)
            assert row["state"] == "to_bill" and row["charge"] == 11250.0

            made = await recoverable_costs.invoice_recoverable_costs(
                pid, recoverable_costs.RecoveryInvoiceIn(bill_ids=[b1, b2, f"vb_3_{org}"]), None, None, None)
            assert made["billed"] == 2 and made["invoice"]["status"] == "draft"
            invoice = await db.invoices.find_one({"id": made["invoice"]["id"]}, {"_id": 0})
            assert invoice["client_id"] == f"cli_{org}" and invoice["project_id"] == pid
            assert invoice["total"] == 55250.0 and invoice["tax_rate"] == 0
            assert [(i["vendor_bill_id"], i["amount"]) for i in invoice["items"]] == [(b1, 44000.0), (b2, 11250.0)]
            assert invoice["items"][0]["description"] == "Reimbursable: Structural design 1 – Shah Structurals (bill SS/1)"
            assert (await db.vendor_bills.find_one({"id": b1}))["rebill_invoice_id"] == invoice["id"]
            assert await db.journal_entries.count_documents({"org_id": org}) == 0   # a draft posts nothing

            # A second click, or a changed markup, cannot bill the same cost again.
            with pytest.raises(HTTPException) as again:
                await recoverable_costs.invoice_recoverable_costs(
                    pid, recoverable_costs.RecoveryInvoiceIn(bill_ids=[b1, b2]), None, None, None)
            assert again.value.status_code == 409
            with pytest.raises(HTTPException) as billed:
                await recoverable_costs.set_bill_recovery(
                    b1, recoverable_costs.RecoveryIn(recover=True, markup_pct=20), None, None, None)
            assert billed.value.status_code == 409 and invoice["number"] in billed.value.detail

            # An invoice moved to another project still holds its costs.
            await db.invoices.update_one({"id": invoice["id"]}, {"$set": {"project_id": f"{pid}_other"}})
            states = {r["bill_id"]: r["state"] for r in
                      (await recoverable_costs.list_recoverable_costs(pid, None, None, None))["rows"]}
            assert states == {b1: "billed", b2: "billed"}
            await db.invoices.update_one({"id": invoice["id"]}, {"$set": {"project_id": pid}})

            # Editing the draft keeps the link; removing a line puts that cost back in the list.
            first = invoice["items"][0]
            await server.update_invoice(invoice["id"], server.InvoiceUpdate(items=[server.InvoiceItem(
                description=first["description"], quantity=1, rate=first["rate"],
                vendor_bill_id=first["vendor_bill_id"])]), None, None, None)
            states = {r["bill_id"]: r["state"] for r in
                      (await recoverable_costs.list_recoverable_costs(pid, None, None, None))["rows"]}
            assert states == {b1: "billed", b2: "to_bill"}
            # Cancelling the invoice frees the last one.
            await db.invoices.update_one({"id": invoice["id"]}, {"$set": {"status": "cancelled"}})
            states = {r["bill_id"]: r["state"] for r in
                      (await recoverable_costs.list_recoverable_costs(pid, None, None, None))["rows"]}
            assert states == {b1: "to_bill", b2: "to_bill"}
            # Plain invoices never carry an empty link.
            plain = await server.create_invoice(server.InvoiceIn(
                client_id=f"cli_{org}", project_id=pid, items=[server.InvoiceItem(description="Design fee", rate=1000)]),
                None, None, None)
            assert "vendor_bill_id" not in plain["items"][0]

            with pytest.raises(HTTPException) as no_client:
                await recoverable_costs.invoice_recoverable_costs(
                    f"{pid}_noclient", recoverable_costs.RecoveryInvoiceIn(bill_ids=[f"vb_4_{org}"]), None, None, None)
            assert no_client.value.status_code == 400

            # Someone who may only read the books sees the list but changes nothing.
            current["user"] = reader
            set_scope_from_user(reader)
            out = await recoverable_costs.list_recoverable_costs(pid, None, None, None)
            assert not out["can_edit"] and not out["can_invoice"]
            for call in (
                recoverable_costs.set_bill_recovery(b2, recoverable_costs.RecoveryIn(recover=False), None, None, None),
                recoverable_costs.invoice_recoverable_costs(
                    pid, recoverable_costs.RecoveryInvoiceIn(bill_ids=[b2]), None, None, None),
            ):
                with pytest.raises(HTTPException) as refused:
                    await call
                assert refused.value.status_code == 403
        finally:
            clear_scope()
            for name in ("projects", "clients", "vendor_bills", "invoices", "counters", "audit_log",
                         "journal_entries"):
                await db[name].delete_many({"org_id": org})
            await db.organizations.delete_many({"org_id": org})
            await db.audit_chain.delete_many({"chain": org})
            client.close()

    asyncio.run(main())
