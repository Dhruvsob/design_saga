"""Accounting models — double-entry compatible."""
from pydantic import Field, field_validator, model_validator
from typing import List, Literal, Optional

from core.url_security import external_http_url
from models.base import FiniteModel


ACCOUNT_TYPES = ["asset", "liability", "income", "expense", "equity"]

# Default Chart of Accounts (seeded on first-use per company)
DEFAULT_COA = [
    # Assets
    ("Cash", "asset", "1001"), ("Petty Cash", "asset", "1002"),
    ("Bank - Primary", "asset", "1101"), ("Fixed Assets", "asset", "1201"),
    ("Accounts Receivable", "asset", "1301"), ("Security Deposits", "asset", "1401"),
    ("Investments - Gold", "asset", "1601"),
    ("Input GST Credit", "asset", "1501"), ("Vendor Advances", "asset", "1502"),
    # Liabilities
    ("Accounts Payable", "liability", "2001"), ("GST Payable", "liability", "2101"),
    ("TDS Payable", "liability", "2102"), ("Loans", "liability", "2201"),
    ("Employee Payables", "liability", "2301"),
    ("Vendor Incentive Advances", "liability", "2302"),
    # Income
    ("Consultancy Income", "income", "3001"), ("Design Fees", "income", "3002"),
    ("Site Supervision Fees", "income", "3003"), ("Project Revenue", "income", "3004"),
    ("Interior Revenue", "income", "3005"),
    ("Vendor Incentive Income", "income", "3010"),
    ("Referral Income", "income", "3011"),
    ("Incentive Income", "income", "3012"),
    ("Other Income", "income", "3099"),
    # Expenses
    ("Employee Salary", "expense", "4001"), ("Office Rent", "expense", "4002"),
    ("Electricity", "expense", "4003"), ("Internet", "expense", "4004"),
    ("Fuel", "expense", "4005"), ("Stationery", "expense", "4006"),
    ("Marketing", "expense", "4007"), ("Software Subscriptions", "expense", "4008"),
    ("Travel", "expense", "4009"), ("Food & Refreshments", "expense", "4010"),
    ("Office Maintenance", "expense", "4011"), ("Printing", "expense", "4012"),
    ("Courier", "expense", "4013"), ("Professional Fees", "expense", "4014"),
    ("Legal Fees", "expense", "4015"), ("CA Fees", "expense", "4016"),
    # One ledger each for small, everyday costs (owner, 2026-11-30): water,
    # phone, gas -> Utilities; bank fees, SMS charges -> Bank Charges.
    ("Utilities", "expense", "4017"), ("Bank Charges", "expense", "4018"),
    ("Miscellaneous Expenses", "expense", "4099"),
    # Equity
    ("Owner Capital", "equity", "5001"), ("Owner Drawings", "equity", "5002"),
    ("Retained Earnings", "equity", "5003"),
    ("Opening Balance Adjustment", "equity", "5099"),
]


PAYMENT_METHODS = ["cash", "bank_transfer", "upi", "cheque", "credit_card", "online", "other"]


class AccountIn(FiniteModel):
    name: str
    type: str                                 # from ACCOUNT_TYPES
    code: Optional[str] = None
    parent_id: Optional[str] = None
    group: Optional[str] = Field(default=None, max_length=60)   # core.coa.GROUPS; auto when empty
    is_bank: Optional[bool] = False
    # A credit card: a liability you can pay expenses from; paying its bill
    # moves money from a bank to the card (owner, 2026-11-23).
    is_card: Optional[bool] = False
    opening_balance: Optional[float] = 0.0
    active: Optional[bool] = True
    notes: Optional[str] = None


class JournalLine(FiniteModel):
    account_id: str
    debit: Optional[float] = Field(default=0.0, ge=0)
    credit: Optional[float] = Field(default=0.0, ge=0)
    description: Optional[str] = None


class JournalIn(FiniteModel):
    date: str                                # YYYY-MM-DD
    narration: str
    reference: Optional[str] = None
    project_id: Optional[str] = None
    client_id: Optional[str] = None
    vendor_id: Optional[str] = None
    employee_id: Optional[str] = None
    lines: List[JournalLine]


class NonOperatingTransactionIn(FiniteModel):
    """Simple capital, investment and party-money movements.

    These are balance-sheet movements, not business income or expenses.
    """
    kind: Literal[
        "owner_investment", "owner_withdrawal", "gold_purchase",
        "money_given", "money_received", "repayment_received", "repayment_paid",
        "own_transfer",
        # Added 2026-11-24 (CA review): each had no correct way in before.
        "investment_purchase", "investment_sale", "asset_purchase", "tax_payment",
        "deposit_paid", "deposit_refund_received", "held_received", "held_paid_out",
    ]
    date: str
    amount: float = Field(gt=0)
    bank_account_id: str                      # own_transfer: the account the money leaves
    to_account_id: Optional[str] = Field(default=None, max_length=60)   # own_transfer only
    # The person's existing ledger (Loan from - X / Advance to - X), chosen from
    # the list. Repayments must name one; new money may name one or a new person.
    party_account_id: Optional[str] = Field(default=None, max_length=60)
    party_name: Optional[str] = Field(default=None, max_length=120)
    reference: Optional[str] = Field(default=None, max_length=120)
    notes: Optional[str] = Field(default=None, max_length=500)
    # Interest paid with a loan repayment, or received with money paid back to
    # you: booked as an expense / income, never against the principal.
    interest_amount: Optional[float] = Field(default=None, ge=0)
    # investment_purchase / asset_purchase: what was bought ("FD - SBI", "Laptop").
    item_name: Optional[str] = Field(default=None, max_length=120)
    # investment_sale: the purchase cost of the part sold (gain/loss = amount - cost).
    cost_amount: Optional[float] = Field(default=None, gt=0)
    # tax_payment: GST / TDS / PF / ESI / Professional Tax payable being paid.
    liability_account_id: Optional[str] = Field(default=None, max_length=60)


class ClientRefundIn(FiniteModel):
    """Money paid back to a client (part of a fee or an advance)."""
    date: str
    amount: float = Field(gt=0)
    client_id: str
    project_id: Optional[str] = None
    bank_account_id: str
    income_account_id: Optional[str] = None      # the income it was booked to (default: consultancy)
    payment_method: Literal[
        "cash", "bank_transfer", "upi", "cheque", "credit_card", "online", "other"
    ] = "bank_transfer"
    reference: Optional[str] = Field(default=None, max_length=120)
    notes: Optional[str] = Field(default=None, max_length=500)


class IncomeIn(FiniteModel):
    """Simple income entry (payment received). Auto-creates a journal entry."""
    date: str
    amount: float = Field(gt=0)
    client_id: Optional[str] = None
    project_id: Optional[str] = None
    vendor_id: Optional[str] = None
    employee_id: Optional[str] = None
    income_account_id: str                    # which income account
    bank_account_id: str                      # cash / bank Rx into
    payment_method: Literal[
        "cash", "bank_transfer", "upi", "cheque", "credit_card", "online", "other"
    ] = "bank_transfer"
    reference: Optional[str] = None
    invoice_id: Optional[str] = None
    milestone_id: Optional[str] = None
    notes: Optional[str] = None
    # TDS the client deducted (e.g. 10% u/s 194J): the client settled
    # amount + tds; the tds is a credit claimable from the tax department.
    tds_amount: Optional[float] = Field(default=None, ge=0)

    @field_validator("date")
    @classmethod
    def validate_income_date(cls, value):
        from datetime import date
        try:
            date.fromisoformat(value)
        except (TypeError, ValueError):
            raise ValueError("Date must be YYYY-MM-DD")
        return value


class OtherReceivableIn(FiniteModel):
    """A non-invoice collection reminder.

    It is deliberately non-posting: accounting starts only when a receipt is
    recorded.  Vendor commissions use their own source records and are not
    duplicated here.
    """
    name: str = Field(min_length=1, max_length=160)
    amount: float = Field(gt=0)
    due_date: Optional[str] = None
    client_id: Optional[str] = None
    vendor_id: Optional[str] = None
    project_id: Optional[str] = None
    income_account_id: Optional[str] = None
    reminder_date: Optional[str] = None
    reference: Optional[str] = Field(default=None, max_length=120)
    notes: Optional[str] = Field(default=None, max_length=500)
    reminder_time: Optional[str] = Field(default=None, pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    remind_before_days: Optional[int] = Field(default=None, ge=0, le=30)
    repeat_every: Optional[Literal["none", "daily", "weekly"]] = None
    invoice_id: Optional[str] = None

    @field_validator("due_date", "reminder_date")
    @classmethod
    def validate_receivable_dates(cls, value):
        if value in (None, ""):
            return value
        from datetime import date
        try:
            date.fromisoformat(value)
        except (TypeError, ValueError):
            raise ValueError("Date must be YYYY-MM-DD")
        return value


class OtherReceivableUpdate(FiniteModel):
    name: Optional[str] = Field(default=None, min_length=1, max_length=160)
    amount: Optional[float] = Field(default=None, gt=0)
    due_date: Optional[str] = None
    client_id: Optional[str] = None
    vendor_id: Optional[str] = None
    project_id: Optional[str] = None
    income_account_id: Optional[str] = None
    reminder_date: Optional[str] = None
    reference: Optional[str] = Field(default=None, max_length=120)
    notes: Optional[str] = Field(default=None, max_length=500)
    reminder_time: Optional[str] = Field(default=None, pattern=r"^([01]\d|2[0-3]):[0-5]\d$")
    remind_before_days: Optional[int] = Field(default=None, ge=0, le=30)
    repeat_every: Optional[Literal["none", "daily", "weekly"]] = None
    invoice_id: Optional[str] = None

    @field_validator("due_date", "reminder_date")
    @classmethod
    def validate_receivable_update_dates(cls, value):
        if value in (None, ""):
            return value
        from datetime import date
        try:
            date.fromisoformat(value)
        except (TypeError, ValueError):
            raise ValueError("Date must be YYYY-MM-DD")
        return value


class CollectionReceiptIn(FiniteModel):
    source_type: Literal["invoice", "milestone", "vendor_commission", "other_receivable"]
    source_id: str
    amount: float = Field(gt=0)
    date: str
    bank_account_id: str
    income_account_id: Optional[str] = None
    payment_method: Literal[
        "cash", "bank_transfer", "upi", "cheque", "credit_card", "online", "other"
    ] = "bank_transfer"
    reference: Optional[str] = Field(default=None, max_length=120)
    notes: Optional[str] = Field(default=None, max_length=500)
    tds_amount: Optional[float] = Field(default=None, ge=0)     # TDS deducted by the payer

    @field_validator("date")
    @classmethod
    def validate_receipt_date(cls, value):
        from datetime import date
        try:
            date.fromisoformat(value)
        except (TypeError, ValueError):
            raise ValueError("Date must be YYYY-MM-DD")
        return value


class ExpenseIn(FiniteModel):
    date: str
    amount: float = Field(gt=0)
    expense_account_id: str
    paid_from_account_id: str                 # cash / bank Rx out
    vendor_id: Optional[str] = None
    project_id: Optional[str] = None
    client_id: Optional[str] = None
    employee_id: Optional[str] = None
    payment_method: Literal[
        "cash", "bank_transfer", "upi", "cheque", "credit_card", "online", "other"
    ] = "bank_transfer"
    gst: Optional[float] = Field(default=0.0, ge=0)
    reference: Optional[str] = None
    bill_url: Optional[str] = None
    notes: Optional[str] = None

    @field_validator("date")
    @classmethod
    def validate_expense_date(cls, value):
        from datetime import date
        try:
            date.fromisoformat(value)
        except (TypeError, ValueError):
            raise ValueError("Date must be YYYY-MM-DD")
        return value

    @field_validator("bill_url")
    @classmethod
    def validate_bill_url(cls, value):
        return external_http_url(value) if value is not None else None


class MilestoneIn(FiniteModel):
    project_id: str
    name: str
    percent: Optional[float] = Field(default=None, gt=0, le=100)
    amount: Optional[float] = Field(default=None, gt=0)
    due_date: Optional[str] = None
    notes: Optional[str] = None

    @model_validator(mode="after")
    def require_value(self):
        if self.amount is None and self.percent is None:
            raise ValueError("Milestone amount or percent is required")
        return self


class MilestoneUpdate(FiniteModel):
    name: Optional[str] = None
    percent: Optional[float] = Field(default=None, gt=0, le=100)
    amount: Optional[float] = Field(default=None, gt=0)
    due_date: Optional[str] = None
    notes: Optional[str] = None
    status: Optional[str] = None              # pending | invoiced | paid


class VendorIn(FiniteModel):
    # Identity
    name: str
    company: Optional[str] = None
    kind: Optional[Literal["vendor", "agency"]] = None   # vendor (goods) or agency (services)
    agency_type: Optional[str] = None         # agency|vendor|contractor|sub_contractor|supplier|consultant|other
    contact_person: Optional[str] = None
    phone: Optional[str] = None
    email: Optional[str] = None
    address: Optional[str] = None
    city: Optional[str] = None
    state: Optional[str] = None
    pincode: Optional[str] = None
    # Compliance
    gstin: Optional[str] = None
    pan: Optional[str] = None
    tds_applicable: Optional[bool] = False
    tds_rate: Optional[float] = Field(default=0.0, ge=0, le=100)
    # Banking
    bank_name: Optional[str] = None
    bank_account_number: Optional[str] = None
    bank_ifsc: Optional[str] = None
    bank_branch: Optional[str] = None
    upi_id: Optional[str] = None
    # Categorisation & taxonomy
    category: Optional[str] = None            # e.g. Carpenter, Electrician, Marble, Lighting…
    tags: Optional[List[str]] = None
    # Meta
    rating: Optional[float] = Field(default=0.0, ge=0, le=5)
    active: Optional[bool] = True
    notes: Optional[str] = None
    # Multi-tenant ready (not enforced yet — see PRD)
    org_id: Optional[str] = Field(default=None, exclude=True)  # server-assigned; client value ignored
