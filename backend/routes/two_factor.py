"""Two-step sign-in with an authenticator app (owner, 2026-12-04).

Sign-in with it on:
  1. password (or Google) is checked as before;
  2. instead of a session, the browser gets a 5-minute challenge;
  3. POST /auth/two-factor/verify with the challenge and the 6-digit code (or a
     one-time recovery code) creates the session.

Each person turns it on for themselves from the Security dialog (App PIN and
devices). An admin can reset it for someone who lost their phone; that signs
them out everywhere, and they sign in with just their password until they set
it up again.

Limits: 5 wrong codes per challenge, and 5 per person per 15 minutes across
challenges (identifier ``2fa:<user_id>`` in ``login_attempts``, cleared by the
admin Unlock). A code is accepted once (the last used 30-second step is kept).
"""
from datetime import timedelta
from typing import Optional

from fastapi import APIRouter, Cookie, Header, HTTPException, Request, Response
from pydantic import BaseModel, Field
from pymongo import ReturnDocument

from core import two_factor as tf
from core.audit import audit
from core.db import db
from core.deps import ensure_user_access, require_user
from core.helpers import iso_now, now_utc
from core.rbac import has_permission

router = APIRouter()


class TwoFactorVerifyIn(BaseModel):
    challenge: str = Field(min_length=20, max_length=200)
    code: str = Field(min_length=1, max_length=40)


class TwoFactorSetupIn(BaseModel):
    password: Optional[str] = Field(default=None, max_length=200)


class TwoFactorCodeIn(BaseModel):
    code: str = Field(min_length=1, max_length=40)
    password: Optional[str] = Field(default=None, max_length=200)


class TwoFactorPolicyIn(BaseModel):
    admins_must_use: bool


async def admins_must_use_two_step(org_id: Optional[str]) -> bool:
    """The studio's rule that every admin uses two-step sign-in."""
    if not org_id:
        return False
    org = await db.organizations.find_one({"org_id": org_id}, {"_id": 0, "security_policy": 1}) or {}
    return bool((org.get("security_policy") or {}).get("admins_must_use_two_step"))


# ------------------------------------------------------------------ helpers
def _as_utc(value):
    from routes.auth import _utc_datetime
    return _utc_datetime(value)


async def two_factor_enabled(user_id: str) -> bool:
    if not user_id:
        return False
    return bool(await db.user_two_factor.find_one(
        {"user_id": user_id, "enabled": True}, {"_id": 1}))


async def start_two_factor_if_enabled(user: dict, method: str, ip_hash: str) -> Optional[dict]:
    """After the password (or Google) is right: when the person has two-step
    sign-in on, store a short-lived challenge and return what the sign-in
    page needs to ask for the code. None when two-step is off."""
    if not await two_factor_enabled(user.get("user_id")):
        return None
    value, digest = tf.new_challenge()
    await db.two_factor_challenges.insert_one({
        "challenge_hash": digest,
        "user_id": user["user_id"],
        "method": method,
        "attempts": 0,
        "ip_hash": ip_hash,
        "created_at": now_utc(),
        "expires_at": now_utc() + timedelta(seconds=tf.CHALLENGE_SECONDS),
    })
    await audit(user, "auth.two_factor_challenge", target=user["user_id"], target_type="user",
                meta={"method": method, "src": ip_hash[:12]}, org_id=user.get("org_id"))
    return {
        "two_factor_required": True,
        "challenge": value,
        "expires_in": tf.CHALLENGE_SECONDS,
        "method": method,
    }


async def _accept_code(user_id: str, code: str) -> Optional[str]:
    """'authenticator' or 'recovery_code' when the code is right and unused
    (and marks it used), else None. Both updates are conditional, so two
    requests racing with one code cannot both succeed."""
    doc = await db.user_two_factor.find_one({"user_id": user_id, "enabled": True}, {"_id": 0})
    if not doc:
        return None
    now = now_utc()
    if tf.looks_like_recovery(code):
        digest = tf.recovery_hash(code)
        res = await db.user_two_factor.update_one(
            {"user_id": user_id, "enabled": True, "recovery_hashes": digest},
            {"$pull": {"recovery_hashes": digest},
             "$set": {"last_recovery_used_at": now, "last_used_at": now}})
        return "recovery_code" if getattr(res, "modified_count", 0) else None
    secret = tf.unseal(doc.get("secret_enc"))
    step = tf.matching_step(secret, code)
    if step is None:
        return None
    res = await db.user_two_factor.update_one(
        {"user_id": user_id, "enabled": True,
         "$or": [{"last_step": {"$lt": step}}, {"last_step": {"$exists": False}}]},
        {"$set": {"last_step": step, "last_used_at": now}})
    return "authenticator" if getattr(res, "modified_count", 0) else None


async def _notify(user_id: str, title: str, body: str) -> None:
    """A security notice in the person's bell (never blocks the action)."""
    try:
        from core.notifications import emit
        await emit([user_id], "info", title, body, link="/dashboard?security=1", priority="high")
    except Exception:
        pass


def _account_label(user: dict) -> str:
    return str(user.get("email") or user.get("employee_id") or user.get("name") or user["user_id"])


def _require_own_change_allowed(request: Request) -> dict:
    """Two-step sign-in is personal: support access may not change it."""
    from core.session_lock import support_access
    session = getattr(request.state, "auth_session", None) or {}
    if support_access(session):
        raise HTTPException(status_code=403, detail="End support access first, then change two-step sign-in.")
    return session


async def _require_identity_proof(user: dict, request: Request, session: dict,
                                  password: Optional[str]) -> None:
    """Changing two-step sign-in needs more than an open session: the
    password, or for Google-only accounts a sign-in within the last 10 minutes."""
    import asyncio
    from routes.auth import (_check_lockout, _register_failed_attempt, _request_ip_hash,
                             verify_password)
    full = await db.users.find_one({"user_id": user["user_id"]}, {"_id": 0, "password_hash": 1})
    stored = (full or {}).get("password_hash")
    ip_hash = _request_ip_hash(request)
    ident = f"2fa:{user['user_id']}"
    if stored:
        await _check_lockout(ident, ip_hash)
        if not password or not await asyncio.to_thread(verify_password, password, stored):
            await _register_failed_attempt(ident, ip_hash)
            raise HTTPException(status_code=400, detail="Your password is not right.")
        return
    from core.session_lock import session_is_recent
    if not session_is_recent(session, tf.SETUP_SECONDS):
        raise HTTPException(
            status_code=400,
            detail="For your safety, sign out, sign in again with Google, and do this within 10 minutes.")


async def _require_current_code(user: dict, request: Request, code: str) -> str:
    from routes.auth import _check_lockout, _register_failed_attempt, _request_ip_hash
    ip_hash = _request_ip_hash(request)
    ident = f"2fa:{user['user_id']}"
    await _check_lockout(ident, ip_hash)
    try:
        used = await _accept_code(user["user_id"], code)
    except tf.TwoFactorUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    if not used:
        await _register_failed_attempt(ident, ip_hash)
        raise HTTPException(status_code=400, detail="That code is not right. Type the newest code from your app.")
    return used


def _require_available() -> None:
    if not tf.available():
        raise HTTPException(status_code=503,
                            detail="Two-step sign-in is not available on this server yet. Ask your administrator.")


# ------------------------------------------------------------------ sign-in
@router.post("/auth/two-factor/verify")
async def verify_two_factor(payload: TwoFactorVerifyIn, response: Response, request: Request):
    """Second step of sign-in. Public by design: the caller proves itself with
    the challenge (given only after the password or Google was right) plus a
    code from the person's authenticator app or a one-time recovery code."""
    from routes.auth import (_check_lockout, _clear_attempts, _register_failed_attempt,
                             _request_ip_hash, complete_login)
    ip_hash = _request_ip_hash(request)
    digest = tf.challenge_hash(payload.challenge)
    challenge = await db.two_factor_challenges.find_one({"challenge_hash": digest}, {"_id": 0})
    expires = _as_utc((challenge or {}).get("expires_at"))
    if not challenge or not expires or expires <= now_utc():
        raise HTTPException(status_code=410, detail="This sign-in timed out. Enter your password again.")
    user_id = challenge["user_id"]
    ident = f"2fa:{user_id}"
    await _check_lockout(ident, ip_hash)
    user = await db.users.find_one({"user_id": user_id}, {"_id": 0})
    if not user:
        await db.two_factor_challenges.delete_one({"challenge_hash": digest})
        raise HTTPException(status_code=410, detail="This sign-in timed out. Enter your password again.")
    await ensure_user_access(user)

    try:
        used = await _accept_code(user_id, payload.code)
    except tf.TwoFactorUnavailable as exc:
        raise HTTPException(status_code=503, detail=f"{exc} You can sign in with a recovery code.") from exc

    if not used:
        await _register_failed_attempt(ident, ip_hash)
        after = await db.two_factor_challenges.find_one_and_update(
            {"challenge_hash": digest}, {"$inc": {"attempts": 1}},
            return_document=ReturnDocument.AFTER)
        attempts = int((after or {}).get("attempts") or tf.CHALLENGE_MAX_ATTEMPTS)
        await audit(user, "auth.two_factor_failed", target=user_id, target_type="user",
                    meta={"src": ip_hash[:12], "attempt": attempts}, org_id=user.get("org_id"))
        if attempts >= tf.CHALLENGE_MAX_ATTEMPTS:
            await db.two_factor_challenges.delete_one({"challenge_hash": digest})
            await _notify(user_id, "Wrong sign-in codes for your account",
                          "Someone entered your password correctly but then typed wrong two-step codes. "
                          "If this was not you, change your password now.")
            raise HTTPException(status_code=410,
                                detail="Too many wrong codes. Enter your password again.")
        left = tf.CHALLENGE_MAX_ATTEMPTS - attempts
        raise HTTPException(status_code=400,
                            detail=f"That code is not right. {left} {'try' if left == 1 else 'tries'} left.")

    # One challenge, one session: whoever deletes it first signs in.
    gone = await db.two_factor_challenges.delete_one({"challenge_hash": digest})
    if not getattr(gone, "deleted_count", 0):
        raise HTTPException(status_code=410, detail="This sign-in timed out. Enter your password again.")
    await _clear_attempts(ident)
    out = await complete_login(user, response, method=challenge.get("method") or "password",
                               ip_hash=ip_hash, extra_meta={"two_factor": used})
    if used == "recovery_code":
        left = await db.user_two_factor.find_one({"user_id": user_id}, {"_id": 0, "recovery_hashes": 1})
        remaining = len((left or {}).get("recovery_hashes") or [])
        out["recovery_codes_left"] = remaining
        await _notify(user_id, "A recovery code was used to sign in",
                      f"{remaining} recovery code{'s' if remaining != 1 else ''} left. "
                      "If you lost your phone, set up two-step sign-in again from Security.")
    return out


# ------------------------------------------------------------------ own settings
@router.get("/auth/two-factor")
async def two_factor_status(request: Request,
                            session_token: Optional[str] = Cookie(default=None),
                            authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    doc = await db.user_two_factor.find_one({"user_id": user["user_id"]}, {"_id": 0}) or {}
    full = await db.users.find_one({"user_id": user["user_id"]}, {"_id": 0, "password_hash": 1}) or {}
    pending_until = _as_utc(doc.get("pending_expires_at"))
    admins_must = await admins_must_use_two_step(user.get("org_id"))
    is_admin = has_permission(user, "*.*")
    return {
        "available": tf.available(),
        "enabled": bool(doc.get("enabled")),
        "is_admin": is_admin,
        "admins_must_use": admins_must,
        "required_for_you": bool(admins_must and is_admin and not doc.get("enabled")),
        "enabled_at": doc.get("enabled_at"),
        "last_used_at": doc.get("last_used_at"),
        "recovery_codes_left": len(doc.get("recovery_hashes") or []) if doc.get("enabled") else 0,
        "setup_pending": bool(doc.get("pending_secret_enc") and pending_until and pending_until > now_utc()),
        "needs_password": bool(full.get("password_hash")),
    }


@router.post("/auth/two-factor/setup")
async def two_factor_setup(payload: TwoFactorSetupIn, request: Request,
                           session_token: Optional[str] = Cookie(default=None),
                           authorization: Optional[str] = Header(default=None)):
    """Make a new authenticator key. It only takes effect once a code from the
    app is confirmed (enable), within 10 minutes."""
    user = await require_user(request, session_token, authorization)
    session = _require_own_change_allowed(request)
    _require_available()
    if await two_factor_enabled(user["user_id"]):
        raise HTTPException(status_code=409, detail="Two-step sign-in is already on.")
    await _require_identity_proof(user, request, session, payload.password)
    secret = tf.new_secret()
    await db.user_two_factor.update_one(
        {"user_id": user["user_id"]},
        {"$set": {"pending_secret_enc": tf.seal(secret),
                  "pending_expires_at": now_utc() + timedelta(seconds=tf.SETUP_SECONDS),
                  "updated_at": iso_now()},
         "$setOnInsert": {"user_id": user["user_id"], "enabled": False, "created_at": iso_now()}},
        upsert=True)
    account = _account_label(user)
    return {
        "key": tf.grouped(secret),
        "uri": tf.otpauth_uri(secret, account),
        "account": account,
        "issuer": tf.ISSUER,
        "expires_in": tf.SETUP_SECONDS,
    }


@router.post("/auth/two-factor/enable")
async def two_factor_enable(payload: TwoFactorCodeIn, request: Request,
                            session_token: Optional[str] = Cookie(default=None),
                            authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    _require_own_change_allowed(request)
    _require_available()
    doc = await db.user_two_factor.find_one({"user_id": user["user_id"]}, {"_id": 0}) or {}
    if doc.get("enabled"):
        raise HTTPException(status_code=409, detail="Two-step sign-in is already on.")
    pending = doc.get("pending_secret_enc")
    pending_until = _as_utc(doc.get("pending_expires_at"))
    if not pending or not pending_until or pending_until <= now_utc():
        raise HTTPException(status_code=410, detail="Setup timed out. Start again to get a new key.")
    try:
        secret = tf.unseal(pending)
    except tf.TwoFactorUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    step = tf.matching_step(secret, payload.code)
    if step is None:
        raise HTTPException(
            status_code=400,
            detail="That code is not right. Type the newest code, and check your phone sets its time automatically.")
    codes = tf.new_recovery_codes()
    res = await db.user_two_factor.update_one(
        {"user_id": user["user_id"], "enabled": {"$ne": True}, "pending_secret_enc": pending},
        {"$set": {"enabled": True, "secret_enc": pending, "last_step": step,
                  "recovery_hashes": [tf.recovery_hash(c) for c in codes],
                  "enabled_at": iso_now(), "updated_at": iso_now()},
         "$unset": {"pending_secret_enc": "", "pending_expires_at": ""}})
    if not getattr(res, "modified_count", 0):
        raise HTTPException(status_code=409, detail="Setup changed in another window. Start again.")
    await audit(user, "auth.two_factor_enabled", target=user["user_id"], target_type="user",
                org_id=user.get("org_id"))
    await _notify(user["user_id"], "Two-step sign-in is on",
                  "From now on, signing in asks for a code from your authenticator app. "
                  "Keep your recovery codes somewhere safe.")
    return {"enabled": True, "recovery_codes": codes}


@router.post("/auth/two-factor/disable")
async def two_factor_disable(payload: TwoFactorCodeIn, request: Request,
                             session_token: Optional[str] = Cookie(default=None),
                             authorization: Optional[str] = Header(default=None)):
    user = await require_user(request, session_token, authorization)
    session = _require_own_change_allowed(request)
    if not await two_factor_enabled(user["user_id"]):
        raise HTTPException(status_code=409, detail="Two-step sign-in is already off.")
    await _require_identity_proof(user, request, session, payload.password)
    used = await _require_current_code(user, request, payload.code)
    await db.user_two_factor.delete_one({"user_id": user["user_id"]})
    await db.two_factor_challenges.delete_many({"user_id": user["user_id"]})
    await audit(user, "auth.two_factor_disabled", target=user["user_id"], target_type="user",
                meta={"proof": used}, org_id=user.get("org_id"))
    await _notify(user["user_id"], "Two-step sign-in was turned off",
                  "Signing in now needs only your password. If you did not do this, "
                  "change your password and turn two-step sign-in on again.")
    return {"enabled": False}


@router.post("/auth/two-factor/recovery-codes")
async def two_factor_new_recovery_codes(payload: TwoFactorCodeIn, request: Request,
                                        session_token: Optional[str] = Cookie(default=None),
                                        authorization: Optional[str] = Header(default=None)):
    """Replace all recovery codes (the old ones stop working)."""
    user = await require_user(request, session_token, authorization)
    _require_own_change_allowed(request)
    if not await two_factor_enabled(user["user_id"]):
        raise HTTPException(status_code=409, detail="Turn on two-step sign-in first.")
    await _require_current_code(user, request, payload.code)
    codes = tf.new_recovery_codes()
    await db.user_two_factor.update_one(
        {"user_id": user["user_id"], "enabled": True},
        {"$set": {"recovery_hashes": [tf.recovery_hash(c) for c in codes], "updated_at": iso_now()}})
    await audit(user, "auth.two_factor_recovery_codes", target=user["user_id"], target_type="user",
                org_id=user.get("org_id"))
    return {"recovery_codes": codes}


# ------------------------------------------------------------------ admin
@router.put("/auth/two-factor/policy")
async def set_two_factor_policy(payload: TwoFactorPolicyIn, request: Request,
                                session_token: Optional[str] = Cookie(default=None),
                                authorization: Optional[str] = Header(default=None)):
    """Ask every admin of the studio to use two-step sign-in. Admins without it
    see a reminder on every page until they set it up; nobody is locked out.
    Turning it on needs two-step on the account of the admin doing it."""
    admin = await require_user(request, session_token, authorization)
    if not has_permission(admin, "*.*"):
        raise HTTPException(status_code=403, detail="Admin only")
    _require_own_change_allowed(request)
    org_id = admin.get("org_id")
    if not org_id:
        raise HTTPException(status_code=400, detail="This setting belongs to a studio account.")
    if payload.admins_must_use and not await two_factor_enabled(admin["user_id"]):
        raise HTTPException(status_code=409,
                            detail="Turn on two-step sign-in for your own account first, from Security.")
    before = await admins_must_use_two_step(org_id)
    await db.organizations.update_one(
        {"org_id": org_id},
        {"$set": {"security_policy.admins_must_use_two_step": payload.admins_must_use,
                  "security_policy.updated_at": iso_now(),
                  "security_policy.updated_by": admin["user_id"]}})
    if before != payload.admins_must_use:
        await audit(admin, "org.two_factor_policy", target=org_id, target_type="organization",
                    meta={"admins_must_use": payload.admins_must_use}, org_id=org_id)
        if payload.admins_must_use:
            try:
                from core.notifications import emit_admins
                await emit_admins("info", "Admins now need two-step sign-in",
                                  f"{admin.get('name') or 'An admin'} asked every admin to turn it on. "
                                  "Open Security (the shield next to your name) to set it up.",
                                  link="/dashboard?security=1", priority="high", org_id=org_id)
            except Exception:
                pass
    return {"admins_must_use": payload.admins_must_use}


@router.post("/rbac/users/{user_id}/two-factor/reset")
async def admin_reset_two_factor(user_id: str, request: Request,
                                 session_token: Optional[str] = Cookie(default=None),
                                 authorization: Optional[str] = Header(default=None)):
    """For someone who lost their phone and their recovery codes. Signs them
    out everywhere; they sign in with their password and can set it up again."""
    from routes.auth import _clear_lockout_for_user, _ensure_target_in_actor_tenant
    admin = await require_user(request, session_token, authorization)
    if not has_permission(admin, "*.*"):
        raise HTTPException(status_code=403, detail="Admin only")
    target = await db.users.find_one({"user_id": user_id}, {"_id": 0})
    if not target:
        raise HTTPException(status_code=404, detail="User not found")
    _ensure_target_in_actor_tenant(admin, target)
    if target["user_id"] == admin["user_id"]:
        raise HTTPException(status_code=400,
                            detail="Turn your own two-step sign-in off from Security, with a code from your app.")
    removed = await db.user_two_factor.delete_one({"user_id": user_id})
    if not getattr(removed, "deleted_count", 0):
        raise HTTPException(status_code=409, detail="Two-step sign-in is not on for this person.")
    await db.two_factor_challenges.delete_many({"user_id": user_id})
    await db.user_sessions.delete_many({"user_id": user_id})
    await _clear_lockout_for_user(target)
    await audit(admin, "user.two_factor_reset", target=user_id, target_type="user",
                meta={"sessions_revoked": True}, org_id=target.get("org_id"))
    await _notify(user_id, "Your two-step sign-in was reset",
                  f"{admin.get('name') or 'An admin'} reset it. Sign in with your password, "
                  "then set it up again from Security.")
    return {"ok": True, "reset": True}
