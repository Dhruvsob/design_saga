"""Shared same-tenant project and task visibility rules."""
from fastapi import HTTPException

from core.db import db
from core.rbac import has_any_permission, has_permission
from core.scoped_db import sdb
from core.tenancy import scoped_org_query


def require_permission(user: dict, permission: str) -> None:
    if not has_permission(user, permission):
        raise HTTPException(status_code=403, detail=f"Missing permission: {permission}")


async def user_identity_ids(user: dict) -> set[str]:
    ids = {user["user_id"]}
    terms = [{"user_id": user["user_id"]}]
    if user.get("email"):
        terms.append({"email": user["email"]})
    async for employee in sdb.employees.find({"$or": terms}, {"_id": 0, "id": 1}):
        if employee.get("id"):
            ids.add(employee["id"])
    return ids


async def unique_legacy_assignee_user_id(org_id: str, name: str | None) -> str | None:
    """Resolve a legacy name-only assignment only when it is unambiguous.

    Modern records use immutable user/employee IDs.  Older tasks sometimes
    contain only a display name; matching those with ``find_one`` can expose a
    task to the wrong employee when two active users share a name.
    """
    clean_name = (name or "").strip()
    if not clean_name:
        return None
    rows = await db.users.find(
        scoped_org_query(org_id, {
            "name": clean_name,
            "is_active": {"$ne": False},
            "approval_status": {"$nin": ["pending", "rejected"]},
        }),
        {"_id": 0, "user_id": 1},
    ).limit(2).to_list(2)
    if len(rows) != 1:
        return None
    return rows[0].get("user_id")


def _assignee_ref(value) -> str | None:
    """One stored assignee as an id. Older rows keep {id|employee_id|user_id} objects."""
    if isinstance(value, dict):
        value = value.get("id") or value.get("employee_id") or value.get("user_id")
    return value if isinstance(value, str) and value else None


async def task_assignee_user_ids(org_id: str, assignee_id=None, assignees=None,
                                 assignee_name: str | None = None) -> list[str]:
    """The user ids to notify for a task's assignees, inside one tenant.

    Tasks keep assignees as employee ids (the Tasks board), as user ids (tasks a
    person creates for themself, and system tasks) or, on old rows, only as a
    display name. An employee id resolves through the employee's linked user, or
    a user in the same tenant with the same email. Callers must have set the
    tenant scope (`sdb`).
    """
    candidate_ids = sorted({ref for ref in (_assignee_ref(a) for a in [assignee_id, *(assignees or [])])
                            if ref})
    uids: set[str] = set()
    if candidate_ids:
        async for u in db.users.find({"user_id": {"$in": candidate_ids}, "org_id": org_id},
                                     {"_id": 0, "user_id": 1}):
            uids.add(u["user_id"])
        async for e in sdb.employees.find({"id": {"$in": candidate_ids}},
                                          {"_id": 0, "user_id": 1, "email": 1}):
            if e.get("user_id"):
                uids.add(e["user_id"])
            elif e.get("email"):
                u = await db.users.find_one({"email": e["email"], "org_id": org_id},
                                            {"_id": 0, "user_id": 1})
                if u:
                    uids.add(u["user_id"])
    if not uids and assignee_name:
        legacy_uid = await unique_legacy_assignee_user_id(org_id, assignee_name)
        if legacy_uid:
            uids.add(legacy_uid)
    return sorted(uids)


def merge_query(base: dict | None, visibility: dict | None) -> dict:
    if not base:
        return visibility or {}
    if not visibility:
        return base
    return {"$and": [base, visibility]}


async def project_visibility_query(user: dict) -> dict:
    if (has_permission(user, "projects.delete")
            or has_permission(user, "finance.read")
            or has_permission(user, "invoices.read")):
        return {}
    ids = list(await user_identity_ids(user))
    return {"$or": [
        {"team_ids": {"$in": ids}},
        {"project_manager_id": {"$in": ids}},
        {"created_by": user["user_id"]},
    ]}


async def visible_project_ids(user: dict) -> list[str]:
    rows = await sdb.projects.find(
        await project_visibility_query(user), {"_id": 0, "id": 1}
    ).to_list(None)
    return [row["id"] for row in rows if row.get("id")]


async def get_visible_project(user: dict, project_id: str, permission: str = "projects.read",
                              projection: dict | None = None) -> dict:
    require_permission(user, permission)
    query = merge_query({"id": project_id}, await project_visibility_query(user))
    project = await sdb.projects.find_one(query, projection or {"_id": 0})
    if not project:
        raise HTTPException(status_code=404, detail="Project not found")
    return project


def can_view_all_purchase_orders(user: dict) -> bool:
    return has_any_permission(
        user,
        "*.*",
        "finance.read",
        "purchase_orders.create",
        "purchase_orders.update",
        "purchase_orders.approve",
    )


async def purchase_order_visibility_query(user: dict) -> dict:
    """Limit read-only procurement users to purchase orders for visible projects."""
    if can_view_all_purchase_orders(user):
        return {}
    return {"project_id": {"$in": await visible_project_ids(user)}}


async def visible_purchase_order_ids(user: dict) -> list[str] | None:
    if can_view_all_purchase_orders(user):
        return None
    rows = await sdb.purchase_orders.find(
        await purchase_order_visibility_query(user), {"_id": 0, "id": 1}
    ).to_list(None)
    return [row["id"] for row in rows if row.get("id")]


async def get_visible_purchase_order(user: dict, po_id: str,
                                     projection: dict | None = None) -> dict:
    require_permission(user, "purchase_orders.read")
    query = merge_query({"id": po_id}, await purchase_order_visibility_query(user))
    po = await sdb.purchase_orders.find_one(query, projection or {"_id": 0})
    if not po:
        raise HTTPException(status_code=404, detail="PO not found")
    return po


async def task_visibility_query(user: dict) -> dict:
    if has_permission(user, "tasks.delete"):
        return {}
    ids = list(await user_identity_ids(user))
    project_ids = await visible_project_ids(user)
    terms = [
        {"project_id": {"$in": project_ids}},
        {"assignee_id": {"$in": ids}},
        {"assignees": {"$in": ids}},
        {"created_by": user["user_id"]},
    ]
    legacy_uid = await unique_legacy_assignee_user_id(user.get("org_id"), user.get("name"))
    if legacy_uid == user.get("user_id"):
        terms.append({"assignee_name": user["name"]})
    return {"$or": terms}


async def personal_task_visibility_query(user: dict) -> dict:
    """Tasks suitable for a user's personal calendar, without role-wide access."""
    ids = list(await user_identity_ids(user))
    terms = [
        {"assignee_id": {"$in": ids}},
        {"assignees": {"$in": ids}},
        {"created_by": user["user_id"]},
    ]
    legacy_uid = await unique_legacy_assignee_user_id(user.get("org_id"), user.get("name"))
    if legacy_uid == user.get("user_id"):
        terms.append({"assignee_name": user["name"]})
    return {"$or": terms}


async def get_visible_task(user: dict, task_id: str, permission: str = "tasks.read",
                           projection: dict | None = None) -> dict:
    require_permission(user, permission)
    query = merge_query({"id": task_id}, await task_visibility_query(user))
    task = await sdb.tasks.find_one(query, projection or {"_id": 0})
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    return task
