"""Account groups for the chart of accounts (owner, 2026-11-30).

Ledgers stay as they are (no record changes); every account is placed in a
group, like Tally's groups, so the chart, the expense picker and the P&L read
as a short organised list: Utilities rather than Electricity, Water, Phone...
An account may carry an explicit `group` that overrides the automatic one.
"""
from __future__ import annotations

import re
from typing import Optional

GROUPS = {
    "asset": ["Cash & Bank", "Receivables & Advances", "Deposits", "Investments",
              "Fixed Assets", "Tax Credits", "Stock", "Other Assets"],
    "liability": ["Loans & Borrowings", "Credit Cards", "Payables", "Duties & Taxes",
                  "Money Held for Others", "Advances Received", "Other Liabilities"],
    "equity": ["Capital & Drawings", "Reserves"],
    "income": ["Fee Income", "Vendor Incentives & Referrals", "Interest & Investment Income", "Other Income"],
    "expense": ["Salaries & Staff", "Rent", "Utilities", "Travel & Conveyance", "Food & Refreshments",
                "Office Expenses", "Professional Fees", "Marketing", "Finance Costs",
                "Miscellaneous", "Other Expenses"],
}

_RULES = {
    "asset": [
        ("Receivables & Advances", r"^(advance to -|accounts receivable|vendor advances|employee advances|tds receivable)"),
        ("Deposits", r"^(deposit with -|security deposits?)"),
        ("Investments", r"^(investments?\b|gold$|silver$)"),
        ("Fixed Assets", r"^fixed assets?\b"),
        ("Tax Credits", r"^input gst"),
        ("Stock", r"^inventory"),
    ],
    "liability": [
        ("Loans & Borrowings", r"^(loan from -|loans?\b|loan –)"),
        ("Payables", r"^(accounts payable|employee payables|grn clearing)"),
        ("Duties & Taxes", r"^(gst payable|tds payable|pf payable|esi payable|professional tax payable)"),
        ("Money Held for Others", r"^held for -"),
        ("Advances Received", r"advances?$|incentive advances"),
    ],
    "equity": [
        ("Capital & Drawings", r"capital|drawing"),
    ],
    "income": [
        ("Vendor Incentives & Referrals", r"commission|incentive|referral"),
        ("Fee Income", r"consult|design|supervision|project revenue|interior|fee"),
        ("Interest & Investment Income", r"interest|gain on|dividend"),
    ],
    "expense": [
        ("Salaries & Staff", r"salar|wage|bonus|staff|stipend|helper|peon|driver|maid|housekeep"),
        ("Rent", r"\brent\b"),
        ("Utilities", r"electric|internet|broadband|water|phone|mobile|utilit|\bgas\b|power"),
        ("Travel & Conveyance", r"fuel|petrol|diesel|travel|convey|parking|toll|cab\b|taxi"),
        ("Food & Refreshments", r"food|refresh|tea\b|snack|meal|lunch|grocer"),
        ("Office Expenses", r"stationer|printing|courier|maintenance|software|office|repair|cleaning"),
        ("Professional Fees", r"professional|legal|\bca\b|audit|consultan"),
        ("Marketing", r"marketing|advert|promotion"),
        ("Finance Costs", r"interest|bank charge|loss on sale|processing fee"),
        ("Miscellaneous", r"misc|general|credit card"),
    ],
}
_DEFAULT = {"asset": "Other Assets", "liability": "Other Liabilities", "equity": "Reserves",
            "income": "Other Income", "expense": "Other Expenses"}


def account_group(account: dict) -> str:
    kind = account.get("type")
    explicit = account.get("group")
    if explicit and explicit in GROUPS.get(kind, []):
        return explicit
    name = str(account.get("name") or "").strip().lower()
    if kind == "asset" and (account.get("is_bank") or name in ("cash", "petty cash")):
        return "Cash & Bank"
    if kind == "liability" and account.get("is_card"):
        return "Credit Cards"
    for group, pattern in _RULES.get(kind, []):
        if re.search(pattern, name):
            return group
    return _DEFAULT.get(kind, "Other")


def group_order(kind: str, group: str) -> int:
    groups = GROUPS.get(kind, [])
    return groups.index(group) if group in groups else len(groups)


# Small, everyday expenses belong in an existing group ledger, not a new
# account each (owner: "water under Utilities, food under Food, the rest
# under Miscellaneous").
SMALL_EXPENSE_HOME = [
    (r"water|phone|mobile|recharge|\bgas\b|dth|wifi", "Utilities"),
    (r"tea|coffee|snack|lunch|dinner|meal|grocer|food|refresh|biscuit|milk", "Food & Refreshments"),
    (r"parking|toll|cab\b|taxi|auto\b|uber|ola\b|petrol|diesel|fuel", "Travel"),
    (r"pen|paper|xerox|photocopy|print|stationer", "Stationery"),
    (r"courier|postage|parcel", "Courier"),
    (r"cleaning|repair|plumb|carpent|maintenance", "Office Maintenance"),
    (r"bank charge|sms charge|annual fee|gst late|penalty", "Bank Charges"),
]


def suggested_home(name: str) -> Optional[str]:
    text = str(name or "").lower()
    for pattern, home in SMALL_EXPENSE_HOME:
        if re.search(pattern, text):
            return home
    return None
