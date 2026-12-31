"""Tests for the official company stamp / seal system across all ERP PDFs."""
import io

import pytest
from PIL import Image

import server
from core import company_stamp, pdf_brand
from core.consultancy_proposal import generate_proposal_pdf
from core.financial_pdfs import (
    generate_client_statement_pdf,
    generate_payment_receipt_pdf,
    generate_purchase_order_pdf,
)
from routes import ffe, money_in, organization, payroll, transmittals
from services import storage

STAMP_PATH = "designsaga-erp/org-stamps/org_ds/" + "b" * 32 + ".png"


@pytest.fixture(autouse=True)
def _clear_caches():
    pdf_brand.clear_stamp_cache()
    pdf_brand.clear_signature_cache()
    yield
    pdf_brand.clear_stamp_cache()
    pdf_brand.clear_signature_cache()


def test_generate_stamp_png_produces_transparent_crisp_seal():
    for ink in ("blue", "taupe", "charcoal", "crimson"):
        raw = company_stamp.generate_stamp_png(
            "Design Saga",
            location="Ahmedabad, Gujarat",
            label="AUTHORISED SIGNATORY",
            gstin="24AAAAA0000A1Z5",
            ink_color=ink,
            size=600,
        )
        assert raw.startswith(b"\x89PNG")
        with Image.open(io.BytesIO(raw)) as img:
            assert img.mode == "RGBA"
            assert img.size == (600, 600)
            # Outer corners stay completely transparent
            assert img.getpixel((0, 0))[3] == 0
            assert img.getpixel((599, 599))[3] == 0
            # Center band contains stamped ink pixels
            alpha_hist = img.getchannel("A").histogram()
            assert sum(alpha_hist[100:]) > 5000


def test_stamp_storage_allowlist_and_local_persistence(monkeypatch, tmp_path):
    monkeypatch.setattr(storage, "init_storage", lambda force=False: None)
    monkeypatch.setenv("FILE_STORAGE_ROOT", str(tmp_path))

    png = company_stamp.generate_stamp_png("Design Saga", size=300)
    assert storage.STAMP_PATH_RE.fullmatch(STAMP_PATH)
    assert not storage.STAMP_PATH_RE.fullmatch("designsaga-erp/org-logos/org_ds/" + "b" * 32 + ".png")
    assert not storage.STAMP_PATH_RE.fullmatch("designsaga-erp/org-stamps/org_ds/../../evil.png")
    assert not storage.LOGO_PATH_RE.fullmatch(STAMP_PATH)

    saved = storage.save_generated_stamp_png(png, "org_ds")
    assert storage.STAMP_PATH_RE.fullmatch(saved["path"])
    got, ctype = storage.get_object(saved["path"])
    assert ctype == "image/png" and got.startswith(b"\x89PNG")


def test_pack_org_hides_stamp_path_and_exposes_has_stamp():
    packed = organization._pack_org({"org_id": "org_1", "name": "Design Saga", "stamp_path": STAMP_PATH})
    assert "stamp_path" not in packed
    assert packed["has_stamp"] is True
    packed_none = organization._pack_org({"org_id": "org_1", "name": "Design Saga"})
    assert packed_none["has_stamp"] is False


def test_stamp_png_respects_pdf_show_stamp_toggle(monkeypatch):
    png = company_stamp.generate_stamp_png("Design Saga", size=240)
    monkeypatch.setattr(storage, "get_object", lambda _p: (png, "image/png"))
    assert pdf_brand.stamp_png({"stamp_path": STAMP_PATH, "branding": {"pdf_show_stamp": True}}) == png
    assert pdf_brand.stamp_png({"stamp_path": STAMP_PATH, "branding": {"pdf_show_stamp": False}}) is None


def test_stamp_embeds_across_all_erp_pdf_generators(monkeypatch):
    png = company_stamp.generate_stamp_png("Design Saga", location="Ahmedabad, Gujarat", size=300)
    monkeypatch.setattr(pdf_brand, "stamp_png", lambda org: png if (org or {}).get("stamp_path") else None)

    plain_org = {"name": "Design Saga", "display_name": "Design Saga"}
    stamped_org = {**plain_org, "stamp_path": STAMP_PATH}

    def _assert_stamped(fn, *args, **kwargs):
        plain = fn(*args, plain_org, **kwargs)
        stamped = fn(*args, stamped_org, **kwargs)
        assert plain.startswith(b"%PDF") and stamped.startswith(b"%PDF")
        assert stamped.count(b"/Subtype /Image") > plain.count(b"/Subtype /Image"), fn.__name__

    # 1. Invoice & simple quotation
    inv = {"number": "INV-101", "doc_type": "invoice", "status": "sent",
           "items": [{"description": "Design", "quantity": 1, "rate": 10000, "amount": 10000}],
           "subtotal": 10000, "tax": 0, "total": 10000, "issue_date": "2026-12-01"}
    _assert_stamped(server.generate_invoice_pdf, inv)
    _assert_stamped(server.generate_invoice_pdf, {**inv, "doc_type": "quotation"})

    # 2. Turnkey / advanced quotation
    _assert_stamped(server.generate_quotation_pdf_adv,
                    {"type": "turnkey", "number": "QT-202", "project_title": "Villa", "client_name": "KPR"})

    # 3. Design consultancy proposal
    _assert_stamped(generate_proposal_pdf,
                    {"type": "consultancy", "number": "PR-303", "project_title": "Residence", "client_name": "KPR"})

    # 4. Payment receipt
    _assert_stamped(generate_payment_receipt_pdf,
                    {"id": "cr_1", "date": "2026-12-01", "amount": 5000, "party_name": "KPR", "status": "received"})

    # 5. Purchase order
    _assert_stamped(generate_purchase_order_pdf,
                    {"po_number": "PO-1", "order_date": "2026-12-01", "vendor_name": "Vittazio",
                     "lines": [{"item_name": "Plywood", "quantity": 1, "unit_price": 1000}],
                     "subtotal": 1000, "tax_total": 0, "grand_total": 1000})

    # 6. Client statement
    _assert_stamped(generate_client_statement_pdf,
                    {"name": "KPR"}, [], {"opening_balance": 0, "debit": 0, "credit": 0, "closing_balance": 0})

    # 7. Payment reminder
    _assert_stamped(money_in.generate_reminder_pdf,
                    {"number": "RM-1", "party_name": "KPR", "amount_due": 2000, "total_amount": 2000,
                     "due_by": "2026-12-30", "created_at": "2026-12-01"})

    # 8. Drawing transmittal
    t_plain = transmittals.transmittal_pdf({"number": "TR-1", "issued_date": "2026-12-01", "items": []}, plain_org, {"name": "Villa"})
    t_stamp = transmittals.transmittal_pdf({"number": "TR-1", "issued_date": "2026-12-01", "items": []}, stamped_org, {"name": "Villa"})
    assert t_stamp.count(b"/Subtype /Image") > t_plain.count(b"/Subtype /Image")

    # 9. Paid salary slip
    run = {"year": 2026, "month": 12, "net": 15000, "status": "paid",
           "breakdown": {"basic": 15000, "gross": 15000, "deductions_total": 0, "net": 15000}}
    s_plain = payroll._generate_salary_slip_pdf({"first_name": "A"}, run, plain_org, payroll._slip_attendance({}, run["breakdown"]))
    s_stamp = payroll._generate_salary_slip_pdf({"first_name": "A"}, run, stamped_org, payroll._slip_attendance({}, run["breakdown"]))
    assert s_stamp.count(b"/Subtype /Image") > s_plain.count(b"/Subtype /Image")

    # 10. Attendance payslip (draft)
    att = {"employee": {"name": "A", "monthly_salary": 20000}, "month": 12, "year": 2026,
           "per_day_rate": 666.67, "payable_days": 30, "lop_days": 0, "deduction": 0,
           "net_payable": 20000, "salary_configured": True,
           "summary": {"present": 22, "late": 0, "half_day": 0, "paid_leave": 0,
                       "unpaid_leave": 0, "week_off": 8, "holidays": 0, "absent": 0}}
    a_plain = payroll._generate_attendance_payslip_pdf(att, plain_org)
    a_stamp = payroll._generate_attendance_payslip_pdf(att, stamped_org)
    assert a_stamp.count(b"/Subtype /Image") > a_plain.count(b"/Subtype /Image")

    # 11. FF&E Master Schedule PDF
    f_plain = ffe._render_ffe_pdf(
        org=plain_org, project={"name": "Villa"}, areas=[], items=[], summary={"total_zones": 0, "total_items": 0},
        settings=ffe.DEFAULT_SETTINGS, show_cost=False, show_vendor=True, show_remarks=True,
    )
    f_stamp = ffe._render_ffe_pdf(
        org=stamped_org, project={"name": "Villa"}, areas=[], items=[], summary={"total_zones": 0, "total_items": 0},
        settings=ffe.DEFAULT_SETTINGS, show_cost=False, show_vendor=True, show_remarks=True,
    )
    assert f_stamp.count(b"/Subtype /Image") > f_plain.count(b"/Subtype /Image")
