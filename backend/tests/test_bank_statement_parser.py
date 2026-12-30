import pytest

from core.bank_statement import parse_statement


def test_hdfc_shifted_columns_and_page_footers():
    statement = """Page No .: 1
,,,,,Statement
Date,,Narration,,,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance
01/11/26,,Payment,,,REF123,01/11/26,100,0,900
,,continued narration
Closing balance
Page No .: 2
Date,,Narration,,,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance
02/11/26,,Receipt,,,123456,02/11/26,0,50,950
,,Opening Balance,,,Dr Count,Cr Count,Debits,Credits,Closing Bal
,,1000,,,1,1,100,50,950
"""
    rows = parse_statement(statement)
    assert [r["amount"] for r in rows] == [-100, 50]
    assert rows[0]["date"] == "2026-11-01"
    assert rows[0]["description"] == "Payment continued narration"
    assert rows[1]["reference"] == "123456"


def test_standard_csv_and_invalid_upload():
    rows = parse_statement("Date,Description,Debit,Credit,Reference\n2026-11-01,Fee,20,,X\n")
    assert rows == [{"date": "2026-11-01", "description": "Fee", "reference": "X", "amount": -20}]
    with pytest.raises(ValueError, match="header"):
        parse_statement("not a statement\n")
    with pytest.raises(ValueError, match="No valid"):
        parse_statement("Date,Amount\ninvalid,0\n")


def test_hdfc_balance_mismatch_rejected():
    statement = """Date,,Narration,,,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance
01/11/26,,Payment,,,REF,01/11/26,100,0,800
,,Opening Balance
,,1000
"""
    with pytest.raises(ValueError, match="Running balance"):
        parse_statement(statement)
