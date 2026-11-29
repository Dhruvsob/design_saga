"""Owner, 2026-11-30: an organised chart of accounts (groups, not one account
per small expense) and a ledger per person across all their roles."""
import pytest

from core.coa import GROUPS, account_group, suggested_home
from routes.accounting import _person_key


@pytest.mark.parametrize("name,kind,group", [
    ("Electricity", "expense", "Utilities"), ("Internet", "expense", "Utilities"),
    ("Utilities", "expense", "Utilities"), ("Food & Refreshments", "expense", "Food & Refreshments"),
    ("Fuel", "expense", "Travel & Conveyance"), ("CA Fees", "expense", "Professional Fees"),
    ("Employee Salary", "expense", "Salaries & Staff"), ("Office Helper", "expense", "Salaries & Staff"),
    ("Interest Paid", "expense", "Finance Costs"),
    ("Bank Charges", "expense", "Finance Costs"), ("Miscellaneous Expenses", "expense", "Miscellaneous"),
    ("Loan from - KPR", "liability", "Loans & Borrowings"), ("TDS Payable", "liability", "Duties & Taxes"),
    ("Held for - Client A", "liability", "Money Held for Others"), ("Advance to - Viren", "asset", "Receivables & Advances"),
    ("Deposit with - Landlord", "asset", "Deposits"), ("Gold", "asset", "Investments"),
    ("Fixed Asset - Laptop", "asset", "Fixed Assets"), ("Consultancy Income", "income", "Fee Income"),
    ("Vendor Incentive Income", "income", "Vendor Incentives & Referrals"),
    ("Owner Drawings", "equity", "Capital & Drawings"),
])
def test_every_default_kind_of_account_lands_in_a_group(name, kind, group):
    assert account_group({"name": name, "type": kind}) == group


def test_banks_cards_and_explicit_groups():
    assert account_group({"name": "BANK_SBI", "type": "asset", "is_bank": True}) == "Cash & Bank"
    assert account_group({"name": "HDFC Card", "type": "liability", "is_card": True}) == "Credit Cards"
    assert account_group({"name": "Studio plants", "type": "expense", "group": "Office Expenses"}) == "Office Expenses"
    assert account_group({"name": "Studio plants", "type": "expense", "group": "Fee Income"}) == "Other Expenses"
    assert all(len(groups) == len(set(groups)) for groups in GROUPS.values())


def test_small_expenses_have_a_home():
    assert suggested_home("Water bill") == "Utilities"
    assert suggested_home("Tea and snacks") == "Food & Refreshments"
    assert suggested_home("Parking") == "Travel"
    assert suggested_home("Architect licence renewal") is None


def test_one_person_across_roles():
    assert _person_key("Mr. Ritesh  Soni") == _person_key("ritesh soni")
    assert _person_key("KPR") == _person_key("  kpr ")
