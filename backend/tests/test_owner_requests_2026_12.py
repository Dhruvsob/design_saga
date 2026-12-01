"""Owner requests, 2026-12-01: vendor vs agency, repeating reminders shown in
the studio calendar, quotation fee choice carried to the project, new projects
starting at Requirement, zero fee entries."""
import pytest
from fastapi import HTTPException

import server
from models.vendor import kind_of
from routes import calendar as cal
from routes import vendors


@pytest.mark.parametrize("agency_type,kind", [
    ("vendor", "vendor"), ("supplier", "vendor"), (None, "vendor"),
    ("agency", "agency"), ("contractor", "agency"), ("consultant", "agency"), ("freelancer", "agency"),
])
def test_sub_type_decides_vendor_or_agency(agency_type, kind):
    assert kind_of(agency_type) == kind


def test_kind_must_match_its_sub_type():
    assert vendors._resolve_kind("agency", "contractor") == "agency"
    assert vendors._resolve_kind(None, "supplier") == "vendor"
    with pytest.raises(HTTPException) as exc:
        vendors._resolve_kind("vendor", "contractor")
    assert exc.value.status_code == 400


def test_daily_repeat_shows_on_each_day_like_google():
    event = {"date": "2026-12-06", "recurrence": ["RRULE:FREQ=DAILY;COUNT=13"]}
    days = cal._occurrence_dates(event, "2026-12-06", "2026-12-09")
    assert days == ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09"]


def test_weekly_repeat_and_plain_event():
    weekly = {"date": "2026-12-01", "recurrence": ["RRULE:FREQ=WEEKLY;COUNT=3"]}
    assert cal._occurrence_dates(weekly, "2026-12-01", "2026-12-31") == ["2026-12-01", "2026-12-08", "2026-12-15"]
    once = {"date": "2026-12-06"}
    assert cal._occurrence_dates(once, "2026-12-07", "2026-12-31") == []
    assert cal._occurrence_dates(once, "2026-12-01", "2026-12-31") == ["2026-12-06"]


def test_quotation_fee_basis_becomes_the_project_fee_type():
    lump = {"proposal": {"fee": {"basis": "lump_sum", "total_fee": 250000}}}
    assert server._fee_structure_from_quotation(lump) == {
        "fee_structure_type": "lump_sum", "fee_lump_sum_amount": 250000.0}
    sqft = {"area_sqft": 1200, "proposal": {"fee": {"basis": "per_sqft", "rate_per_sqft": 150}}}
    assert server._fee_structure_from_quotation(sqft) == {
        "fee_structure_type": "per_sqft", "site_area_sqft": 1200.0, "fee_rate_per_sqft": 150.0}
    pct = {"proposal": {"fee": {"basis": "percentage", "project_cost": 3000000, "fee_percent": 6}}}
    assert server._fee_structure_from_quotation(pct) == {
        "fee_structure_type": "percentage_consultancy", "fee_project_value": 3000000.0, "fee_percentage": 6.0}
    assert server._fee_structure_from_quotation({"proposal": {"fee": {"total_fee": 5}}}) == {}


def test_new_project_is_always_at_requirement():
    payload = server.ProjectIn(name="Villa", client_id="cli_1", stage="Execution")
    assert "stage" not in payload.model_dump()          # not sent back out / not chosen on create
