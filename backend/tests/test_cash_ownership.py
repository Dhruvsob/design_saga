import pytest

from core.cash_ownership import cash_ownership_summary, is_custodial_account


def held(id, name="Held for - Client", opening=0, **extra):
    return {"id": id, "name": name, "type": "liability", "opening_balance": opening, **extra}


def test_only_custodial_liabilities_are_reserved():
    assert is_custodial_account(held("h"))
    assert is_custodial_account(held("g", "Client trust", group="Money Held for Others"))
    for account in (held("l", "Loan from - Client"), held("a", "Customer advances"),
                    held("p", "GST Payable"), {"type": "asset", "name": "Deposit with - Client"}):
        assert not is_custodial_account(account)


def test_receipt_payout_reversal_and_opening_balances():
    accounts = [held("a", opening=100), held("b", "Held for - Other")]
    cash = [{"balance": 1000}, {"balance": 500}]
    movements = {"a": {"credit": 600, "debit": 200}, "b": {"credit": 50}}
    summary = cash_ownership_summary(cash, accounts, movements)
    assert summary["total_cash_bank_balance"] == 1500
    assert summary["outstanding_third_party_funds"] == 550
    assert summary["available_business_funds"] == 950
    assert summary["shortfall"] == 0
    # A reversal of 100 received reduces both the cash and the liability.
    movements["a"]["debit"] += 100
    reversed_summary = cash_ownership_summary([{"balance": 1400}], accounts, movements)
    assert reversed_summary["outstanding_third_party_funds"] == 450
    assert reversed_summary["available_business_funds"] == 950


def test_business_financing_and_transfers_do_not_create_custodial_funds():
    accounts = [held("h"), held("loan", "Loan from - Lender"),
                {"id": "capital", "name": "Owner Capital", "type": "equity"}]
    movements = {"h": {"credit": 200}, "loan": {"credit": 500},
                 "capital": {"credit": 300}}
    before = cash_ownership_summary([{"balance": 1000}, {"balance": 0}], accounts, movements)
    after = cash_ownership_summary([{"balance": 600}, {"balance": 400}], accounts, movements)
    assert before == after
    assert before["available_business_funds"] == 800


def test_shortfall_and_negative_party_balance_do_not_net_off():
    summary = cash_ownership_summary(
        [{"balance": 90.01}], [held("a"), held("b", "Held for - B")],
        {"a": {"credit": 100.02}, "b": {"debit": 25}},
    )
    assert summary["outstanding_third_party_funds"] == 100.02
    assert summary["available_business_funds"] == -10.01
    assert summary["shortfall"] == 10.01
    assert summary["negative_custodial_balance"] == -25


@pytest.mark.parametrize("balance", [0, 10, -10])
def test_no_custodial_accounts(balance):
    summary = cash_ownership_summary([{"balance": balance}], [], {})
    assert summary["available_business_funds"] == balance
    assert summary["outstanding_third_party_funds"] == 0


def test_cash_in_hand_display_reserves_custodial_funds_without_changing_bank_totals():
    cash = [{"account_id": "c", "name": "Cash", "balance": 191800},
            {"account_id": "p", "name": "Petty Cash", "balance": 0},
            {"account_id": "s", "name": "BANK_SBI", "balance": 190834},
            {"account_id": "h", "name": "Bank_HDFC", "balance": 9857.59}]
    summary = cash_ownership_summary(cash, [held("k", "Held for - KPR")], {"k": {"credit": 149100}})
    assert summary["own_cash_in_hand"] == 42700
    assert summary["cash_in_hand_reserved"] == 149100
    assert summary["single_positive_cash_account_id"] == "c"
    assert summary["available_business_funds"] == 243391.59
    assert cash[0]["balance"] == 191800


def test_cash_first_display_handles_insufficient_cash_and_multiple_tills():
    summary = cash_ownership_summary(
        [{"account_id": "c", "name": "Cash", "balance": 50},
         {"account_id": "p", "name": "Petty Cash", "balance": 30},
         {"account_id": "b", "name": "Bank", "balance": 100}],
        [held("k")], {"k": {"credit": 120}},
    )
    assert summary["own_cash_in_hand"] == 0
    assert summary["custodial_reserve_outside_cash"] == 40
    assert summary["single_positive_cash_account_id"] is None
    assert summary["available_business_funds"] == 60
