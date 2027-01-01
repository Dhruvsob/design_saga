"""RFQ quote scoring & single-award PO creation tests."""

import pytest
from fastapi import HTTPException

from routes import rfq as rfq_routes


def test_score_quote_foots_with_decimal_math():
    lines = [
        {"id": "l1", "item_name": "Plywood", "quantity": 10},
        {"id": "l2", "item_name": "Laminate", "quantity": 5},
    ]
    scored = rfq_routes._score_quote(lines, [
        {"rfq_line_id": "l1", "unit_price": 1500, "tax_rate": 18},  # 15000 + 2700
        {"rfq_line_id": "l2", "unit_price": 800, "tax_rate": 12},   # 4000 + 480
    ])
    assert scored["subtotal"] == 19000.0
    assert scored["tax_total"] == 3180.0
    assert scored["grand_total"] == 22180.0


def test_score_quote_rejects_missing_line_rate():
    with pytest.raises(HTTPException) as exc:
        rfq_routes._score_quote([{"id": "l1", "item_name": "Tile", "quantity": 2}], [])
    assert exc.value.status_code == 400
