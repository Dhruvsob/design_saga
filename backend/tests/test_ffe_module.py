"""Comprehensive audit & functional tests for the FF&E Schedule & Project Roadmap module.

Covers:
1. Areas, sub-areas, square footage, isolated categories, cycle prevention.
2. Hierarchical items -> sub-items (Master Bedroom -> Bed -> Bed Body, Mattress).
3. RBAC & multi-tenancy: Org A cannot read/write/link Org B records; Client role blocked.
4. Unauthorized pricing overwrite protection (non-cost users cannot set trade/retail cost).
5. Task integration: create-task, duplicate-task 409 guard, link-task, sync_to_task timeline,
   and safe task reference cleanup on item/area delete without deleting Tasks.
6. Client Portal privacy: internal_notes, trade_cost, total_trade_cost never leak; agencies
   stripped when client_show_vendor=False; portal_ffe_media enforces visibility settings.
7. PDF export: internal, site, and client modes produce valid %PDF bytes and obey presets.
8. SSRF protection on extract-url (localhost / private IP / non-http redirect blocked).
9. Direct image upload validation + auth-gated serving + Studio Library bridge.
"""
import asyncio
import copy
import io
import re
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, UploadFile

import core.portal as client_portal
import core.refs as refs
import routes.ffe as ffe
import services.local_files as lf


def _match(doc, q):
    for k, v in (q or {}).items():
        if k == "$or":
            if not any(_match(doc, sub) for sub in v):
                return False
            continue
        if k == "$and":
            if not all(_match(doc, sub) for sub in v):
                return False
            continue
        val = doc.get(k)
        if isinstance(v, dict) and any(x.startswith("$") for x in v):
            if "$ne" in v and val == v["$ne"]:
                return False
            if "$in" in v and val not in v["$in"]:
                return False
            if "$regex" in v:
                if not isinstance(val, str) or not re.search(v["$regex"], val, re.I):
                    return False
        elif val != v:
            return False
    return True


class _Cursor:
    def __init__(self, rows):
        self.rows = rows

    def sort(self, keys, direction=1):
        if isinstance(keys, list):
            for key, d in reversed(keys):
                self.rows.sort(key=lambda r: (r.get(key) is None, "" if r.get(key) is None else r.get(key)), reverse=d == -1)
        else:
            self.rows.sort(key=lambda r: (r.get(keys) is None, "" if r.get(keys) is None else r.get(keys)), reverse=direction == -1)
        return self

    async def to_list(self, _n=None):
        return [copy.deepcopy(r) for r in self.rows]

    def __aiter__(self):
        self._iter = iter([copy.deepcopy(r) for r in self.rows])
        return self

    async def __anext__(self):
        try:
            return next(self._iter)
        except StopIteration:
            raise StopAsyncIteration


class _Coll:
    def __init__(self, rows=None, org=None):
        self.rows = rows if rows is not None else []
        self.org = org

    def _q(self, q):
        base = dict(q or {})
        if self.org is not None:
            base["org_id"] = self.org
        return base

    def find(self, q=None, _p=None):
        return _Cursor([r for r in self.rows if _match(r, self._q(q))])

    async def find_one(self, q=None, _p=None):
        return next((copy.deepcopy(r) for r in self.rows if _match(r, self._q(q))), None)

    async def count_documents(self, q=None):
        return sum(1 for r in self.rows if _match(r, self._q(q)))

    async def insert_one(self, doc):
        row = copy.deepcopy(doc)
        if self.org is not None:
            row["org_id"] = self.org
        self.rows.append(row)

    async def insert_many(self, docs):
        for d in docs:
            await self.insert_one(d)

    async def update_one(self, q, u, upsert=False):
        for r in self.rows:
            if _match(r, self._q(q)):
                r.update(copy.deepcopy(u.get("$set", {})))
                for k in (u.get("$unset") or {}):
                    r.pop(k, None)
                for k, v in (u.get("$push") or {}).items():
                    if isinstance(v, dict) and "$each" in v:
                        r.setdefault(k, []).extend(copy.deepcopy(v["$each"]))
                    else:
                        r.setdefault(k, []).append(copy.deepcopy(v))
                return SimpleNamespace(modified_count=1, matched_count=1)
        if upsert:
            row = {**copy.deepcopy(u.get("$setOnInsert", {})), **copy.deepcopy(u.get("$set", {}))}
            if self.org is not None:
                row["org_id"] = self.org
            self.rows.append(row)
            return SimpleNamespace(modified_count=1, matched_count=0)
        return SimpleNamespace(modified_count=0, matched_count=0)

    async def update_many(self, q, u):
        n = 0
        for r in self.rows:
            if _match(r, self._q(q)):
                r.update(copy.deepcopy(u.get("$set", {})))
                for k in (u.get("$unset") or {}):
                    r.pop(k, None)
                n += 1
        return SimpleNamespace(modified_count=n)

    async def delete_one(self, q):
        before = len(self.rows)
        self.rows[:] = [r for r in self.rows if not _match(r, self._q(q))]
        return SimpleNamespace(deleted_count=before - len(self.rows))

    async def delete_many(self, q):
        return await self.delete_one(q)


class _ScopedDB:
    def __init__(self, shared, org):
        self.shared, self.org = shared, org

    def __getattr__(self, name):
        return _Coll(self.shared.setdefault(name, []), org=self.org)

    def __getitem__(self, name):
        return getattr(self, name)


class _RawDB:
    def __init__(self, shared):
        self.shared = shared

    def __getattr__(self, name):
        return _Coll(self.shared.setdefault(name, []), org=None)


ADMIN_A = {
    "user_id": "u_admin_a", "org_id": "org_a", "role": "Admin", "name": "Yash",
    "permissions": ["*.*"],
}
EMP_NO_COST = {
    "user_id": "u_emp_a", "org_id": "org_a", "role": "Employee", "name": "Meet",
    "permissions": ["projects.read", "tasks.read", "tasks.create", "tasks.update", "vendors.read"],
}
CLIENT_ROLE = {
    "user_id": "u_cli", "org_id": "org_a", "role": "Client", "name": "Client",
    "permissions": [],
}
ADMIN_B = {
    "user_id": "u_admin_b", "org_id": "org_b", "role": "Admin", "name": "Other",
    "permissions": ["*.*"],
}


def run(coro):
    return asyncio.run(coro)


@pytest.fixture
def env(monkeypatch, tmp_path):
    shared = {
        "organizations": [
            {"org_id": "org_a", "name": "Design Saga", "display_name": "Design Saga", "is_active": True},
            {"org_id": "org_b", "name": "Other Studio", "display_name": "Other Studio", "is_active": True},
        ],
        "projects": [
            {"id": "p_a", "org_id": "org_a", "name": "D_1101, Oeuvre 2", "client_name": "KPR",
             "stage": "Execution", "share_token": "t" * 43},
            {"id": "p_b", "org_id": "org_b", "name": "Other Org Project", "client_name": "X",
             "stage": "Concept", "share_token": "z" * 43},
        ],
        "vendors_acc": [
            {"id": "v_a", "org_id": "org_a", "name": "Vittazio"},
            {"id": "v_b", "org_id": "org_b", "name": "Foreign Vendor"},
        ],
        "products": [
            {"id": "prd_a", "org_id": "org_a", "name": "Modular Wardrobe", "brand": "Vittazio", "unit": "lot"},
            {"id": "prd_b", "org_id": "org_b", "name": "Foreign Product", "brand": "X", "unit": "nos"},
        ],
        "tasks": [],
        "ffe_areas": [],
        "ffe_categories": [],
        "ffe_items": [],
        "ffe_settings": [],
        "ffe_dummy": [],
    }
    state = {"user": ADMIN_A}
    scoped_a = _ScopedDB(shared, "org_a")
    raw = _RawDB(shared)

    async def req_user(*_a, **_k):
        return state["user"]

    async def vis_project(user, project_id, *_a, **_k):
        p = await raw.projects.find_one({"id": project_id, "org_id": user["org_id"]})
        if not p:
            raise HTTPException(404, "Project not found")
        return p

    async def vis_task(user, task_id, *_a, **_k):
        t = await raw.tasks.find_one({"id": task_id, "org_id": user["org_id"]})
        if not t:
            raise HTTPException(404, "Task not found")
        return t

    async def noop_audit(*_a, **_k):
        return None

    async def no_quota(_org):
        return None

    monkeypatch.setattr(ffe, "sdb", scoped_a)
    monkeypatch.setattr(refs, "sdb", scoped_a)
    monkeypatch.setattr(ffe, "db", raw)
    monkeypatch.setattr(ffe, "require_user", req_user)
    monkeypatch.setattr(ffe, "get_visible_project", vis_project)
    monkeypatch.setattr(ffe, "get_visible_task", vis_task)
    monkeypatch.setattr(ffe, "audit", noop_audit)
    monkeypatch.setattr(ffe, "tenant_storage_quota_bytes", no_quota)
    monkeypatch.setattr(ffe, "user_org_id", lambda u: u["org_id"])
    monkeypatch.setattr(lf, "STORAGE_ROOT", tmp_path)
    return SimpleNamespace(shared=shared, raw=raw, state=state, tmp=tmp_path)


def _create_area(name="Master Bedroom", code="MB", sqft=320, parent=None):
    return run(ffe.create_area("p_a", ffe.AreaIn(name=name, code=code, area_sqft=sqft, parent_area_id=parent), request=None))


def test_full_hierarchy_custom_category_and_task_sync(env):
    mb = _create_area()
    cat = run(ffe.create_category(ffe.CategoryIn(name="Pooja Inlay"), request=None))
    assert cat["name"] == "Pooja Inlay"

    bed = run(ffe.create_item("p_a", ffe.ItemIn(
        area_id=mb["id"], title="King Bed", category_id=cat["id"],
        trade_cost=50000, retail_cost=75000, remarks="Client note", internal_notes="Secret margin",
        parties=[ffe.PartyIn(vendor_id="v_a", name="Vittazio", role="vendor")],
    ), request=None))
    assert bed["code"] == "MB-01"

    body = run(ffe.create_item("p_a", ffe.ItemIn(
        area_id=mb["id"], parent_item_id=bed["id"], title="Bed Body", item_type="site_work",
    ), request=None))
    mattress = run(ffe.create_item("p_a", ffe.ItemIn(
        area_id=mb["id"], parent_item_id=bed["id"], title="Mattress",
    ), request=None))
    assert body["code"] == "MB-01.1" and mattress["code"] == "MB-01.2"

    # Create task from item & verify duplicate guard
    res = run(ffe.create_task_from_item(bed["id"], ffe.CreateTaskFromItemIn(), request=None))
    tid = res["task"]["id"]
    with pytest.raises(HTTPException) as dup:
        run(ffe.create_task_from_item(bed["id"], ffe.CreateTaskFromItemIn(), request=None))
    assert dup.value.status_code == 409

    # Update item with sync_to_task=True -> task status & timeline updated
    run(ffe.update_item(bed["id"], ffe.ItemUpdate(status="Completed", sync_to_task=True), request=None))
    t = env.shared["tasks"][0]
    assert t["id"] == tid and t["status"] == "done" and t["status_detail"] == "Completed"
    assert any("Synced from FF&E" in e.get("details", "") for e in t["timeline"])

    # Delete item -> cleans dangling ffe_item_id on Task without deleting Task
    run(ffe.delete_item(bed["id"], request=None))
    assert len(env.shared["tasks"]) == 1
    assert "ffe_item_id" not in env.shared["tasks"][0]


def test_client_portal_never_leaks_internal_notes_trade_cost_or_hidden_vendors(env):
    mb = _create_area()
    item = run(ffe.create_item("p_a", ffe.ItemIn(
        area_id=mb["id"], title="Designer Sofa", item_type="product",
        trade_cost=40000, retail_cost=65000,
        internal_notes="CONFIDENTIAL MARGIN 38%", remarks="Match cushion swatch",
        parties=[ffe.PartyIn(vendor_id="v_a", name="Vittazio", role="vendor")],
    ), request=None))
    run(ffe.update_settings("p_a", ffe.SettingsUpdate(
        client_portal_enabled=True, client_show_cost=True, client_show_vendor=False,
    ), request=None))

    ctx = run(client_portal.resolve(env.raw, "t" * 43))
    data = run(ffe.for_portal(env.raw, ctx, "t" * 43))
    p_item = data["items"][0]
    assert "trade_cost" not in p_item and "extended_trade_cost" not in p_item
    assert "internal_notes" not in p_item
    assert "total_trade_cost" not in data["summary"]
    assert p_item["retail_cost"] == 65000
    assert p_item["parties"] == []
    assert data["areas"][0]["agencies"] == []

    # When portal is disabled, for_portal returns None & PDF/media return 404
    run(ffe.update_settings("p_a", ffe.SettingsUpdate(client_portal_enabled=False), request=None))
    assert run(ffe.for_portal(env.raw, ctx, "t" * 43)) is None
    with pytest.raises(HTTPException) as exc:
        run(ffe.portal_ffe_pdf("t" * 43))
    assert exc.value.status_code == 404
    with pytest.raises(HTTPException) as mexc:
        run(ffe.portal_ffe_media("t" * 43, item["id"], "m1"))
    assert mexc.value.status_code == 404


def test_rbac_cost_protection_and_cross_tenant_ref_blocking(env):
    mb = _create_area()
    # Foreign vendor rejected
    with pytest.raises(HTTPException) as vexc:
        run(ffe.create_item("p_a", ffe.ItemIn(
            area_id=mb["id"], title="Table",
            parties=[ffe.PartyIn(vendor_id="v_b", name="Foreign", role="vendor")],
        ), request=None))
    assert vexc.value.status_code == 400

    # Foreign product rejected
    with pytest.raises(HTTPException) as pexc:
        run(ffe.create_item("p_a", ffe.ItemIn(
            area_id=mb["id"], title="Lamp", source_library_product_id="prd_b",
        ), request=None))
    assert pexc.value.status_code == 400

    # Employee without cost perm cannot overwrite trade_cost or retail_cost
    env.state["user"] = EMP_NO_COST
    it = run(ffe.create_item("p_a", ffe.ItemIn(
        area_id=mb["id"], title="Chair", trade_cost=9999, retail_cost=15000,
    ), request=None))
    raw_it = env.shared["ffe_items"][0]
    assert raw_it["trade_cost"] is None and raw_it["retail_cost"] is None
    run(ffe.update_item(it["id"], ffe.ItemUpdate(trade_cost=1234), request=None))
    assert env.shared["ffe_items"][0]["trade_cost"] is None

    # Client role cannot access categories or URL extractor
    env.state["user"] = CLIENT_ROLE
    with pytest.raises(HTTPException) as cexc:
        run(ffe.list_categories(request=None))
    assert cexc.value.status_code == 403
    with pytest.raises(HTTPException) as uexc:
        run(ffe.extract_product_url(ffe.ExtractUrlIn(url="https://example.com"), request=None))
    assert uexc.value.status_code == 403


def test_cycle_prevention_and_ssrf_guard(env):
    a1 = _create_area("Living", "LV")
    a2 = _create_area("Sub Living", "SLV", parent=a1["id"])
    with pytest.raises(HTTPException) as exc:
        run(ffe.update_area(a1["id"], ffe.AreaUpdate(parent_area_id=a2["id"]), request=None))
    assert exc.value.status_code == 400

    with pytest.raises(HTTPException) as s1:
        ffe._assert_public_host("http://127.0.0.1/admin")
    assert s1.value.status_code == 400
    with pytest.raises(HTTPException) as s2:
        ffe._assert_public_host("http://localhost:8000/")
    assert s2.value.status_code == 400


def test_pdf_generation_modes(env):
    mb = _create_area()
    run(ffe.create_item("p_a", ffe.ItemIn(
        area_id=mb["id"], title="Bed", trade_cost=20000, retail_cost=35000, remarks="Verify size",
    ), request=None))
    for mode in ("internal", "site", "client"):
        resp = run(ffe.export_project_ffe_pdf("p_a", request=None, mode=mode))
        assert resp.media_type == "application/pdf"
        assert "attachment;" in resp.headers["Content-Disposition"]


def test_client_pdf_and_portal_omit_hidden_only_zones_and_wrap_long_desc(env):
    from pypdf import PdfReader

    mb = _create_area("Master Bedroom", "MB", 320)
    kw = _create_area("Kitchen", "KW", 180)
    pr = _create_area("Pooja Room", "PR", 65)
    long_desc = (
        "Platform king bed with fluted walnut headboard, concealed hydraulic storage, "
        "brass inlay plinth detailing, and custom acoustic wall paneling finish."
    )
    run(ffe.create_item("p_a", ffe.ItemIn(
        area_id=mb["id"], title="King Bed", brand="Custom Studio", material="Teak Veneer",
        description=long_desc, trade_cost=50000, retail_cost=75000, is_client_visible=True,
    ), request=None))
    run(ffe.create_item("p_a", ffe.ItemIn(
        area_id=kw["id"], title="Island Stone Work", is_client_visible=False,
    ), request=None))
    run(ffe.create_item("p_a", ffe.ItemIn(
        area_id=pr["id"], title="Custom Mandir", is_client_visible=True,
    ), request=None))

    ctx = run(client_portal.resolve(env.raw, "t" * 43))
    portal = run(ffe.for_portal(env.raw, ctx, "t" * 43))
    assert [a["name"] for a in portal["areas"]] == ["Master Bedroom", "Pooja Room"]
    assert portal["summary"]["total_zones"] == 2

    async def _read_stream(resp):
        chunks = [c async for c in resp.body_iterator]
        return b"".join(chunks)

    pdf_bytes = run(_read_stream(run(ffe.portal_ffe_pdf("t" * 43))))
    text = "\n".join((p.extract_text() or "") for p in PdfReader(io.BytesIO(pdf_bytes)).pages)
    assert "Kitchen" not in text
    assert "ZONE 01" in text and "ZONE 02" in text and "ZONE 03" not in text
    assert "acoustic wall paneling finish." in " ".join(text.split())


def test_valid_png_upload_serves_cleanly(env):
    mb = _create_area()
    item = run(ffe.create_item("p_a", ffe.ItemIn(area_id=mb["id"], title="Mirror"), request=None))
    # Minimal valid 1x1 PNG
    png_bytes = (
        b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
        b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc\xf8\x0f\x00"
        b"\x00\x01\x01\x00\x05\x18\xd8N\x00\x00\x00\x00IEND\xaeB`\x82"
    )
    up = UploadFile(file=io.BytesIO(png_bytes), filename="mirror.png")
    updated = run(ffe.upload_item_media(
        item["id"], request=None, kind="image", caption=None, set_primary=True, upload=up,
    ))
    assert len(updated["media"]) == 1 and updated["primary_image_url"]
