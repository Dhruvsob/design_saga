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


def test_registration_number_is_optional_trimmed_and_limited():
    assert DocumentIn(label="COA registration", url=URL).registration_number is None
    assert DocumentIn(label="COA registration", url=URL, registration_number="   ").registration_number is None
    assert DocumentIn(label="COA registration", url=URL,
                      registration_number="  CA/2015/12345 ").registration_number == "CA/2015/12345"
    assert DocumentIn(label="Licence", url=URL,
                      registration_number="SE  Licence\t42").registration_number == "SE Licence 42"
    assert DocumentIn(label="Licence", url=URL, registration_number="x" * 60).registration_number == "x" * 60
    with pytest.raises(ValidationError):
        DocumentIn(label="Licence", url=URL, registration_number="x" * 61)
    with pytest.raises(ValidationError):
        DocumentIn(label="Licence", url=URL, registration_number="CA\x00123")


def test_dashboard_rows_carry_the_registration_number():
    staff = [{"id": "e1", "name": "Asha", "documents": [
        {"label": "COA registration", "registration_number": "CA/2015/12345", "expires_on": "2026-12-20"},
        {"label": "Insurance", "expires_on": "2026-12-21"}]}]
    rows = _expiring_staff_documents(staff, TODAY)
    assert [r["registration_number"] for r in rows] == ["CA/2015/12345", None]


def test_expiry_reminder_names_the_registration_number(monkeypatch):
    import asyncio
    from types import SimpleNamespace

    import core.personal_reminders as personal_reminders

    class _Cursor:
        def __init__(self, rows):
            self._rows = iter(rows)

        def __aiter__(self):
            return self

        async def __anext__(self):
            try:
                return next(self._rows)
            except StopIteration as exc:
                raise StopAsyncIteration from exc

    staff = [{"id": "e1", "name": "Asha Rao", "user_id": "user_asha", "documents": [
        {"id": "d1", "label": "COA registration", "registration_number": "CA/2015/12345",
         "expires_on": "2026-12-10"},
        {"id": "d2", "label": "Insurance", "expires_on": "2026-12-10"},
    ]}]
    sent = []

    async def fake_emit(user_ids, kind, title, body="", **kwargs):
        sent.append((user_ids, kind, title, body))
        return 1

    monkeypatch.setattr(personal_reminders, "sdb", SimpleNamespace(
        employees=SimpleNamespace(find=lambda *_a, **_k: _Cursor(staff))))
    monkeypatch.setattr(personal_reminders, "emit", fake_emit)

    assert asyncio.run(personal_reminders._emit_doc_expiry("org_a", date(2026, 12, 3))) == 2
    assert sent == [
        (["user_asha"], "doc_expiry", "Document expires in 7 days · COA registration",
         "Asha Rao · No. CA/2015/12345 · expires 10/12/2026"),
        (["user_asha"], "doc_expiry", "Document expires in 7 days · Insurance",
         "Asha Rao · expires 10/12/2026"),
    ]


def test_the_sixty_day_horizon_is_inclusive_and_empty_input_is_empty():
    inside = [{"id": "e1", "name": "A", "documents": [{"label": "Edge", "expires_on": "2027-02-01"}]}]
    outside = [{"id": "e1", "name": "A", "documents": [{"label": "Late", "expires_on": "2027-02-02"}]}]
    assert [r["label"] for r in _expiring_staff_documents(inside, TODAY)] == ["Edge"]
    assert _expiring_staff_documents(outside, TODAY) == []
    assert _expiring_staff_documents([], TODAY) == []
