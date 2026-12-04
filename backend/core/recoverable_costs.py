"""Vendor costs passed on to the client, with a markup (owner, 2026-12-04).

A vendor bill on a project (a structural engineer, an MEP consultant, a site
purchase) can be marked "bill to client" with a markup. The project's Invoices
tab then puts the chosen costs on a draft invoice, one line each.

The cost is the bill before GST when the studio has a GSTIN, because the studio
claims that GST back; without a GSTIN the GST paid is part of the cost. TDS
never changes the cost: it is the vendor's own tax, paid to the government on
the vendor's behalf.

A cost counts as billed while a live invoice (not cancelled, not a quotation)
still has its line. The line carries ``vendor_bill_id``, so removing the line,
deleting the draft or cancelling the invoice puts the cost back in the list.
"""
from core.limits import MAX_LIST_ROWS
from core.money import percent_of, round_paise, to_decimal

_BILL_FIELDS = {"_id": 0, "id": 1, "bill_number": 1, "bill_date": 1, "vendor_id": 1, "vendor_name": 1,
                "status": 1, "subtotal": 1, "tax_amount": 1, "items": 1, "recover_from_client": 1,
                "markup_pct": 1, "rebill_invoice_id": 1}
_INVOICE_FIELDS = {"_id": 0, "id": 1, "number": 1, "status": 1, "doc_type": 1, "items": 1}


def cost_basis(bill: dict, has_gstin: bool) -> float:
    subtotal = to_decimal(bill.get("subtotal") or 0)
    if has_gstin:
        return float(round_paise(subtotal))
    return float(round_paise(subtotal + to_decimal(bill.get("tax_amount") or 0)))


def charge_for(cost: float, markup_pct) -> float:
    amount = round_paise(to_decimal(cost))
    return float(round_paise(amount + percent_of(amount, markup_pct or 0)))


def bill_summary(bill: dict) -> str:
    """What the bill was for: its first described line."""
    return next((str(i.get("description") or "").strip() for i in bill.get("items") or []
                 if str(i.get("description") or "").strip()), "")


def invoice_line(bill: dict) -> str:
    """The line the client reads: what it was for and who did it, not the markup."""
    first = bill_summary(bill)
    vendor = str(bill.get("vendor_name") or "").strip() or "vendor"
    number = str(bill.get("bill_number") or "").strip()
    text = f"Reimbursable: {first or 'consultant charges'} – {vendor}"
    return (text + (f" (bill {number})" if number else ""))[:300]


def _live(invoice: dict) -> bool:
    return invoice.get("status") != "cancelled" and invoice.get("doc_type") != "quotation"


def billed_lines(invoices: list) -> dict:
    """{vendor_bill_id: {invoice id, number, status, amount}} from live invoices' lines."""
    out: dict = {}
    for inv in invoices:
        if not _live(inv):
            continue
        for line in inv.get("items") or []:
            bill_id = line.get("vendor_bill_id")
            if bill_id and bill_id not in out:
                qty = line.get("quantity")
                amount = line.get("amount")
                if amount is None:
                    amount = float(round_paise(to_decimal(1 if qty is None else qty) * to_decimal(line.get("rate") or 0)))
                out[bill_id] = {"id": inv.get("id"), "number": inv.get("number"),
                                "status": inv.get("status"), "amount": float(amount or 0)}
    return out


def recovery_rows(bills: list, invoices: list, has_gstin: bool) -> list:
    """One row per vendor bill on the project: the studio's cost, to bill, or billed."""
    billed = billed_lines(invoices)
    rows = []
    for bill in bills:
        on_invoice = billed.get(bill.get("id"))
        if bill.get("status") in ("draft", "cancelled") and not on_invoice:
            continue                    # not a cost yet, or no longer one
        cost = cost_basis(bill, has_gstin)
        markup = float(bill.get("markup_pct") or 0)
        recover = bool(bill.get("recover_from_client"))
        state = "billed" if on_invoice else ("to_bill" if recover else "studio")
        rows.append({
            "bill_id": bill.get("id"), "bill_number": bill.get("bill_number"),
            "bill_date": bill.get("bill_date"), "vendor_id": bill.get("vendor_id"),
            "vendor_name": bill.get("vendor_name"), "description": bill_summary(bill),
            "cost": cost, "recover": recover, "markup_pct": markup,
            "charge": on_invoice["amount"] if on_invoice else (charge_for(cost, markup) if recover else 0.0),
            "state": state, "invoice": on_invoice,
        })
    order = {"to_bill": 0, "billed": 1, "studio": 2}
    rows.sort(key=lambda r: (order[r["state"]], str(r.get("bill_date") or "")))   # oldest cost first
    return rows


def summarize(rows: list) -> dict:
    def total(state: str, key: str) -> float:
        return float(round_paise(sum((to_decimal(r[key]) for r in rows if r["state"] == state), to_decimal(0))))
    return {"to_bill_count": sum(1 for r in rows if r["state"] == "to_bill"),
            "to_bill_cost": total("to_bill", "cost"), "to_bill_charge": total("to_bill", "charge"),
            "billed_count": sum(1 for r in rows if r["state"] == "billed"),
            "billed_charge": total("billed", "charge"),
            "studio_cost": total("studio", "cost")}


async def studio_has_gstin(db, org_id: str) -> bool:
    org = await db.organizations.find_one({"org_id": org_id or "org_default"}, {"_id": 0, "gstin": 1})
    return bool(str((org or {}).get("gstin") or "").strip())


async def recovery_for(sdb, bills: list, project_invoices: list, has_gstin: bool) -> list:
    """Rows from bills and project invoices already loaded. Only an invoice a cost was
    billed on that has since moved to another project is fetched."""
    if not bills:
        return []
    known = {i.get("id") for i in project_invoices}
    elsewhere = sorted({b["rebill_invoice_id"] for b in bills if b.get("rebill_invoice_id")} - known)
    invoices = list(project_invoices)
    if elsewhere:
        invoices += await sdb.invoices.find({"id": {"$in": elsewhere}}, _INVOICE_FIELDS).to_list(MAX_LIST_ROWS)
    return recovery_rows(bills, invoices, has_gstin)


async def project_recovery(sdb, project_id: str, has_gstin: bool) -> list:
    """Rows for one project: its vendor bills against the live invoices that bill them."""
    bills = await sdb.vendor_bills.find({"project_id": project_id}, _BILL_FIELDS).to_list(MAX_LIST_ROWS)
    if not bills:
        return []
    invoices = await sdb.invoices.find({"project_id": project_id}, _INVOICE_FIELDS).to_list(MAX_LIST_ROWS)
    return await recovery_for(sdb, bills, invoices, has_gstin)
