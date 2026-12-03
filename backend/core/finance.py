"""Financial period helpers.

Indian FY convention: Apr 1 → Mar 31. The FY label is written as
`YYYY-YY` (e.g. `2025-26` covers 2025-04-01 → 2026-03-31).

Public helpers:
- `resolve_period(fy=None, from_date=None, to_date=None, as_of=None)`
    → (from_date, to_date, label) — used by every report endpoint.
- `current_fy_label()` → the FY that today's date falls into.
- `fy_choices(back=5, forward=1)` → dropdown options for the UI.
"""
import re
from datetime import date, timedelta
from typing import Optional, Tuple, List


FY_START_MONTH = 4      # April


def current_fy_label(today: Optional[date] = None) -> str:
    if today is None:
        from core.helpers import business_today
        today = business_today()
    if today.month >= FY_START_MONTH:
        start_year = today.year
    else:
        start_year = today.year - 1
    end_year = start_year + 1
    return f"{start_year}-{str(end_year)[-2:]}"


def fy_range(label: str) -> Tuple[str, str]:
    """`2025-26` → ('2025-04-01', '2026-03-31')."""
    try:
        start_str, end_short = label.split("-")
        start_year = int(start_str)
        # end_short like "26" → 2026 (assumes 2000s)
        end_year = 2000 + int(end_short) if len(end_short) == 2 else int(end_short)
    except Exception:
        raise ValueError(f"Invalid FY label: {label}")
    start = date(start_year, FY_START_MONTH, 1)
    end = date(end_year, FY_START_MONTH, 1) - timedelta(days=1)
    return start.isoformat(), end.isoformat()


def resolve_period(fy: Optional[str] = None,
                   from_date: Optional[str] = None,
                   to_date: Optional[str] = None,
                   as_of: Optional[str] = None) -> Tuple[Optional[str], Optional[str], str]:
    """Reconcile the FY/date-range/as-of triplet used by every report endpoint.

    Precedence:
        1. explicit from_date / to_date if either supplied
        2. FY label
        3. `as_of` (end date only, from_date=None → all history up to as_of)
        4. current FY

    Returns (from_date, to_date, label).
    """
    from fastapi import HTTPException
    for name, value in (("from_date", from_date), ("to_date", to_date), ("as_of", as_of)):
        if value:
            try:
                date.fromisoformat(str(value)[:10])
            except ValueError:
                raise HTTPException(status_code=400, detail=f"{name.replace('_', ' ')} must be a date like 2026-11-30")
    if from_date and to_date and str(from_date)[:10] > str(to_date)[:10]:
        raise HTTPException(status_code=400, detail="The start date is after the end date")
    if from_date or to_date:
        return from_date, to_date, "Custom"
    if fy:
        if fy.strip().lower() in {"all", "all-time", "all_time"}:
            return None, None, "All time"
        try:
            s, e = fy_range(fy)
        except ValueError:
            raise HTTPException(status_code=400, detail="Financial year must look like 2026-27")
        return s, e, f"FY {fy}"
    if as_of:
        return None, as_of, f"As of {as_of}"
    label = current_fy_label()
    s, e = fy_range(label)
    return s, e, f"FY {label}"


def fy_choices(back: int = 5, forward: int = 1) -> List[dict]:
    """Return `back` past FYs + current + `forward` future ones."""
    curr = current_fy_label()
    start_year = int(curr.split("-")[0])
    out = []
    for i in range(-back, forward + 1):
        y = start_year + i
        label = f"{y}-{str(y + 1)[-2:]}"
        s, e = fy_range(label)
        out.append({"label": label, "from": s, "to": e,
                    "is_current": label == curr})
    return out


async def require_asset_account(account_id, label: str = "Paid-from account") -> dict:
    """Payments must come from an active same-tenant asset (bank/cash) account."""
    from fastapi import HTTPException
    from .scoped_db import sdb
    if not account_id:
        raise HTTPException(400, f"{label} is required")
    acc = await sdb.accounts.find_one({"id": account_id}, {"_id": 0})
    if not acc or acc.get("active") is False:
        raise HTTPException(400, f"{label} not found")
    if acc.get("type") != "asset":
        raise HTTPException(400, f"{label} must be a bank/cash asset account")
    return acc


# ---------------------------------------------------------------------------
# Cash / Bank method-account consistency (ACC-08)
# ---------------------------------------------------------------------------
# The default chart flags "Cash" and "Petty Cash" with is_bank=True so they
# appear in cash/bank pickers. That flag alone therefore cannot prove an
# account is a real bank: a "bank transfer" posted to Cash would show Bank in
# the source module and Cash in the Daybook. Every Money In / Money Out path
# validates the recorded method against the ledger account with this rule.
CASH_ACCOUNT_NAMES = frozenset({"cash", "petty cash"})
PAYMENT_METHODS = ("cash", "bank_transfer", "upi", "cheque", "credit_card", "online", "other")


def is_cash_account(account: Optional[dict]) -> bool:
    return str((account or {}).get("name") or "").strip().casefold() in CASH_ACCOUNT_NAMES


def is_bank_account(account: Optional[dict]) -> bool:
    return bool((account or {}).get("is_bank")) and not is_cash_account(account)


# Accounts that hold value but are not money you can spend (owner data, 2026-11-23:
# Gold and an equity "drawings" account had been flagged as banks).
NOT_CASH = re.compile(
    r"^(investments?\b|gold\b|advance to -|loan from -|accounts (receivable|payable)|input gst|"
    r"fixed assets|inventory|security deposits?|vendor advances|gst payable|tds)", re.IGNORECASE)

# Mongo filter for the candidates; is_money_account() makes the final call.
MONEY_ACCOUNT_QUERY = {"type": {"$in": ["asset", None]},
                       "$or": [{"is_bank": True}, {"name": {"$in": ["Cash", "Petty Cash"]}}]}


def is_money_account(account: Optional[dict]) -> bool:
    """Cash in hand or a real bank: what the dashboard's "Cash & Bank", the cash
    flow and bank reconciliation count. An expense such as "Bank Charges" is never
    one, even if an old default chart flagged it (its name starts with "Bank"),
    and neither is an account that holds other value (gold, investments).
    Mirrors frontend lib/cashbank.js isMoneyAccount, without the active check:
    a closed bank's history still belongs in past reports."""
    a = account or {}
    if a.get("type") not in (None, "asset"):
        return False
    if not (a.get("is_bank") or is_cash_account(a)):
        return False
    return not NOT_CASH.search(str(a.get("name") or ""))


def is_card_account(account: Optional[dict]) -> bool:
    return bool((account or {}).get("is_card")) and (account or {}).get("type") == "liability"


def validate_method_account(payment_method: str, account: dict, *, label: str = "payments") -> None:
    from fastapi import HTTPException
    if payment_method not in PAYMENT_METHODS:
        raise HTTPException(status_code=400, detail="Unknown payment method")
    if is_card_account(account):
        if payment_method != "credit_card":
            raise HTTPException(status_code=400, detail=f"{account.get('name')} is a credit card: choose the credit card method")
        return
    if payment_method == "cash":
        if not is_cash_account(account):
            raise HTTPException(status_code=400, detail=f"Cash {label} must use Cash or Petty Cash")
    elif not is_bank_account(account):
        raise HTTPException(
            status_code=400,
            detail=f"Non-cash {label} must use a bank account, not Cash or Petty Cash",
        )


def method_account_problem(payment_method: Optional[str], account: Optional[dict]) -> Optional[str]:
    """Non-raising form of validate_method_account for read-only reporting."""
    method = (payment_method or "").strip()
    if not method or account is None:
        return None
    if method not in PAYMENT_METHODS:
        return f"unknown method '{method}'"
    if method == "cash" and not is_cash_account(account):
        return "cash method recorded against a non-cash account"
    if method != "cash" and not is_bank_account(account):
        return f"{method.replace('_', ' ')} recorded against {account.get('name') or 'a non-bank account'}"
    return None
