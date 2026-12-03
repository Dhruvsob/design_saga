"""Only real cash and bank accounts count as money held (2026-12-04).

The default chart flagged "Bank Charges" (an expense) as a bank because its name
starts with "Bank". The dashboard's Cash & Bank then counted bank charges as money
held, and the cash flow and bank reconciliation listed it as a bank. Covers the
shared rule, the seed, the dashboard and the startup repair (real test database,
like test_meetings.py)."""
import asyncio
import inspect
import os
import uuid

from motor.motor_asyncio import AsyncIOMotorClient

from core.finance import is_money_account
from routes import accounting, finance_extras, vendors


def test_only_assets_that_hold_money_are_money_accounts():
    assert is_money_account({"name": "Bank - Primary", "type": "asset", "is_bank": True})
    assert is_money_account({"name": "Cash", "type": "asset", "is_bank": True})
    assert is_money_account({"name": "Petty Cash", "type": "asset"})            # cash by name
    assert is_money_account({"name": "HDFC Current", "is_bank": True})           # legacy row without a type
    assert not is_money_account({"name": "Bank Charges", "type": "expense", "is_bank": True})
    assert not is_money_account({"name": "Gold", "type": "asset", "is_bank": True})
    assert not is_money_account({"name": "yash drawings", "type": "equity", "is_bank": True})
    assert not is_money_account({"name": "Security Deposits", "type": "asset", "is_bank": False})
    assert not is_money_account(None)


def test_reports_that_list_cash_and_bank_use_the_shared_rule():
    for fn in (accounting.finance_dashboard, accounting.cash_flow_statement,
               finance_extras.bank_reconciliation_summary, finance_extras.upload_bank_statement):
        assert "is_money_account" in inspect.getsource(fn), fn.__name__
    assert "is_money_account" in inspect.getsource(vendors)


def test_seed_dashboard_and_startup_repair(monkeypatch):
    import core.audit as audit_module
    import core.db as db_module
    import core.scoped_db as scoped_db_module
    from core.bank_flag_repair import clear_bank_flag_on_non_assets
    from core.scoped_db import clear_scope, sdb, set_scope_from_user

    org = f"org_test_{uuid.uuid4().hex[:8]}"
    user = {"org_id": org, "role": "Admin", "user_id": f"adm_{org}", "name": "Admin",
            "permissions": ["finance.read"]}

    async def as_user(*_a, **_k):
        return user

    async def main():
        client = AsyncIOMotorClient(os.environ["MONGO_URL"])
        db = client[os.environ["DB_NAME"]]
        for module in (db_module, scoped_db_module, audit_module, accounting):
            if hasattr(module, "db"):
                monkeypatch.setattr(module, "db", db)
        monkeypatch.setattr(accounting, "require_user", as_user)
        monkeypatch.setattr(accounting, "has_permission", lambda *_a, **_k: True)
        set_scope_from_user(user)
        try:
            # A new workspace: Bank Charges is an expense, never a bank.
            await accounting._seed_coa_if_empty()
            accounts = {a["name"]: a for a in await sdb.accounts.find({}, {"_id": 0}).to_list(None)}
            assert accounts["Bank Charges"]["type"] == "expense"
            assert accounts["Bank Charges"]["is_bank"] is False
            assert accounts["Bank - Primary"]["is_bank"] is True

            # An older workspace still carries the old flag, and the bank charged ₹500.
            charges, bank = accounts["Bank Charges"], accounts["Bank - Primary"]
            await db.accounts.update_one({"id": charges["id"]}, {"$set": {"is_bank": True}})
            await db.journal_entries.insert_one({
                "id": f"je_{uuid.uuid4().hex[:10]}", "org_id": org, "date": "2026-12-01",
                "created_at": "2026-12-01T10:00:00+00:00", "narration": "Bank charges", "source": "manual",
                "lines": [
                    {"account_id": charges["id"], "account_name": "Bank Charges", "account_type": "expense",
                     "debit": 500.0, "credit": 0.0},
                    {"account_id": bank["id"], "account_name": "Bank - Primary", "account_type": "asset",
                     "debit": 0.0, "credit": 500.0}]})

            data = await accounting.finance_dashboard(None, None, None)
            listed = {row["name"]: row["balance"] for row in data["kpis"]["cash_bank_by_account"]}
            assert "Bank Charges" not in listed
            assert listed["Bank - Primary"] == -500.0
            assert data["kpis"]["cash_bank"] == -500.0      # was 0: the charge counted as money held

            # Startup repair clears the stale flag once, with an audit row.
            await clear_bank_flag_on_non_assets(db)
            fixed = await db.accounts.find_one({"id": charges["id"]}, {"_id": 0})
            assert fixed["is_bank"] is False and fixed["type"] == "expense"
            rows = await db.audit_log.count_documents(
                {"org_id": org, "action": "account.bank_flag_cleared", "target": charges["id"]})
            assert rows == 1
            await clear_bank_flag_on_non_assets(db)
            assert await db.audit_log.count_documents(
                {"org_id": org, "action": "account.bank_flag_cleared"}) == 1
        finally:
            clear_scope()
            for name in ("accounts", "journal_entries", "audit_log", "collection_receivables", "payroll_runs"):
                await db[name].delete_many({"org_id": org})
            await db.audit_chain.delete_many({"chain": org})
            client.close()

    asyncio.run(main())
