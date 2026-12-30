"""Read-only cash ownership summary from cash and custodial liability balances."""
from decimal import Decimal, ROUND_HALF_UP

from core.coa import account_group


def _cents(value):
    return int((Decimal(str(value or 0)) * 100).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def is_custodial_account(account):
    return account.get("type") == "liability" and (
        account_group(account) == "Money Held for Others"
        or str(account.get("name") or "").strip().casefold().startswith("held for -")
    )


def cash_ownership_summary(cash_accounts, held_accounts, movements):
    """Movements are debit/credit totals by account ID, including reversals.

    Outstanding balances are measured per custodial ledger so a negative
    balance for one party cannot offset the amount owed to another.
    """
    total = sum(_cents(a.get("balance")) for a in cash_accounts)
    held = []
    for account in held_accounts:
        if not is_custodial_account(account):
            continue
        movement = movements.get(account["id"], {})
        balance = (_cents(account.get("opening_balance")) + _cents(movement.get("credit"))
                   - _cents(movement.get("debit")))
        held.append({"account_id": account["id"], "name": account["name"],
                     "balance": balance / 100})
    held.sort(key=lambda a: a["name"].casefold())
    outstanding = sum(max(_cents(a["balance"]), 0) for a in held)
    negative = sum(min(_cents(a["balance"]), 0) for a in held)
    available = total - outstanding
    return {
        "total_cash_bank_balance": total / 100,
        "outstanding_third_party_funds": outstanding / 100,
        "available_business_funds": available / 100,
        "shortfall": max(-available, 0) / 100,
        "negative_custodial_balance": negative / 100,
        "third_party_by_account": held,
    }
