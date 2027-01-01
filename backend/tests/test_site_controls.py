"""Site inspections outcome derivation tests."""

from routes import site_controls as sc


def test_inspection_outcome_prefers_fail_then_pass_then_na():
    assert sc._inspection_outcome([{"result": "pass"}, {"result": "fail"}]) == "fail"
    assert sc._inspection_outcome([{"result": "pass"}, {"result": "na"}]) == "pass"
    assert sc._inspection_outcome([{"result": "na"}]) == "na"
