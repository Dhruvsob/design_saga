"""Staff documents with an expiry date: validation, and the dashboard list of what expires soon."""
from datetime import date

import pytest
from pydantic import ValidationError

from server import DocumentIn, _expiring_staff_documents

TODAY = date(2026, 12, 3)
URL = "https://example.com/certificate.pdf"


def test_expiry_is_optional_and_blank_means_no_expiry():
    assert DocumentIn(label="COA registration", url=URL).expires_on is None
    assert DocumentIn(label="COA registration", url=URL, expires_on="  ").expires_on is None


def test_expiry_must_be_a_real_iso_date():
    assert DocumentIn(label="Licence", url=URL, expires_on="2026-12-20").expires_on == "2026-12-20"
    with pytest.raises(ValidationError):
        DocumentIn(label="Licence", url=URL, expires_on="20/12/2026")
    with pytest.raises(ValidationError):
        DocumentIn(label="Licence", url=URL, expires_on="2026-02-30")
    with pytest.raises(ValidationError):
        DocumentIn(label="Licence", url=URL, expires_on="2026-12-03garbage")
    with pytest.raises(ValidationError):
        DocumentIn(label="Licence", url=URL, expires_on="2026-12-03T10:00")


def test_patch_only_changes_the_expiry_when_the_request_sends_it():
    sent_nothing = DocumentIn(label="Licence", url=URL)
    assert "expires_on" not in sent_nothing.model_fields_set
    cleared = DocumentIn(label="Licence", url=URL, expires_on="")
    assert "expires_on" in cleared.model_fields_set
    assert cleared.expires_on is None


def test_dashboard_lists_expired_and_soon_expiring_documents_only():
    staff = [
        {"id": "e1", "first_name": "Asha", "last_name": "Rao", "documents": [
            {"label": "COA registration", "expires_on": "2026-12-20", "url": "https://x/1"},
            {"label": "Old ID", "expires_on": "2026-11-01", "url": "https://x/2"},
            {"label": "Far away", "expires_on": "2027-06-01", "url": "https://x/3"},
            {"label": "No expiry", "url": "https://x/4"},
        ]},
        {"id": "e2", "name": "Ravi", "documents": [
            {"label": "Driving licence", "expires_on": "2027-01-15"},
        ]},
    ]
    rows = _expiring_staff_documents(staff, TODAY)
    assert [r["label"] for r in rows] == ["Old ID", "COA registration", "Driving licence"]
    assert [r["expired"] for r in rows] == [True, False, False]
    assert [r["employee_name"] for r in rows] == ["Asha Rao", "Asha Rao", "Ravi"]


def test_dashboard_rows_never_carry_the_file_link():
    staff = [{"id": "e1", "name": "Asha", "documents": [
        {"label": "COA registration", "expires_on": "2026-12-20", "url": "https://x/1"}]}]
    rows = _expiring_staff_documents(staff, TODAY)
    assert rows and all("url" not in row for row in rows)


def test_the_sixty_day_horizon_is_inclusive_and_empty_input_is_empty():
    inside = [{"id": "e1", "name": "A", "documents": [{"label": "Edge", "expires_on": "2027-02-01"}]}]
    outside = [{"id": "e1", "name": "A", "documents": [{"label": "Late", "expires_on": "2027-02-02"}]}]
    assert [r["label"] for r in _expiring_staff_documents(inside, TODAY)] == ["Edge"]
    assert _expiring_staff_documents(outside, TODAY) == []
    assert _expiring_staff_documents([], TODAY) == []
