"""Pure Decimal calculation helpers for the Architecture & Interior BOQ engine.

All money math uses Decimal + ROUND_HALF_UP (via core.money) so every line item,
room subtotal, category subtotal, and grand total foots cleanly to the paisa.
"""
from decimal import Decimal
from typing import Iterable

from core.money import money_float, percent_of, round_paise, to_decimal

BOQ_CATEGORIES = (
    "Civil Work",
    "Flooring",
    "False Ceiling",
    "Electrical",
    "Plumbing",
    "Carpentry",
    "Modular Furniture",
    "Loose Furniture",
    "Lighting",
    "Paint",
    "Wallpaper",
    "Glass",
    "Aluminium",
    "Hardware",
    "Kitchen",
    "Wardrobes",
    "Bathrooms",
    "Decorative",
    "Other",
)

INTERNAL_COST_FIELDS = frozenset({
    "material_rate",
    "labour_rate",
    "wastage_pct",
    "wastage_qty",
    "effective_qty",
    "transport",
    "installation",
    "markup_pct",
    "material_total",
    "labour_total",
    "internal_cost",
    "margin_amount",
    "margin_pct",
})


def compute_boq_line(item: dict) -> dict:
    """Return calculated internal & client figures for a single BOQ line."""
    qty = to_decimal(item.get("quantity", 0))
    wastage_pct = to_decimal(item.get("wastage_pct", 0))
    material_rate = to_decimal(item.get("material_rate", 0))
    labour_rate = to_decimal(item.get("labour_rate", 0))
    transport = round_paise(item.get("transport", 0))
    installation = round_paise(item.get("installation", 0))
    markup_pct = to_decimal(item.get("markup_pct", 0))
    discount_pct = to_decimal(item.get("discount_pct", 0))
    tax_rate = to_decimal(item.get("tax_rate", 0))

    wastage_qty = (qty * wastage_pct / Decimal(100)).quantize(Decimal("0.001"))
    effective_qty = (qty + wastage_qty).quantize(Decimal("0.001"))
    material_total = round_paise(effective_qty * material_rate)
    labour_total = round_paise(qty * labour_rate)
    internal_cost = material_total + labour_total + transport + installation

    override = item.get("client_rate_override")
    if override is not None and override != "":
        client_base = round_paise(qty * to_decimal(override))
    else:
        client_base = round_paise(internal_cost * (Decimal(1) + markup_pct / Decimal(100)))

    discount_amt = percent_of(client_base, discount_pct)
    taxable = client_base - discount_amt
    if taxable < Decimal(0):
        taxable = Decimal(0)
    tax_amt = percent_of(taxable, tax_rate)
    client_total = taxable + tax_amt

    margin_amount = taxable - internal_cost
    margin_pct = (
        float(round_paise(margin_amount * Decimal(100) / taxable))
        if taxable > Decimal(0) else 0.0
    )
    client_rate = (
        money_float(taxable / qty) if qty > Decimal(0) else 0.0
    )

    return {
        "wastage_qty": float(wastage_qty),
        "effective_qty": float(effective_qty),
        "material_total": float(material_total),
        "labour_total": float(labour_total),
        "transport": float(transport),
        "installation": float(installation),
        "internal_cost": float(internal_cost),
        "client_base": float(client_base),
        "client_rate": client_rate,
        "discount_amount": float(discount_amt),
        "taxable_amount": float(taxable),
        "tax_amount": float(tax_amt),
        "client_total": float(client_total),
        "margin_amount": float(margin_amount),
        "margin_pct": margin_pct,
    }


def summarize_boq(items: Iterable[dict], *, include_internal: bool = True) -> dict:
    """Compute grand totals plus room-wise and category-wise rollups."""
    internal_sum = Decimal(0)
    base_sum = Decimal(0)
    discount_sum = Decimal(0)
    taxable_sum = Decimal(0)
    tax_sum = Decimal(0)
    client_sum = Decimal(0)
    by_cat: dict[str, dict] = {}
    by_room: dict[str, dict] = {}
    count = 0

    for raw in items:
        count += 1
        ic = to_decimal(raw.get("internal_cost", 0))
        cb = to_decimal(raw.get("client_base", 0))
        da = to_decimal(raw.get("discount_amount", 0))
        tx = to_decimal(raw.get("taxable_amount", 0))
        ta = to_decimal(raw.get("tax_amount", 0))
        ct = to_decimal(raw.get("client_total", 0))
        internal_sum += ic
        base_sum += cb
        discount_sum += da
        taxable_sum += tx
        tax_sum += ta
        client_sum += ct

        cat = raw.get("category") or "Other"
        c_bucket = by_cat.setdefault(cat, {"category": cat, "items": 0, "internal_cost": Decimal(0),
                                           "taxable_amount": Decimal(0), "client_total": Decimal(0)})
        c_bucket["items"] += 1
        c_bucket["internal_cost"] += ic
        c_bucket["taxable_amount"] += tx
        c_bucket["client_total"] += ct

        room = raw.get("room") or "General"
        r_bucket = by_room.setdefault(room, {"room": room, "items": 0, "internal_cost": Decimal(0),
                                             "taxable_amount": Decimal(0), "client_total": Decimal(0)})
        r_bucket["items"] += 1
        r_bucket["internal_cost"] += ic
        r_bucket["taxable_amount"] += tx
        r_bucket["client_total"] += ct

    margin = taxable_sum - internal_sum
    margin_pct = (
        float(round_paise(margin * Decimal(100) / taxable_sum))
        if taxable_sum > Decimal(0) else 0.0
    )

    def _finish_bucket(bucket: dict) -> dict:
        out = {
            **{k: v for k, v in bucket.items() if k not in ("internal_cost", "taxable_amount", "client_total")},
            "taxable_amount": money_float(bucket["taxable_amount"]),
            "client_total": money_float(bucket["client_total"]),
        }
        if include_internal:
            out["internal_cost"] = money_float(bucket["internal_cost"])
        return out

    summary = {
        "item_count": count,
        "client_base": money_float(base_sum),
        "discount_total": money_float(discount_sum),
        "taxable_total": money_float(taxable_sum),
        "tax_total": money_float(tax_sum),
        "client_total": money_float(client_sum),
    }
    if include_internal:
        summary["internal_cost"] = money_float(internal_sum)
        summary["margin_amount"] = money_float(margin)
        summary["margin_pct"] = margin_pct

    return {
        "summary": summary,
        "by_category": [_finish_bucket(by_cat[k]) for k in sorted(by_cat)],
        "by_room": [_finish_bucket(by_room[k]) for k in sorted(by_room)],
    }


def strip_internal_cost(item: dict) -> dict:
    """Remove internal costing/margin fields for client-facing exports & non-finance roles."""
    return {k: v for k, v in item.items() if k not in INTERNAL_COST_FIELDS}
