"""Unbilled fee: the fee a project has earned through completed phases but not yet invoiced.

* Earned = the agreed fee x the fee share (fee_pct) of each phase marked done.
  Phases that are in progress or not started earn nothing yet.
* Invoiced = issued invoices for the project, before GST, so both sides match
  the agreed fee, which is also before GST. Drafts, cancelled invoices and
  quotations are left out.
* Unbilled = earned - invoiced. A negative figure means the project has been
  billed ahead of its completed phases.

Fee rules (core/fees.py, and the owner's decision of 2026-12-03):
* No agreed fee -> no earned figure ("fee_not_set"). The project value is never
  used as the fee here, even though it is the basis for collections.
* A project with a fee but no phase plan has no earned figure ("no_phase_plan").
  Its invoices are still reported.
"""
from core.fees import agreed_fee
from core.money import round_paise

# Invoice states in which the amount has been raised. A draft has not been raised yet.
ISSUED_STATUSES = ("sent", "overdue", "partially_paid", "paid")

STATUS_ORDER = {"unbilled": 0, "billed_ahead": 1, "up_to_date": 2, "no_phase_plan": 3, "fee_not_set": 4}


def _paise(value) -> float:
    return float(round_paise(value))


def _counts_towards_billing(invoice: dict) -> bool:
    return invoice.get("doc_type") != "quotation" and invoice.get("status") in ISSUED_STATUSES


def invoice_before_gst(invoice: dict) -> float:
    """Invoice amount before GST: the stored subtotal, or total less tax when no subtotal was stored."""
    subtotal = invoice.get("subtotal")
    if subtotal is None:
        subtotal = float(invoice.get("total") or 0) - float(invoice.get("tax") or 0)
    return _paise(subtotal)


def invoiced_before_gst(invoices: list[dict]) -> float:
    return _paise(sum(invoice_before_gst(inv) for inv in invoices if _counts_towards_billing(inv)))


def phase_shares(phases: list[dict]) -> tuple[float, float]:
    """Fee share, in percent, of all phases and of the phases marked done."""
    total = sum(float(p.get("fee_pct") or 0) for p in phases)
    done = sum(float(p.get("fee_pct") or 0) for p in phases if p.get("status") == "done")
    return round(total, 2), round(done, 2)


def project_position(project: dict, phases: list[dict], invoices: list[dict]) -> dict:
    """One project's fee position. Every money figure is before GST."""
    fee = agreed_fee(project)
    share_total, share_done = phase_shares(phases)
    invoiced = invoiced_before_gst(invoices)
    row = {
        "project_id": project.get("id"),
        "project_name": project.get("name") or project.get("id"),
        "fee_structure_type": project.get("fee_structure_type"),
        "agreed_fee": None if fee is None else _paise(fee),
        "phases_total": len(phases),
        "phases_done": sum(1 for p in phases if p.get("status") == "done"),
        "phase_share_total_pct": share_total,
        "invoice_count": sum(1 for inv in invoices if _counts_towards_billing(inv)),
        "earned": None,
        "invoiced": invoiced,
        "unbilled": None,
    }
    if fee is None:
        row["status"] = "fee_not_set"
    elif not phases:
        row["status"] = "no_phase_plan"
    else:
        earned = _paise(fee * share_done / 100.0)
        unbilled = _paise(earned - invoiced)
        row["earned"] = earned
        row["unbilled"] = unbilled
        row["status"] = "unbilled" if unbilled > 0 else "billed_ahead" if unbilled < 0 else "up_to_date"
    return row


def sort_rows(rows: list[dict]) -> list[dict]:
    """To invoice first, then billed ahead, up to date, no phase plan and fee not set.
    Within each group the largest amount comes first."""
    return sorted(rows, key=lambda r: (
        STATUS_ORDER[r["status"]],
        -abs(r["unbilled"] or 0),
        (r["project_name"] or "").lower(),
    ))


def portfolio_totals(rows: list[dict]) -> dict:
    """Totals cover only the projects that have a fee and a phase plan. Others are counted, not summed."""
    positioned = [r for r in rows if r["earned"] is not None]
    return {
        "projects": len(rows),
        "positioned": len(positioned),
        "fee_not_set": sum(1 for r in rows if r["status"] == "fee_not_set"),
        "no_phase_plan": sum(1 for r in rows if r["status"] == "no_phase_plan"),
        "earned": _paise(sum(r["earned"] for r in positioned)),
        "invoiced": _paise(sum(r["invoiced"] for r in positioned)),
        "to_invoice": _paise(sum(r["unbilled"] for r in positioned if r["unbilled"] > 0)),
        "billed_ahead": _paise(sum(-r["unbilled"] for r in positioned if r["unbilled"] < 0)),
    }
