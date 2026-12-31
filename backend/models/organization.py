"""Organization (Tenant) models — the top-level SaaS boundary.

A single Design Saga deployment can host many independent companies
(tenants). Each Organization has its own users, projects, vendors, etc.
Complete data isolation is enforced at the query layer via
`core.tenancy.tenant_filter()`.
"""
import re

from pydantic import BaseModel, EmailStr, Field, field_validator
from typing import Optional, List, Literal

_GSTIN = re.compile(r"^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$")
_PAN = re.compile(r"^[A-Z]{5}\d{4}[A-Z]$")



BusinessMode = Literal["consultancy", "turnkey", "hybrid"]


# ------------------------------------------------------------------
# Feature preset by business mode
# ------------------------------------------------------------------
CONSULTANCY_MODULES = {
    # Enabled for all modes
    "crm": True, "clients": True, "projects": True, "quotations": True,
    "employees": True, "attendance": True, "payroll": True,
    "accounting": True, "vendor_commissions": True, "tasks": True,
    "vendors": True,
    "documents": True, "reports": True, "loans": True, "expenses": True,
    "invoices": True,
    # Disabled for consultancy-only workspaces
    "procurement": False, "purchase_orders": False, "inventory": False,
    "material_tracking": False, "vendor_billing": False,
    "labour_billing": False, "site_material": False, "project_costing": False,
}
TURNKEY_ONLY = {
    "procurement": True, "purchase_orders": True, "inventory": True,
    "material_tracking": True, "vendor_billing": True,
    "labour_billing": True, "site_material": True, "project_costing": True,
}

MODULE_KEYS = frozenset({*CONSULTANCY_MODULES, *TURNKEY_ONLY})


def features_for_mode(mode: str) -> dict:
    """Return the default `features.modules` dict for a given business mode."""
    modules = dict(CONSULTANCY_MODULES)
    if mode in ("turnkey", "hybrid"):
        modules.update(TURNKEY_ONLY)
    return modules


class OrgBranding(BaseModel):
    logo_url: Optional[str] = None
    favicon_url: Optional[str] = None
    primary_color: Optional[str] = "#76705E"      # Design Saga taupe (see core.pdf_brand)
    accent_color: Optional[str] = "#2C2C2C"
    tagline: Optional[str] = None
    email_header: Optional[str] = None
    pdf_footer: Optional[str] = None
    pdf_show_stamp: Optional[bool] = True


class OrgAddress(BaseModel):
    line1: Optional[str] = None
    line2: Optional[str] = None
    city: Optional[str] = None
    state: Optional[str] = None
    country: Optional[str] = "India"
    pincode: Optional[str] = None


class OrgBilling(BaseModel):
    """Manual subscription bookkeeping for a tenant (no payment gateway).
    Amounts are in INR. Dates are YYYY-MM-DD strings."""
    owner_override: Optional[str] = None      # manual owner name (else primary Admin)
    amount_charged: Optional[float] = None    # one-time / setup or plan amount
    maintenance_charge: Optional[float] = None  # recurring subscription / AMC
    billing_cycle: Optional[str] = None       # monthly | quarterly | yearly
    start_date: Optional[str] = None
    renewal_date: Optional[str] = None
    notes: Optional[str] = None


class OrgCreateIn(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    slug: Optional[str] = None                    # Auto-generated if omitted
    display_name: Optional[str] = None
    admin_email: EmailStr
    admin_name: str = Field(min_length=1, max_length=120)
    employee_id_prefix: Optional[str] = Field(default=None, pattern=r"^[A-Za-z]{2,4}$")
    business_mode: BusinessMode = "hybrid"        # consultancy | turnkey | hybrid
    phone: Optional[str] = None
    website: Optional[str] = None
    gstin: Optional[str] = None
    pan: Optional[str] = None
    industry: Optional[str] = "Architecture & Interior Design"
    plan: Optional[str] = "starter"               # starter | pro | enterprise
    address: Optional[OrgAddress] = None
    branding: Optional[OrgBranding] = None
    billing: Optional[OrgBilling] = None
    notes: Optional[str] = None



class OrgUpdateIn(BaseModel):
    name: Optional[str] = None
    display_name: Optional[str] = None
    employee_id_prefix: Optional[str] = Field(default=None, pattern=r"^[A-Za-z]{2,4}$")
    business_mode: Optional[BusinessMode] = None
    phone: Optional[str] = None
    website: Optional[str] = None
    gstin: Optional[str] = None
    pan: Optional[str] = None
    industry: Optional[str] = None
    plan: Optional[str] = None
    address: Optional[OrgAddress] = None
    branding: Optional[OrgBranding] = None
    billing: Optional[OrgBilling] = None
    features: Optional[dict] = None
    notes: Optional[str] = None


class OrgStatusIn(BaseModel):
    action: str                                    # activate | suspend | deactivate


class BrandingUpdateIn(BaseModel):
    """Company Admin can update these fields for their own org."""
    display_name: Optional[str] = None
    branding: Optional[OrgBranding] = None
    address: Optional[OrgAddress] = None
    phone: Optional[str] = None
    website: Optional[str] = None
    email: Optional[EmailStr] = None
    gstin: Optional[str] = None
    pan: Optional[str] = None
    invoice_prefix: Optional[str] = None
    quotation_prefix: Optional[str] = None
    bank_details: Optional[dict] = None            # {bank, account, ifsc, upi}
    # cash: income only when money is received (default) · accrual: invoices book revenue when issued
    accounting_basis: Optional[Literal["cash", "accrual"]] = None
    signature_url: Optional[str] = None
    stamp_url: Optional[str] = None

    @field_validator("gstin", "pan")
    @classmethod
    def _tax_id_format(cls, value, info):
        # Printed on tax invoices and checked by GST: a typo makes every
        # invoice invalid (CA review 2026-11-24). Empty clears it.
        text = str(value or "").strip().upper()
        if not text:
            return value if value is None else ""
        if info.field_name == "gstin":
            pattern, label = _GSTIN, "GSTIN (15 characters, e.g. 24ABCDE1234F1Z5)"
        else:
            pattern, label = _PAN, "PAN (10 characters, e.g. ABCDE1234F)"
        if not pattern.match(text):
            raise ValueError(f"Enter a valid {label}")
        return text


DEFAULT_FEATURES = {
    "modules": features_for_mode("hybrid"),   # all modules enabled
    "limits": {
        "max_users": 500,
        "max_projects": 10000,
        "storage_mb": 5000,
    },
}
