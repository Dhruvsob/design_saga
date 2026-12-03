"""Startup repair (2026-12-04): only an asset account can be a cash or bank account.

The default chart of accounts used to flag every default account whose name starts
with "Bank" as a bank. That included the expense "Bank Charges", so the dashboard's
"Cash & Bank", the cash flow and bank reconciliation treated bank charges as money
the studio holds. The seed is fixed and those reports now apply
core.finance.is_money_account; this clears the stale flag so the Chart of Accounts
agrees and an edit of the account is not refused for a flag nobody set.

Idempotent, once per account, with an audit row. Balances, journal entries, names
and codes are untouched: the flag only decides where an account is listed.
"""
import logging

from core.audit import audit
from core.helpers import iso_now

log = logging.getLogger(__name__)

REASON = "only an asset account can be a cash or bank account"


async def clear_bank_flag_on_non_assets(db) -> int:
    rows = await db.accounts.find(
        {"is_bank": True, "type": {"$nin": ["asset", None]}},
        {"_id": 0, "id": 1, "org_id": 1, "name": 1, "type": 1}).to_list(None)
    cleared = 0
    for acc in rows:
        result = await db.accounts.update_one(
            {"id": acc["id"], "org_id": acc.get("org_id"), "is_bank": True},
            {"$set": {"is_bank": False, "updated_at": iso_now()}})
        if not result.modified_count:
            continue
        await audit(None, "account.bank_flag_cleared", target=acc["id"], target_type="account",
                    meta={"name": acc.get("name"), "type": acc.get("type"), "reason": REASON},
                    org_id=acc.get("org_id"))
        cleared += 1
    if cleared:
        log.info("Cleared the bank flag on %d non-asset account(s)", cleared)
    return cleared
