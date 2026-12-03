"""An unexpected server error answers with a sentence and a reference, never a bare
"Internal Server Error", leaks nothing from the exception, keeps the security headers,
and leaves its traceback in the log under the same request ID (OWASP Top 10:2025 A10)."""
import logging

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from starlette.middleware.base import BaseHTTPMiddleware

from core.http_security import security_middleware


def _client() -> TestClient:
    app = FastAPI()

    @app.get("/api/boom")
    async def boom_read():
        raise RuntimeError("secret value 12345 from a query")

    @app.post("/api/boom")
    async def boom_write():
        raise KeyError("half saved")

    @app.get("/api/missing")
    async def missing():
        raise HTTPException(status_code=404, detail="Project not found")

    app.add_middleware(BaseHTTPMiddleware, dispatch=security_middleware)
    return TestClient(app)


def test_unexpected_read_error_gets_a_reference_and_no_internals(caplog):
    with caplog.at_level(logging.ERROR, logger="errors"):
        res = _client().get("/api/boom", headers={"X-Request-ID": "abcdef1234567890"})
    assert res.status_code == 500
    body = res.json()
    assert body["reference"] == "abcdef12"
    assert "try again" in body["detail"] and "abcdef12" in body["detail"]
    assert "secret value" not in res.text and "RuntimeError" not in res.text
    assert res.headers["X-Request-ID"] == "abcdef1234567890"
    assert res.headers["X-Content-Type-Options"] == "nosniff"
    assert res.headers["Cache-Control"] == "no-store"
    logged = [r for r in caplog.records if "abcdef1234567890" in r.getMessage()]
    assert logged and logged[0].exc_info, "the traceback must be logged with the request ID"


def test_unexpected_write_error_asks_for_a_check_before_a_retry():
    res = _client().post("/api/boom")
    assert res.status_code == 500
    detail = res.json()["detail"]
    assert "may not have been saved" in detail and "Refresh and check" in detail
    assert "half saved" not in res.text


def test_planned_errors_pass_through_unchanged():
    res = _client().get("/api/missing")
    assert res.status_code == 404
    assert res.json() == {"detail": "Project not found"}
