"""Regression tests for Consultancy vs Turnkey vs Hybrid SaaS isolation.

Ensures a tenant on `consultancy` mode never gets Purchase Orders, GRNs, or
Vendor Billing exposed via module maps, vendor endpoints, search, or project
detail flags — while keeping Vendor Commissions/Incentives accessible and
keeping Turnkey/Hybrid workspaces fully enabled.
"""
import ast
from pathlib import Path

from core.deps import _MODULE_PATH_MAP
from models.organization import features_for_mode


BACKEND = Path(__file__).resolve().parents[1]


def test_consultancy_preset_disables_all_turnkey_procurement_modules():
    mods = features_for_mode("consultancy")
    for key in (
        "purchase_orders", "procurement", "inventory",
        "material_tracking", "vendor_billing", "labour_billing",
        "site_material", "project_costing",
    ):
        assert mods[key] is False, f"{key} must be OFF in consultancy mode"
    for key in ("crm", "clients", "projects", "quotations", "vendors", "vendor_commissions", "invoices", "accounting"):
        assert mods[key] is True, f"{key} must stay ON in consultancy mode"


def test_turnkey_and_hybrid_presets_enable_procurement_and_billing():
    for mode in ("turnkey", "hybrid"):
        mods = features_for_mode(mode)
        assert mods["purchase_orders"] is True
        assert mods["vendor_billing"] is True
        assert mods["vendor_commissions"] is True


def test_module_path_map_covers_grns_and_vendor_billing():
    mapped = dict(_MODULE_PATH_MAP)
    assert mapped["/api/purchase-orders"] == "purchase_orders"
    assert mapped["/api/grns"] == "purchase_orders"
    assert mapped["/api/vendor-bills"] == "vendor_billing"
    assert mapped["/api/vendor-payments"] == "vendor_billing"


def test_vendor_billing_endpoints_enforce_vendor_billing_module_but_commissions_do_not():
    src = (BACKEND / "routes" / "vendors.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    gated = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            calls = ast.unparse(node)
            if 'require_module(user, "vendor_billing")' in calls or "require_module(user, 'vendor_billing')" in calls:
                gated.add(node.name)
    for fn in (
        "create_vendor_bill", "list_vendor_bills", "get_vendor_bill",
        "update_vendor_bill", "delete_vendor_bill",
        "create_vendor_payment", "list_vendor_payments",
        "update_vendor_payment_metadata", "delete_vendor_payment",
        "vendor_full_ledger",
    ):
        assert fn in gated, f"{fn} must call require_module(user, 'vendor_billing')"
    for fn in ("get_vendor_commercial", "vendor_commission_ledger"):
        assert fn not in gated, f"{fn} must remain available to consultancy studios"


def test_search_and_operations_enforce_auth_and_module_gating():
    search_src = (BACKEND / "routes" / "search.py").read_text(encoding="utf-8")
    assert 'mod_on("purchase_orders")' in search_src
    assert "for_org_id" in search_src

    ops_src = (BACKEND / "routes" / "operations.py").read_text(encoding="utf-8")
    assert "await require_user(" in ops_src
    assert 'await require_module(user, "projects")' in ops_src
    assert 'has_permission(user, "projects.read")' in ops_src
    assert "project_visibility_query(user)" in ops_src
