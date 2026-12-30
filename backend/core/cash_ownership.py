"""Read-only cash ownership summary from cash and custodial liability balances."""
from decimal import Decimal, ROUND_HALF_UP

from core.coa import account_group
from core.finance import is_cash_account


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
    # The ledger does not record which bank or till contains custodial money.
    # For the cash-in-hand display, reserve outstanding funds from cash first.
    # This is a presentation assumption and never changes ledger balances.
    cash_accounts_only = [a for a in cash_accounts if is_cash_account(a)]
    cash_in_hand = sum(_cents(a.get("balance")) for a in cash_accounts_only)
    cash_reserve = min(max(cash_in_hand, 0), outstanding)
    positive_tills = [a for a in cash_accounts_only if _cents(a.get("balance")) > 0]
    single_cash_id = (positive_tills[0].get("account_id") if len(positive_tills) == 1
                      and all(_cents(a.get("balance")) >= 0 for a in cash_accounts_only) else None)
    return {
        "total_cash_bank_balance": total / 100,
        "outstanding_third_party_funds": outstanding / 100,
        "available_business_funds": available / 100,
        "cash_in_hand_balance": cash_in_hand / 100,
        "cash_in_hand_reserved": cash_reserve / 100,
        "own_cash_in_hand": (cash_in_hand - cash_reserve) / 100,
        "custodial_reserve_outside_cash": (outstanding - cash_reserve) / 100,
        "single_positive_cash_account_id": single_cash_id,
        "shortfall": max(-available, 0) / 100,
        "negative_custodial_balance": negative / 100,
        "third_party_by_account": held,
    }
