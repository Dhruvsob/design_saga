"""Password authentication + admin approval workflow.

Coexists with the existing Emergent Google OAuth flow (see /api/auth/session in
server.py). Both flows use the SAME `session_token` cookie + `user_sessions`
collection so front-end auth code stays unchanged.

Endpoints
---------
- POST /api/auth/login-password   — email OR employee_id + password → session
- POST /api/auth/change-password  — self (logged-in) — old + new
- POST /api/auth/register         — Admin-only. Create a user w/ password.
- POST /api/auth/reset-password/{user_id} — Admin-only.
- POST /api/rbac/users/{user_id}/approve — Admin-only. Approve pending user.
- POST /api/rbac/users/{user_id}/reject  — Admin-only. Reject / deactivate.
- GET  /api/rbac/pending          — list pending-approval users.

Design decisions
----------------
* bcrypt password hashes compatible with existing stored credentials.
* Brute-force: `login_attempts` collection keyed by identifier; 5 fails / 15 min
  → 429 with lockout timer.
* Session tokens are UUID hex — same shape as Google flow — stored in
  `user_sessions` with 7-day expiry. Cookie set as httpOnly + secure + SameSite=None.
* Login ID auto-assigned on user creation with the workspace's prefix:
  `DS0001`, `DS0002`, … (see core.employee_ids).
"""
from fastapi import APIRouter, HTTPException, Request, Response, Cookie, Header
from typing import Optional
from datetime import datetime, timezone, timedelta
from pydantic import BaseModel, field_validator
import asyncio
import bcrypt
import hashlib
import uuid
import os

from core.db import db
from core.helpers import iso_now, now_utc, new_id
from core.audit import audit
from core.session_response import login_response
from core.deps import ensure_user_access, require_user, get_current_user
from core.rbac import has_permission, ROLES, normalize_role, expand_permissions
from core.session_lock import APP_PIN_LENGTHS, app_pin_length
from models.user import (
    RegisterIn, LoginPasswordIn, ChangePasswordIn,
    ResetPasswordIn, ApprovalDecisionIn, validate_password_strength,
)


router = APIRouter()

MAX_FAILED = 5
MAX_FAILED_PER_IP = 30
LOCKOUT_MINUTES = 15
PIN_MAX_FAILED = 5
PIN_LOCKOUT_MINUTES = 15


class AppPinIn(BaseModel):
    pin: str


class AppPinSetupIn(BaseModel):
    pin: str
    current_pin: Optional[str] = None


# ==================================================
# helpers
# ==================================================
def hash_password(pw: str) -> str:
    return bcrypt.hashpw(pw.encode("utf-8"), bcrypt.gensalt()).decode("ascii")


def verify_password(pw: str, hashed: str) -> bool:
    try:
        return bcrypt.checkpw(pw.encode("utf-8"), hashed.encode("ascii"))
    except (TypeError, ValueError):
        return False


def _password_matches(candidates: list[dict], password: str) -> list[dict]:
    """Verify every candidate so a shared tenant-local ID is never chosen arbitrarily."""
    return [
        candidate for candidate in candidates
        if candidate.get("password_hash")
        and verify_password(password, candidate["password_hash"])
    ]


async def _next_employee_id(org_id: str) -> str:
    """Return a concurrency-safe, tenant-local login ID with the workspace's
    prefix (DS0001 for Design Saga and older workspaces)."""
    from pymongo import ReturnDocument
    from core.employee_ids import counter_kind, prefix_for_org
    org = await db.organizations.find_one({"org_id": org_id}, {"_id": 0, "employee_id_prefix": 1})
    prefix = prefix_for_org(org)
    max_num = 0
    async for u in db.users.find({"org_id": org_id, "employee_id": {"$regex": f"^{prefix}\\d+$"}},
                                 {"_id": 0, "employee_id": 1}):
        try:
            n = int(u["employee_id"][len(prefix):])
            if n > max_num:
                max_num = n
        except (ValueError, KeyError):
            pass
    key = {"org_id": org_id, "kind": counter_kind(prefix)}
    if not await db.counters.find_one(key):
        try:
            await db.counters.insert_one({**key, "seq": max_num})
        except Exception:
            pass  # A concurrent creator won the unique counter insert.
    counter = await db.counters.find_one_and_update(
        key, {"$inc": {"seq": 1}}, return_document=ReturnDocument.AFTER)
    return f"{prefix}{int(counter['seq']):04d}"


def _pack_user(u: dict) -> dict:
    """Public projection: strips password_hash, adds `permissions`, `org_id`."""
    out = {k: v for k, v in u.items() if k not in {"password_hash", "app_pin_hash"}}
    role = normalize_role(u.get("role"))
    out["role"] = role
    if isinstance(u.get("permissions"), list):
        out["permissions"] = list(u["permissions"])
    else:
        out["permissions"] = expand_permissions(role)
    # Multi-tenant fields
    from core.tenancy import DEFAULT_ORG_ID, SUPER_ADMIN_EMAILS as _SA
    if role != "SuperAdmin":
        out.setdefault("org_id", DEFAULT_ORG_ID)
    out["is_super_admin"] = (
        role == "SuperAdmin"
        or (out.get("email") or "").strip().lower() in _SA
    )
    return out


async def _set_session_cookie(response: Response, user_id: str) -> str:
    """Create a session row and set the httpOnly cookie. Returns token."""
    import secrets
    from core.helpers import session_digest
    token = secrets.token_hex(32)
    pin_configured = bool(await db.user_app_locks.find_one(
        {"user_id": user_id, "enabled": True}, {"_id": 1}))
    session = {
        "user_id": user_id,
        "session_token": session_digest(token),
        "expires_at": now_utc() + timedelta(days=7),
        "created_at": now_utc(),
    }
    session["pin_required"] = True
    if not pin_configured:
        session["pin_setup_required"] = True
    await db.user_sessions.insert_one(session)
    cookie_secure = os.environ.get("COOKIE_SECURE", "true").lower() == "true"
    response.set_cookie(
        key="session_token", value=token,
        httponly=True, secure=cookie_secure,
        samesite="lax",
        path="/", max_age=7 * 24 * 3600,
    )
    return token


def _request_ip_hash(request: Request) -> str:
    """Return an opaque source key; Caddy sanitizes X-Forwarded-For by default."""
    forwarded = request.headers.get("x-forwarded-for", "")
    address = forwarded.split(",", 1)[0].strip()
    if not address and request.client:
        address = request.client.host
    return hashlib.sha256((address or "unknown").encode("utf-8")).hexdigest()


async def _register_failed_attempt(identifier: str, ip_hash: str):
    await db.login_attempts.insert_one({
        "identifier": identifier.lower(),
        "ip_hash": ip_hash,
        "at": now_utc(),
    })


async def _check_lockout(identifier: str, ip_hash: str):
    cutoff = now_utc() - timedelta(minutes=LOCKOUT_MINUTES)
    n = await db.login_attempts.count_documents({
        "identifier": identifier.lower(),
        "at": {"$gte": cutoff},
    })
    if n >= MAX_FAILED:
        raise HTTPException(
            status_code=429,
            detail=f"Too many failed attempts. Try again after {LOCKOUT_MINUTES} minutes.",
        )
    source_failures = await db.login_attempts.count_documents({
        "ip_hash": ip_hash,
        "at": {"$gte": cutoff},
    })
    if source_failures >= MAX_FAILED_PER_IP:
        raise HTTPException(
            status_code=429,
            detail=f"Too many failed attempts. Try again after {LOCKOUT_MINUTES} minutes.",
        )


async def _clear_attempts(identifier: str):
    await db.login_attempts.delete_many({"identifier": identifier.lower()})


async def _clear_lockout_for_user(user: dict):
    """Remove any brute-force lockout for a user, keyed by BOTH their email and
    employee_id (either could have been used as the login identifier). Called
    when an Admin resets a password / approves / explicitly unlocks, so the user
    can sign in immediately instead of waiting out the 15-minute window."""
    idents = []
    if user.get("email"):
        idents.append(str(user["email"]).lower())
    if user.get("employee_id"):
        idents.append(str(user["employee_id"]).lower())
    if user.get("user_id"):
        idents.append(f"2fa:{user['user_id']}".lower())     # wrong two-step codes
    if idents:
        await db.login_attempts.delete_many({"identifier": {"$in": idents}})


async def reset_user_security_after_admin_password_change(user: dict) -> bool:
    """Revoke sessions and clear credentials that could block account recovery.

    An administrator who can replace a user's login password already controls
    that account's recovery. Keeping a forgotten app PIN after that reset would
    make the new password unusable, so the PIN is removed and must be configured
    again after the user signs in.
    """
    user_id = user["user_id"]
    await db.user_sessions.delete_many({"user_id": user_id})
    await _clear_lockout_for_user(user)
    result = await db.user_app_locks.delete_one({"user_id": user_id})
    return bool(getattr(result, "deleted_count", 0))


def _validate_app_pin(pin: str) -> str:
    value = str(pin or "").strip()
    if len(value) not in {4, 6} or not value.isdigit():
        raise HTTPException(status_code=400, detail="App PIN must contain 4 or 6 digits")
    return value


def _validate_new_app_pin(pin: str) -> str:
    value = _validate_app_pin(pin)
    weak_values = {
        "0000", "1111", "2222", "3333", "4444", "5555", "6666", "7777", "8888", "9999",
        "0123", "1234", "4321", "9876",
        "000000", "111111", "222222", "333333", "444444", "555555", "666666",
        "777777", "888888", "999999", "012345", "123456", "654321", "987654",
    }
    if value in weak_values:
        raise HTTPException(status_code=400, detail="Choose a less predictable personal App PIN")
    return value


def _current_auth_session(request: Request) -> dict:
    session = getattr(request.state, "auth_session", None)
    if not session:
        raise HTTPException(status_code=401, detail="Not authenticated")
    return session


def _utc_datetime(value):
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value)
        except ValueError:
            return None
    if not isinstance(value, datetime):
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


async def _verify_app_pin(user: dict, pin: str) -> dict:
    doc = await db.user_app_locks.find_one(
        {"user_id": user["user_id"], "enabled": True}, {"_id": 0})
    if not doc:
        raise HTTPException(status_code=409, detail="App PIN is not configured")
    locked_until = _utc_datetime(doc.get("locked_until"))
    if locked_until and locked_until > now_utc():
        seconds = max(1, int((locked_until - now_utc()).total_seconds()))
        raise HTTPException(status_code=429, detail=f"Too many incorrect PIN attempts. Try again in {seconds} seconds")
    # bcrypt is CPU-bound (~0.3-1 s); on the event loop it would stall every
    # other request of the single worker while one person unlocks.
    if await asyncio.to_thread(verify_password, str(pin or ""), doc.get("pin_hash") or ""):
        # A PIN saved before its length was recorded learns it from this correct entry.
        length = len(str(pin or ""))
        learned = {"pin_length": length} if app_pin_length(doc) is None and length in APP_PIN_LENGTHS else {}
        await db.user_app_locks.update_one(
            {"user_id": user["user_id"]},
            {"$set": {"failed_attempts": 0, "last_unlocked_at": now_utc(), **learned},
             "$unset": {"locked_until": ""}},
        )
        return doc

    # Increment atomically so parallel guesses cannot overwrite one another and
    # evade the attempt limit.
    await db.user_app_locks.update_one(
        {"user_id": user["user_id"], "enabled": True},
        {"$inc": {"failed_attempts": 1}, "$set": {"last_failed_at": now_utc()}},
    )
    current = await db.user_app_locks.find_one(
        {"user_id": user["user_id"], "enabled": True},
        {"_id": 0, "failed_attempts": 1},
    )
    failures = int((current or {}).get("failed_attempts") or 0)
    if failures >= PIN_MAX_FAILED:
        await db.user_app_locks.update_one(
            {"user_id": user["user_id"], "enabled": True},
            {"$set": {
                "locked_until": now_utc() + timedelta(minutes=PIN_LOCKOUT_MINUTES),
            }},
        )
        raise HTTPException(status_code=429, detail="Too many incorrect PIN attempts. Try again in 15 minutes")
    # 400, not 401: a wrong PIN is a typo, not an expired session. 401 makes the
    # app sign the person out and send them back to email + password.
    raise HTTPException(
        status_code=400,
        detail=f"Incorrect PIN. {PIN_MAX_FAILED - failures} attempt(s) remaining",
    )


def _identifier_query(identifier: str) -> dict:
    """Match every supported login identifier without assuming an ID format.

    Employee IDs are tenant-configurable (for example DS0001 or
    EMP-2026-0001), so classifying an identifier by a hard-coded prefix makes
    valid accounts unreachable. Candidate password verification below safely
    disambiguates tenant-local IDs that are reused by multiple organisations.
    """
    ident = identifier.strip()
    variants = list(dict.fromkeys((ident, ident.upper(), ident.lower())))
    return {"$or": [
        {"email": ident.lower()},
        {"employee_id": {"$in": variants}},
        {"user_id": ident},
    ]}


async def _narrow_to_workspace(candidates: list[dict], workspace: Optional[str]) -> list[dict]:
    """When a login ID exists in several workspaces and the sign-in page names
    one, try only that workspace's account. Falls back to every candidate when
    the workspace is unknown or has no such ID, so a stale remembered studio
    never blocks a valid sign-in."""
    if not workspace or len(candidates) < 2:
        return candidates
    from core.tenancy import DEFAULT_ORG_ID
    org = await db.organizations.find_one({"slug": workspace}, {"_id": 0, "org_id": 1})
    if not org:
        return candidates
    scoped = [c for c in candidates if (c.get("org_id") or DEFAULT_ORG_ID) == org["org_id"]]
    return scoped or candidates


def _ensure_target_in_actor_tenant(actor: dict, target: dict) -> None:
    """A workspace admin may manage only users of their own workspace, and never
    a platform (Super Admin) identity, even one whose record sits in that
    workspace: resetting its password or disabling it would hand over or lock
    the whole platform."""
    from core.tenancy import user_org_id, is_super_admin, DEFAULT_ORG_ID
    if is_super_admin(actor):
        return
    if (target.get("org_id") or DEFAULT_ORG_ID) != user_org_id(actor):
        raise HTTPException(status_code=404, detail="User not found")
    if is_super_admin(target) or normalize_role(target.get("role")) == "SuperAdmin":
        raise HTTPException(status_code=403, detail="Platform accounts are managed by platform staff only")


def _ensure_assignable_role(actor: dict, role: str) -> None:
    if normalize_role(role) == "SuperAdmin":
        raise HTTPException(
            status_code=403,
            detail="SuperAdmin is a platform identity and cannot be assigned to a tenant user",
        )


# ==================================================
# LOGIN (password)
# ==================================================
@router.post("/auth/login-password")
async def login_password(payload: LoginPasswordIn, response: Response, request: Request):
    ident = payload.identifier.strip()
    if not ident:
        raise HTTPException(status_code=400, detail="Identifier required")

    ip_hash = _request_ip_hash(request)
    await _check_lockout(ident, ip_hash)

    # Look up by email OR employee_id.
    # IMPORTANT (multi-tenant): employee_id is per-organisation — every org's
    # first admin starts at DS0001 — so it is NOT globally unique and the same
    # id legitimately exists across tenants. Email *should* be unique but we
    # defend against duplicates too. Using find_one() here would always resolve
    # to a single fixed user, so admins of *other* tenants sharing that id would
    # be rejected with "invalid credentials" even with the correct password.
    # Fix: fetch ALL candidates for the identifier and authenticate against the
    # one whose password actually matches.
    candidates = await db.users.find(_identifier_query(ident), {"_id": 0}).to_list(50)
    candidates = await _narrow_to_workspace(candidates, payload.workspace)

    matches = await asyncio.to_thread(_password_matches, candidates, payload.password)
    if len(matches) > 1:
        await _register_failed_attempt(ident, ip_hash)
        await audit(None, "auth.login_ambiguous", target_type="auth",
                    meta={"identifier_hash": hashlib.sha256(ident.lower().encode()).hexdigest()[:16],
                          "matches": len(matches), "src": ip_hash[:12]})
        raise HTTPException(
            status_code=409,
            detail="This User ID exists in more than one workspace. Sign in with your email address.",
        )
    user = matches[0] if matches else None

    if user is None:
        await _register_failed_attempt(ident, ip_hash)
        await audit(None, "auth.login_failed", target_type="auth",
                    meta={"identifier_hash": hashlib.sha256(ident.lower().encode()).hexdigest()[:16],
                          "src": ip_hash[:12]},
                    org_id=(candidates[0].get("org_id") if len(candidates) == 1 else None))
        raise HTTPException(status_code=401, detail="Invalid credentials")

    await ensure_user_access(user)

    await _clear_attempts(ident)
    # Two-step sign-in: the password was right, but no session exists until
    # the authenticator code is checked too.
    from routes.two_factor import start_two_factor_if_enabled
    challenge = await start_two_factor_if_enabled(user, "password", ip_hash)
    if challenge:
        return challenge
    return await complete_login(user, response, method="password", ip_hash=ip_hash)


async def complete_login(user: dict, response: Response, *, method: str, ip_hash: str,
                         extra_meta: Optional[dict] = None) -> dict:
    """Create the session for a person whose sign-in checks all passed, and
    return what the app needs to open (shared by password, Google and the
    two-step code)."""
    await db.users.update_one(
        {"user_id": user["user_id"]},
        {"$set": {"last_login": iso_now()}},
    )
    token = await _set_session_cookie(response, user["user_id"])
    await audit(user, "auth.login", target=user["user_id"], target_type="user",
                meta={"method": method, "src": ip_hash[:12], **(extra_meta or {})})
    fresh = await db.users.find_one({"user_id": user["user_id"]}, {"_id": 0})
    try:
        from core.deps import resolve_permissions
        from core.tenancy import user_org_id
        fresh["permissions"] = await resolve_permissions(fresh.get("role"), user_org_id(fresh))
    except Exception:
        pass
    packed = _pack_user(fresh)
    pin_lock = await db.user_app_locks.find_one(
        {"user_id": user["user_id"], "enabled": True}, {"_id": 1, "pin_length": 1})
    pin_configured = bool(pin_lock)
    packed["app_pin_enabled"] = pin_configured
    packed["app_pin_setup_required"] = not pin_configured
    packed["app_pin_locked"] = pin_configured
    packed["app_pin_length"] = app_pin_length(pin_lock)
    return login_response(packed, token)


# ==================================================
# PERSONAL APP PIN / ONE-MINUTE INACTIVITY LOCK
# ==================================================
@router.get("/auth/pin/status")
async def app_pin_status(request: Request,
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    user = await get_current_user(request, session_token, authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    await ensure_user_access(user)
    from core.session_lock import PIN_TIMEOUT_SECONDS, session_pin_locked
    session = _current_auth_session(request)
    return {
        "enabled": bool(session.get("pin_required")) and not session.get("pin_setup_required"),
        "setup_required": bool(session.get("pin_setup_required")),
        "locked": not session.get("pin_setup_required") and session_pin_locked(session),
        "timeout_seconds": PIN_TIMEOUT_SECONDS,
    }


@router.post("/auth/pin/setup")
async def setup_app_pin(payload: AppPinSetupIn, request: Request,
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    user = await get_current_user(request, session_token, authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    await ensure_user_access(user)
    session = _current_auth_session(request)
    pin = _validate_new_app_pin(payload.pin)
    existing = await db.user_app_locks.find_one(
        {"user_id": user["user_id"], "enabled": True}, {"_id": 0})
    if existing:
        await _verify_app_pin(user, payload.current_pin or "")
    else:
        from core.session_lock import session_is_recent
        if not session_is_recent(session):
            raise HTTPException(
                status_code=401,
                detail="For security, sign out and sign in again before setting your App PIN",
            )

    pin_hash = await asyncio.to_thread(hash_password, pin)
    now = now_utc()
    await db.user_app_locks.update_one(
        {"user_id": user["user_id"]},
        {"$set": {
            "user_id": user["user_id"],
            "org_id": user.get("org_id"),
            "enabled": True,
            "pin_hash": pin_hash,
            "pin_length": len(pin),
            "failed_attempts": 0,
            "updated_at": now,
            "updated_by": user["user_id"],
        }, "$setOnInsert": {"created_at": now},
         "$unset": {"locked_until": ""}},
        upsert=True,
    )
    await db.user_sessions.update_many(
        {"user_id": user["user_id"]},
        {"$set": {"pin_required": True},
         "$unset": {"pin_unlocked_until": "", "pin_setup_required": ""}},
    )
    from core.session_lock import PIN_TIMEOUT_SECONDS
    unlocked_until = now_utc() + timedelta(seconds=PIN_TIMEOUT_SECONDS)
    await db.user_sessions.update_one(
        {"session_token": session["session_token"]},
        {"$set": {"pin_required": True, "pin_unlocked_until": unlocked_until},
         "$unset": {"pin_setup_required": ""}},
    )
    await audit(user, "auth.app_pin.setup", target=user["user_id"], target_type="user",
                meta={"changed": bool(existing), "timeout_seconds": PIN_TIMEOUT_SECONDS})
    return {"ok": True, "enabled": True, "locked": False,
            "timeout_seconds": PIN_TIMEOUT_SECONDS, "app_pin_length": len(pin)}


@router.post("/auth/pin/unlock")
async def unlock_app_pin(payload: AppPinIn, request: Request,
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    user = await get_current_user(request, session_token, authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    await ensure_user_access(user)
    session = _current_auth_session(request)
    pin = _validate_app_pin(payload.pin)
    await _verify_app_pin(user, pin)
    from core.session_lock import PIN_TIMEOUT_SECONDS
    unlocked_until = now_utc() + timedelta(seconds=PIN_TIMEOUT_SECONDS)
    await db.user_sessions.update_one(
        {"session_token": session["session_token"]},
        {"$set": {"pin_required": True, "pin_unlocked_until": unlocked_until}},
    )
    await audit(user, "auth.app_pin.unlock", target=user["user_id"], target_type="user")
    return {"ok": True, "locked": False, "timeout_seconds": PIN_TIMEOUT_SECONDS,
            "app_pin_length": len(pin)}


@router.post("/auth/pin/touch")
async def touch_app_pin(request: Request,
                        session_token: Optional[str] = Cookie(default=None),
                        authorization: Optional[str] = Header(default=None)):
    user = await get_current_user(request, session_token, authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    await ensure_user_access(user)
    session = _current_auth_session(request)
    if not session.get("pin_required"):
        return {"ok": True, "enabled": False}
    from core.session_lock import PIN_TIMEOUT_SECONDS, session_pin_locked
    if session_pin_locked(session):
        raise HTTPException(status_code=423, detail="App PIN required")
    await db.user_sessions.update_one(
        {"session_token": session["session_token"]},
        {"$set": {"pin_unlocked_until": now_utc() + timedelta(seconds=PIN_TIMEOUT_SECONDS)}},
    )
    return {"ok": True, "locked": False}


@router.post("/auth/pin/lock")
async def lock_app_pin(request: Request,
                       session_token: Optional[str] = Cookie(default=None),
                       authorization: Optional[str] = Header(default=None)):
    user = await get_current_user(request, session_token, authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    await ensure_user_access(user)
    session = _current_auth_session(request)
    if session.get("pin_required"):
        await db.user_sessions.update_one(
            {"session_token": session["session_token"]},
            {"$unset": {"pin_unlocked_until": ""}},
        )
    return {"ok": True, "locked": bool(session.get("pin_required"))}


@router.post("/auth/pin/disable")
async def disable_app_pin(payload: AppPinIn, request: Request,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    user = await get_current_user(request, session_token, authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    await ensure_user_access(user)
    raise HTTPException(status_code=403, detail="App Lock is required for every account")


# ==================================================
# SIGNED-IN DEVICES (self)
# ==================================================
async def _my_live_sessions(user: dict) -> list:
    rows = await db.user_sessions.find(
        {"user_id": user["user_id"]},
        {"_id": 0, "session_token": 1, "created_at": 1, "last_seen_at": 1,
         "expires_at": 1, "user_agent": 1},
    ).to_list(200)
    now = now_utc()
    live = []
    for row in rows:
        expires = row.get("expires_at")
        if isinstance(expires, str):
            try:
                expires = datetime.fromisoformat(expires)
            except ValueError:
                expires = None          # unreadable: list it, so it can still be signed out
        if isinstance(expires, datetime) and expires.tzinfo is None:
            expires = expires.replace(tzinfo=timezone.utc)
        if isinstance(expires, datetime) and expires < now:
            continue
        live.append(row)
    return live


def _iso(value):
    if isinstance(value, datetime):
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.isoformat()
    return value


@router.get("/auth/sessions")
async def list_my_sessions(request: Request,
                           session_token: Optional[str] = Cookie(default=None),
                           authorization: Optional[str] = Header(default=None)):
    """Where this account is signed in. The current browser is listed first."""
    from core.devices import device_label, is_phone, session_public_id
    user = await require_user(request, session_token, authorization)
    current = _current_auth_session(request).get("session_token")
    out = []
    for row in await _my_live_sessions(user):
        out.append({
            "id": session_public_id(row["session_token"]),
            "device": device_label(row.get("user_agent")),
            "phone": is_phone(row.get("user_agent")),
            "signed_in_at": _iso(row.get("created_at")),
            "last_active_at": _iso(row.get("last_seen_at") or row.get("created_at")),
            "current": row["session_token"] == current,
        })
    current_rows = [s for s in out if s["current"]]
    others = sorted((s for s in out if not s["current"]),
                    key=lambda s: str(s["last_active_at"] or ""), reverse=True)
    return {"sessions": current_rows + others}


@router.delete("/auth/sessions/{session_id}")
async def sign_out_device(session_id: str, request: Request,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    """Sign out one other device. This browser signs out with Sign out instead."""
    from core.devices import device_label, session_public_id
    user = await require_user(request, session_token, authorization)
    current = _current_auth_session(request).get("session_token")
    target = next((row for row in await _my_live_sessions(user)
                   if session_public_id(row["session_token"]) == session_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="That device is already signed out.")
    if target["session_token"] == current:
        raise HTTPException(status_code=400, detail="This is the device you are using. Use Sign out instead.")
    await db.user_sessions.delete_one({"user_id": user["user_id"], "session_token": target["session_token"]})
    await audit(user, "auth.session.sign_out_device", target=user["user_id"], target_type="user",
                meta={"device": device_label(target.get("user_agent"))})
    return {"ok": True}


@router.post("/auth/sessions/sign-out-others")
async def sign_out_other_devices(request: Request,
                                 session_token: Optional[str] = Cookie(default=None),
                                 authorization: Optional[str] = Header(default=None)):
    """Sign out every device except this one, for example after losing a phone."""
    user = await require_user(request, session_token, authorization)
    current = _current_auth_session(request).get("session_token")
    if not current:
        raise HTTPException(status_code=400, detail="Could not tell which device this is. Sign in again and retry.")
    result = await db.user_sessions.delete_many(
        {"user_id": user["user_id"], "session_token": {"$ne": current}})
    count = int(getattr(result, "deleted_count", 0) or 0)
    await audit(user, "auth.session.sign_out_others", target=user["user_id"], target_type="user",
                meta={"signed_out": count})
    return {"ok": True, "signed_out": count}


# ==================================================
# CHANGE PASSWORD (self)
# ==================================================
# ==================================================
# SET PASSWORD FROM A ONE-TIME LINK (invite / reset)
# ==================================================
class InviteAcceptIn(BaseModel):
    token: str
    password: str

    @field_validator("password")
    @classmethod
    def _pw(cls, value: str) -> str:
        return validate_password_strength(value)


@router.get("/auth/invite/{token}")
async def invite_details(token: str):
    """What the set-password page shows: whose account and which workspace."""
    from core.invites import find_valid_invite
    invite = await find_valid_invite(token)
    if not invite:
        raise HTTPException(status_code=404, detail="This link has expired or was already used. Ask for a new one.")
    user = await db.users.find_one({"user_id": invite["user_id"]}, {"_id": 0, "name": 1, "email": 1})
    org = await db.organizations.find_one({"org_id": invite.get("org_id")},
                                          {"_id": 0, "name": 1, "display_name": 1}) or {}
    if not user:
        raise HTTPException(status_code=404, detail="This link has expired or was already used. Ask for a new one.")
    expires = invite["expires_at"]
    if isinstance(expires, datetime) and expires.tzinfo is None:
        expires = expires.replace(tzinfo=timezone.utc)   # Mongo returns naive UTC
    return {"name": user.get("name"), "email": user.get("email"),
            "workspace": org.get("display_name") or org.get("name"),
            "purpose": invite.get("purpose"),
            "expires_at": expires.isoformat() if isinstance(expires, datetime) else expires}


@router.post("/auth/invite/accept")
async def accept_invite(payload: InviteAcceptIn):
    """Set the account's password from a one-time link; existing sessions end."""
    from core.invites import find_valid_invite, mark_used
    invite = await find_valid_invite(payload.token)
    if not invite or not await mark_used(invite):
        raise HTTPException(status_code=404, detail="This link has expired or was already used. Ask for a new one.")
    user = await db.users.find_one({"user_id": invite["user_id"]}, {"_id": 0})
    if not user:
        raise HTTPException(status_code=404, detail="This link has expired or was already used. Ask for a new one.")
    password_hash = await asyncio.to_thread(hash_password, payload.password)
    await db.users.update_one({"user_id": user["user_id"]}, {"$set": {
        "password_hash": password_hash, "password_updated_at": iso_now(), "auth_type": "password",
    }})
    await reset_user_security_after_admin_password_change(user)
    await audit(user, "user.password_set_from_link", target=user["user_id"], target_type="user",
                meta={"purpose": invite.get("purpose")}, org_id=user.get("org_id"))
    return {"ok": True, "email": user.get("email")}


@router.post("/auth/change-password")
async def change_password(payload: ChangePasswordIn, request: Request, response: Response,
                          session_token: Optional[str] = Cookie(default=None),
                          authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    if not user.get("password_hash"):
        raise HTTPException(status_code=400,
                            detail="This account has no password (Google-only). "
                                   "Ask an Admin to set one.")
    if not verify_password(payload.old_password, user["password_hash"]):
        raise HTTPException(status_code=401, detail="Old password is incorrect")
    await db.users.update_one(
        {"user_id": user["user_id"]},
        {"$set": {"password_hash": hash_password(payload.new_password),
                  "password_updated_at": iso_now()}}
    )
    await db.user_sessions.delete_many({"user_id": user["user_id"]})
    await audit(user, "auth.password_change", target=user["user_id"], target_type="user",
                meta={"sessions_revoked": True})
    response.delete_cookie("session_token", path="/")
    return {"ok": True, "reauthenticate": True}


# ==================================================
# REGISTER (Admin creates a user)
# ==================================================
@router.post("/auth/register")
async def admin_register(payload: RegisterIn, request: Request,
                         session_token: Optional[str] = Cookie(default=None),
                         authorization: Optional[str] = Header(default=None)):
    admin = await require_user(request, session_token, authorization)
    if not has_permission(admin, "*.*"):
        raise HTTPException(status_code=403, detail="Admin only")

    email = payload.email.lower().strip()
    if await db.users.find_one({"email": email}):
        raise HTTPException(status_code=409, detail="Email already registered")

    # Plan limit — max users per tenant
    from core.tenancy import user_org_id, is_super_admin
    _org_id = admin.get("org_id") if is_super_admin(admin) else user_org_id(admin)
    if not _org_id:
        raise HTTPException(status_code=400, detail="Select a tenant before creating a tenant user")
    if _org_id:
        from core.limits import _tenant_limits
        _max = (await _tenant_limits(_org_id)).get("max_users")
        if _max:
            _current = await db.users.count_documents(
                {"org_id": _org_id, "is_active": {"$ne": False}})
            if _current >= _max:
                raise HTTPException(status_code=402,
                                    detail=f"User limit reached ({_current}/{_max}). Upgrade your plan.")

    role = normalize_role(payload.role)
    _ensure_assignable_role(admin, role)
    user_id = f"user_{uuid.uuid4().hex[:12]}"
    employee_id = await _next_employee_id(_org_id)
    # Multi-tenant: new users inherit the admin's org
    from core.tenancy import user_org_id
    doc = {
        "user_id": user_id,
        "org_id": _org_id,
        "employee_id": employee_id,
        "email": email,
        "name": payload.name.strip(),
        "phone": payload.phone,
        "role": role,
        "password_hash": hash_password(payload.password),
        "is_active": True,
        "approval_status": "approved" if payload.approve_immediately else "pending",
        "auth_type": "password",
        "created_at": iso_now(),
        "created_by": admin["user_id"],
    }
    await db.users.insert_one(dict(doc))
    await audit(admin, "user.create", target=user_id, target_type="user",
                meta={"role": role, "approval_status": doc["approval_status"]},
                org_id=_org_id)
    return _pack_user(doc)


# ==================================================
# RESET PASSWORD (Admin)
# ==================================================
@router.post("/auth/reset-password/{user_id}")
async def admin_reset_password(user_id: str, payload: ResetPasswordIn, request: Request,
                               session_token: Optional[str] = Cookie(default=None),
                               authorization: Optional[str] = Header(default=None)):
    admin = await require_user(request, session_token, authorization)
    if not has_permission(admin, "*.*"):
        raise HTTPException(status_code=403, detail="Admin only")
    target = await db.users.find_one({"user_id": user_id}, {"_id": 0})
    if not target:
        raise HTTPException(status_code=404, detail="User not found")
    _ensure_target_in_actor_tenant(admin, target)
    await db.users.update_one(
        {"user_id": user_id},
        {"$set": {"password_hash": hash_password(payload.new_password),
                  "password_updated_at": iso_now(),
                  "password_reset_by": admin["user_id"]}}
    )
    app_pin_reset = await reset_user_security_after_admin_password_change(target)
    await audit(admin, "user.password_reset", target=user_id, target_type="user",
                meta={"sessions_revoked": True, "app_pin_reset": app_pin_reset},
                org_id=target.get("org_id"))
    return {"ok": True, "unlocked": True, "app_pin_reset": app_pin_reset}


@router.post("/auth/reset-link/{user_id}")
async def admin_reset_link(user_id: str, request: Request,
                           session_token: Optional[str] = Cookie(default=None),
                           authorization: Optional[str] = Header(default=None)):
    """Create a one-time link for a user to choose their own password, as an
    alternative to the admin typing one. Their current password keeps working
    until the link is used."""
    admin = await require_user(request, session_token, authorization)
    if not has_permission(admin, "*.*"):
        raise HTTPException(status_code=403, detail="Admin only")
    target = await db.users.find_one({"user_id": user_id}, {"_id": 0})
    if not target:
        raise HTTPException(status_code=404, detail="User not found")
    _ensure_target_in_actor_tenant(admin, target)
    if not target.get("email"):
        raise HTTPException(status_code=400, detail="This user has no email address")
    from core.invites import issue_set_password_link
    invite_path = await issue_set_password_link(target, "reset", admin["user_id"])
    await audit(admin, "user.password_link_created", target=user_id, target_type="user",
                org_id=target.get("org_id"))
    return {"invite_path": invite_path}


# ==================================================
# UNLOCK (Admin clears a brute-force lockout)
# ==================================================
@router.post("/rbac/users/{user_id}/unlock")
async def unlock_user(user_id: str, request: Request,
                      session_token: Optional[str] = Cookie(default=None),
                      authorization: Optional[str] = Header(default=None)):
    admin = await require_user(request, session_token, authorization)
    if not has_permission(admin, "*.*"):
        raise HTTPException(status_code=403, detail="Admin only")
    target = await db.users.find_one({"user_id": user_id}, {"_id": 0})
    if not target:
        raise HTTPException(status_code=404, detail="User not found")
    _ensure_target_in_actor_tenant(admin, target)
    await _clear_lockout_for_user(target)
    await audit(admin, "user.unlock", target=user_id, target_type="user",
                org_id=target.get("org_id"))
    return {"ok": True, "unlocked": True}


# ==================================================
# DELETE (Admin removes a deactivated user's login)
# ==================================================
@router.delete("/rbac/users/{user_id}")
async def delete_user(user_id: str, request: Request,
                      session_token: Optional[str] = Cookie(default=None),
                      authorization: Optional[str] = Header(default=None)):
    """Remove a deactivated user's login for good (owner, 2026-11-23: a former
    team member could only be deactivated, never removed).

    Deletes the login and personal access data (sessions, PIN, notifications,
    preferences, calendar connection). Kept: the audit trail, and any employee
    record with its attendance and payroll history (unlinked from the login),
    because the books and statutory records depend on them.
    """
    admin = await require_user(request, session_token, authorization)
    if not has_permission(admin, "*.*"):
        raise HTTPException(status_code=403, detail="Admin only")
    target = await db.users.find_one({"user_id": user_id}, {"_id": 0})
    if not target:
        raise HTTPException(status_code=404, detail="User not found")
    _ensure_target_in_actor_tenant(admin, target)
    if target["user_id"] == admin["user_id"]:
        raise HTTPException(status_code=400, detail="You cannot delete your own account")
    if target.get("role") == "SuperAdmin" or target.get("is_super_admin"):
        raise HTTPException(status_code=403, detail="Platform accounts are managed by platform staff")
    if target.get("is_active") is not False and target.get("approval_status") != "rejected":
        raise HTTPException(status_code=409, detail="Deactivate this user first, then delete")
    org_id = target.get("org_id")
    for coll in ("user_sessions", "user_app_locks", "user_two_factor", "two_factor_challenges",
                 "notifications", "notification_preferences",
                 "user_favorite_accounts", "google_calendar_connections", "google_calendar_sync_queue",
                 "google_calendar_synced_events", "ai_messages"):
        await db[coll].delete_many({"user_id": user_id})
    kept = await db.employees.update_many(
        {"org_id": org_id, "user_id": user_id},
        {"$unset": {"user_id": ""}, "$set": {"login_deleted_at": iso_now(),
                                             "login_deleted_by": admin["user_id"]}})
    await db.users.delete_one({"user_id": user_id})
    await audit(admin, "user.delete", target=user_id, target_type="user",
                meta={"email": target.get("email"), "name": target.get("name"),
                      "employee_records_kept": kept.modified_count},
                org_id=org_id)
    return {"ok": True, "deleted": user_id, "employee_records_kept": kept.modified_count}


# ==================================================
# APPROVAL WORKFLOW
# ==================================================
@router.get("/rbac/pending")
async def list_pending(request: Request,
                       session_token: Optional[str] = Cookie(default=None),
                       authorization: Optional[str] = Header(default=None)):
    admin = await require_user(request, session_token, authorization)
    if not has_permission(admin, "*.*"):
        raise HTTPException(status_code=403, detail="Admin only")
    from core.tenancy import tenant_filter as _tfilter
    rows = await db.users.find({**_tfilter(admin), "approval_status": "pending"}, {"_id": 0}) \
                         .sort("created_at", 1).to_list(200)
    return [_pack_user(u) for u in rows]


@router.post("/rbac/users/{user_id}/approve")
async def approve_user(user_id: str, payload: ApprovalDecisionIn, request: Request,
                       session_token: Optional[str] = Cookie(default=None),
                       authorization: Optional[str] = Header(default=None)):
    admin = await require_user(request, session_token, authorization)
    if not has_permission(admin, "*.*"):
        raise HTTPException(status_code=403, detail="Admin only")
    target = await db.users.find_one({"user_id": user_id}, {"_id": 0})
    if not target:
        raise HTTPException(status_code=404, detail="User not found")
    # Tenant isolation: non-super Admins can only approve users in their own org.
    _ensure_target_in_actor_tenant(admin, target)

    if payload.decision == "approve":
        role = normalize_role(payload.role or target.get("role") or "Employee")
        _ensure_assignable_role(admin, role)
        # Assign employee_id if missing
        emp_id = target.get("employee_id") or await _next_employee_id(target.get("org_id") or "org_default")
        await db.users.update_one({"user_id": user_id}, {"$set": {
            "approval_status": "approved",
            "is_active": True,
            "role": role,
            "employee_id": emp_id,
            "approved_at": iso_now(),
            "approved_by": admin["user_id"],
        }})
        # Clear any lockout so a freshly-approved user can sign in right away.
        fresh_target = await db.users.find_one({"user_id": user_id}, {"_id": 0})
        if fresh_target:
            await _clear_lockout_for_user(fresh_target)
        # Notify the newly approved user
        try:
            from core.notifications import emit as _notify
            await _notify(
                [user_id], "account_approved",
                "Your account is approved.",
                body=f"Welcome aboard. You've been assigned the role of {role} (ID {emp_id}).",
                link="/dashboard",
                priority="high",
                meta={"role": role, "employee_id": emp_id},
            )
        except Exception:
            pass
    elif payload.decision == "reject":
        await db.users.update_one({"user_id": user_id}, {"$set": {
            "approval_status": "rejected",
            "is_active": False,
            "rejected_at": iso_now(),
            "rejected_by": admin["user_id"],
            "rejection_reason": payload.reason,
        }})
        # Kill any active sessions
        await db.user_sessions.delete_many({"user_id": user_id})
    else:
        raise HTTPException(status_code=400, detail="decision must be approve|reject")

    fresh = await db.users.find_one({"user_id": user_id}, {"_id": 0})
    await audit(admin, f"user.{payload.decision}", target=user_id, target_type="user",
                meta={"role": fresh.get("role"), "reason": payload.reason or None},
                org_id=target.get("org_id"))
    return _pack_user(fresh)
