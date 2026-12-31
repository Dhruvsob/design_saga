"""FastAPI dependencies for authentication + permission checks."""
import logging
from typing import Optional
from datetime import datetime, timezone
from fastapi import HTTPException, Request, Cookie, Header

from .db import db
from .helpers import now_utc
from .rbac import (
    ROLE_PERMISSIONS_SCHEMA_VERSION, PROTECTED_ROLES, expand_permissions,
    has_permission, normalize_role, upgrade_legacy_permissions,
)
from .scoped_db import set_scope_from_user, clear_scope


async def resolve_permissions(role, org_id):
    """Effective permissions for a role in a tenant.

    Returns the tenant's saved override for the role if one exists, otherwise
    the static role default. Protected roles (SuperAdmin/Admin) and SuperAdmins
    with no tenant always get the static defaults (never editable)."""
    role = normalize_role(role)
    if role in PROTECTED_ROLES or not org_id:
        return expand_permissions(role)
    try:
        doc = await db.role_permissions.find_one(
            {"org_id": org_id, "role": role},
            {"_id": 0, "permissions": 1, "schema_version": 1},
        )
    except Exception:
        doc = None
    if doc and isinstance(doc.get("permissions"), list):
        permissions = upgrade_legacy_permissions(
            role, doc["permissions"], doc.get("schema_version"),
        )
        if doc.get("schema_version") != ROLE_PERMISSIONS_SCHEMA_VERSION:
            await db.role_permissions.update_one(
                {"org_id": org_id, "role": role},
                {"$set": {
                    "permissions": permissions,
                    "schema_version": ROLE_PERMISSIONS_SCHEMA_VERSION,
                }},
            )
        return permissions
    return expand_permissions(role)


def apply_session_context(user: Optional[dict], session: dict) -> Optional[dict]:
    """Apply Super Admin tenant impersonation to this session only."""
    if not user:
        return user
    from .tenancy import is_super_admin
    if not is_super_admin(user):
        return user
    contextual = dict(user)
    # Ignore legacy persisted impersonation, which leaked across every session.
    contextual.pop("org_id", None)
    contextual.pop("impersonating", None)
    from .session_lock import support_access
    grant = support_access(session)
    if grant:
        contextual["org_id"] = grant["org_id"]
        contextual["impersonating"] = True
        contextual["support_access"] = grant
    return contextual


_log = logging.getLogger("deps")


def _as_utc(value):
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value)
        except ValueError:
            return None
    if isinstance(value, datetime) and value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value if isinstance(value, datetime) else None


async def _note_session_use(session: dict, request: Request) -> None:
    """Note when, and in which browser, a session was last used, for the
    signed-in devices list. At most once every few minutes per session; a
    failed note never blocks the request."""
    from .devices import TOUCH_EVERY, clean_user_agent
    last = _as_utc(session.get("last_seen_at"))
    now = now_utc()
    agent = clean_user_agent(request.headers.get("user-agent"))
    # The browser is noted once; a client that sends none is not written on every request.
    new_agent = bool(agent) and not session.get("user_agent")
    if last and now - last < TOUCH_EVERY and not new_agent:
        return
    try:
        update = {"last_seen_at": now}
        if new_agent:
            update["user_agent"] = agent
        await db.user_sessions.update_one({"session_token": session["session_token"]}, {"$set": update})
        session.update(update)
    except Exception:
        _log.warning("could not note session use", exc_info=True)


async def get_current_user(
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    token = session_token
    if not token and authorization and authorization.startswith("Bearer "):
        token = authorization.split(" ", 1)[1]
    if not token:
        clear_scope()
        return None

    from .helpers import session_lookup_values
    session = await db.user_sessions.find_one(
        {"session_token": {"$in": session_lookup_values(token)}}, {"_id": 0})
    if not session:
        clear_scope()
        return None

    expires_at = session.get("expires_at")
    if isinstance(expires_at, str):
        expires_at = datetime.fromisoformat(expires_at)
    if expires_at and expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    if expires_at and expires_at < now_utc():
        clear_scope()
        return None

    from .session_lock import ensure_session_pin_policy
    session = await ensure_session_pin_policy(session, session["user_id"])
    request.state.auth_session = session
    await _note_session_use(session, request)

    user = await db.users.find_one({"user_id": session["user_id"]}, {"_id": 0})
    user = apply_session_context(user, session)
    if user:
        # Attach effective (override-aware) permissions so has_permission and
        # the frontend both honour any per-tenant role customisation.
        try:
            from .tenancy import user_org_id
            user["permissions"] = await resolve_permissions(user.get("role"), user_org_id(user))
        except Exception:
            pass
    set_scope_from_user(user)
    return user


async def ensure_user_access(user: dict) -> None:
    """Apply account and tenant lifecycle gates to an authenticated user."""
    status = user.get("approval_status")
    if status == "pending":
        raise HTTPException(status_code=403,
                            detail="Your account is awaiting Admin approval.")
    if status == "rejected" or user.get("is_active") is False:
        raise HTTPException(status_code=403,
                            detail="Your account has been deactivated. Contact an Admin.")

    from .tenancy import is_super_admin
    org_id = user.get("org_id")
    platform_admin = is_super_admin(user)
    if not org_id and not platform_admin:
        raise HTTPException(status_code=403,
                            detail="Your account is not linked to an organisation. Contact support.")
    if org_id and not platform_admin:
        org = await db.organizations.find_one(
            {"org_id": org_id},
            {"_id": 0, "is_suspended": 1, "is_active": 1})
        if not org:
            raise HTTPException(status_code=403,
                                detail="Your organisation is unavailable. Contact support.")
        if org.get("is_suspended") or org.get("is_active") is False:
            raise HTTPException(status_code=403,
                                detail="Your organisation is suspended. Contact support.")


_MODULE_PATH_MAP = [
    ("/api/accounts",          "accounting"),
    ("/api/journal-entries",   "accounting"),
    ("/api/accounting",        "accounting"),
    ("/api/period-close",      "accounting"),
    ("/api/bank-statement",    "accounting"),
    ("/api/invoices",          "invoices"),
    ("/api/expenses",          "expenses"),
    ("/api/loans",             "loans"),
    ("/api/employees",         "employees"),
    ("/api/attendance",        "attendance"),
    ("/api/payroll",           "payroll"),
    ("/api/clients",           "clients"),
    ("/api/leads",             "crm"),
    ("/api/vendors",           "vendors"),
    ("/api/quotations-adv",    "quotations"),
    ("/api/tasks",             "tasks"),
    ("/api/purchase-orders",   "purchase_orders"),
    ("/api/grns",              "purchase_orders"),
    ("/api/vendor-bills",      "vendor_billing"),
    ("/api/vendor-payments",   "vendor_billing"),
    ("/api/projects",          "projects"),
    ("/api/documents",         "documents"),
]


async def enforce_module_access(request: Request, user: dict) -> None:
    """Block access to API paths whose ERP module is disabled for this tenant."""
    from .tenancy import is_super_admin
    if is_super_admin(user):
        return
    org_id = user.get("org_id")
    if not org_id:
        return
    path = request.url.path
    module = None
    for prefix, mod in _MODULE_PATH_MAP:
        if path.startswith(prefix):
            module = mod
            break
    if not module:
        return
    from .entitlements import for_org_id
    ent = await for_org_id(org_id)
    if not ent:
        return
    if ent["modules"].get(module) is False:
        name = module.replace("_", " ")
        detail = (f"The {name} module is not included in your {ent['plan_name']} plan."
                  if module in ent["plan_excluded"]
                  else f"The {name} module is not enabled for your workspace.")
        raise HTTPException(status_code=403, detail=detail)


async def require_user(
    request: Request,
    session_token: Optional[str] = Cookie(default=None),
    authorization: Optional[str] = Header(default=None),
):
    user = await get_current_user(request, session_token, authorization)
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    await ensure_user_access(user)
    from .session_lock import enforce_session_pin, enforce_support_access
    await enforce_session_pin(request)
    enforce_support_access(request)
    # Expired subscription: viewing stays available, changes are refused.
    from .subscription import enforce_writable
    await enforce_writable(request, user)
    # Module-level gating: disabled modules return 403.
    await enforce_module_access(request, user)
    # Tenant scope re-affirmed (get_current_user already set it)
    set_scope_from_user(user)
    return user


def require_permission(perm: str):
    async def _dep(
        request: Request,
        session_token: Optional[str] = Cookie(default=None),
        authorization: Optional[str] = Header(default=None),
    ):
        user = await require_user(request, session_token, authorization)
        if not has_permission(user, perm):
            raise HTTPException(status_code=403, detail=f"Missing permission: {perm}")
        return user
    return _dep
