"""Project phase templates (PRJ-01): planning maths, summary, access gates and stage gates."""
import asyncio
from datetime import date

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

import routes.phases as phases


def test_templates_cover_one_hundred_percent_of_fee():
    for key, tpl in phases.PHASE_TEMPLATES.items():
        assert sum(fee for _, fee, *_ in tpl["phases"]) == 100, key


def test_phase_dates_are_sequential_without_gaps_or_overlap():
    docs = phases.build_phase_docs("turnkey", "p1", date(2026, 4, 1))
    assert docs[0]["planned_start"] == "2026-04-01"
    for prev, nxt in zip(docs, docs[1:]):
        assert date.fromisoformat(nxt["planned_start"]) == date.fromisoformat(prev["planned_end"]).__add__(
            __import__("datetime").timedelta(days=1))
    assert all(d["status"] == "not_started" and d["deliverables"] for d in docs)
    assert len({d["id"] for d in docs}) == len(docs)


def test_fee_milestones_sum_exactly_to_the_fee():
    pct = [fee for _, fee, *_ in phases.PHASE_TEMPLATES["consultancy"]["phases"]]
    amounts = phases.fee_milestone_amounts(123456.79, pct)
    assert round(sum(amounts), 2) == 123456.79
    assert all(a > 0 for a in amounts)


def test_summary_reports_progress_current_and_overdue_phases():
    docs = [
        {"name": "A", "status": "done", "planned_end": "2026-01-01", "deliverables": [{"done": True}]},
        {"name": "B", "status": "in_progress", "planned_end": "2000-01-01", "deliverables": [{"done": False}]},
        {"name": "C", "status": "not_started", "planned_end": "2999-01-01", "deliverables": []},
    ]
    s = phases.phase_summary(docs)
    assert s["progress_pct"] == 33 and s["current_phase"] == "B"
    assert s["overdue_phases"] == ["B"]
    assert (s["deliverables_done"], s["deliverables_total"]) == (1, 2)


def test_inputs_are_validated():
    with pytest.raises(ValidationError):
        phases.ApplyTemplateIn(template="unknown")
    with pytest.raises(ValidationError):
        phases.ApplyTemplateIn(template="consultancy", start_date="31/10/2026")
    with pytest.raises(ValidationError):
        phases.PhaseUpdateIn(status="archived")


def _deny(*_args, **_kwargs):
    raise HTTPException(status_code=404, detail="Project not found")


@pytest.mark.parametrize("call", [
    lambda: phases.list_project_phases("p_other", request=None),
    lambda: phases.apply_template("p_other", phases.ApplyTemplateIn(template="consultancy"), request=None),
    lambda: phases.update_phase("p_other", "ph_1", phases.PhaseUpdateIn(status="done"), request=None),
    lambda: phases.delete_phase("p_other", "ph_1", request=None),
])
def test_every_route_resolves_the_project_through_visibility_first(monkeypatch, call):
    async def fake_user(*_a, **_k):
        return {"user_id": "u1", "org_id": "org_a", "role": "Employee"}

    async def deny(*_a, **_k):
        _deny()

    class Exploding:
        def __getattr__(self, _name):
            raise AssertionError("phase data must not be read before the project check")

    monkeypatch.setattr(phases, "require_user", fake_user)
    monkeypatch.setattr(phases, "get_visible_project", deny)
    monkeypatch.setattr(phases, "sdb", Exploding())
    with pytest.raises(HTTPException) as exc:
        asyncio.run(call())
    assert exc.value.status_code == 404


def test_write_routes_require_projects_update(monkeypatch):
    seen = []

    async def fake_user(*_a, **_k):
        return {"user_id": "u1", "org_id": "org_a"}

    async def visible(_user, _pid, permission="projects.read", projection=None):
        seen.append(permission)
        raise HTTPException(status_code=403, detail="Missing permission")

    monkeypatch.setattr(phases, "require_user", fake_user)
    monkeypatch.setattr(phases, "get_visible_project", visible)
    for call in (
        phases.apply_template("p1", phases.ApplyTemplateIn(template="turnkey"), request=None),
        phases.update_phase("p1", "ph", phases.PhaseUpdateIn(status="done"), request=None),
        phases.delete_phase("p1", "ph", request=None),
    ):
        with pytest.raises(HTTPException):
            asyncio.run(call)
    assert seen == ["projects.update"] * 3


# --- RIBA stages and stage gates -------------------------------------------------

def test_every_template_phase_has_a_riba_stage():
    for key, tpl in phases.PHASE_TEMPLATES.items():
        for name, _fee, _weeks, _deliverables, stage in tpl["phases"]:
            assert stage in phases.RIBA_STAGES, (key, name)
    payload = phases._template_payload("consultancy")["phases"]
    assert [p["riba_stage"] for p in payload] == [1, 2, 2, 3, 3, 4, 5, 6]
    assert payload[1]["riba_label"] == "Concept Design"


def test_riba_stage_list_is_the_2020_plan_of_work():
    rows = phases.riba_stage_payload()
    assert [r["stage"] for r in rows] == list(range(8))
    assert rows[0]["label"] == "Strategic Definition" and rows[7]["label"] == "Use"
    assert all(r["gate"] for r in rows)


def test_new_phases_start_with_the_standard_unticked_gate_for_their_stage():
    docs = phases.build_phase_docs("consultancy", "p1", date(2026, 4, 1))
    first = docs[0]
    assert first["riba_stage"] == 1
    assert [g["label"] for g in first["gate_checklist"]] == phases.RIBA_STAGES[1]["gate"]
    assert not any(g["done"] for d in docs for g in d["gate_checklist"])
    ids = [g["id"] for d in docs for g in d["gate_checklist"]]
    assert len(ids) == len(set(ids))


def test_unmet_gate_labels_lists_only_unticked_items():
    assert phases.unmet_gate_labels([{"label": "A", "done": True}, {"label": "B", "done": False}]) == ["B"]
    assert phases.unmet_gate_labels([]) == []
    assert phases.unmet_gate_labels(None) == []


def test_summary_reports_the_current_stage_and_its_open_gate_items():
    docs = [
        {"name": "A", "status": "done", "riba_stage": 1, "deliverables": [],
         "gate_checklist": [{"label": "x", "done": True}]},
        {"name": "B", "status": "in_progress", "riba_stage": 2, "deliverables": [],
         "gate_checklist": [{"label": "y", "done": True}, {"label": "z", "done": False}]},
    ]
    s = phases.phase_summary(docs)
    assert s["current_riba_stage"] == 2 and s["open_gate_items"] == 1


def test_stage_and_gate_inputs_are_validated():
    with pytest.raises(ValidationError):
        phases.PhaseUpdateIn(riba_stage=8)
    with pytest.raises(ValidationError):
        phases.PhaseUpdateIn(riba_stage=-1)
    with pytest.raises(ValidationError):
        phases.PhaseUpdateIn(gate_checklist=[{"label": "   "}])
    with pytest.raises(ValidationError):
        phases.PhaseUpdateIn(gate_checklist=[{"label": f"item {i}"} for i in range(21)])
    assert phases.PhaseUpdateIn(riba_stage=None).model_dump(exclude_unset=True) == {"riba_stage": None}
    assert phases.PhaseUpdateIn(gate_checklist=[{"label": "  Signed off "}]).gate_checklist[0].label == "Signed off"


class _Cursor:
    def __init__(self, rows):
        self._rows = rows

    def sort(self, *_args, **_kwargs):
        return self

    async def to_list(self, _limit):
        return list(self._rows)


class _FakePhases:
    def __init__(self, phase):
        self.phase = phase
        self.updates = []

    async def find_one(self, query, _projection=None):
        return dict(self.phase) if self.phase and query.get("id") == self.phase["id"] else None

    async def update_one(self, _query, update):
        self.updates.append(update["$set"])

    def find(self, _query, _projection=None):
        return _Cursor([self.phase] if self.phase else [])


class _FakeDB:
    def __init__(self, phase):
        self.project_phases = _FakePhases(phase)


def _phase(**overrides):
    phase = {
        "id": "ph_1", "project_id": "p1", "order": 1, "name": "Concept design", "status": "in_progress",
        "riba_stage": 2, "deliverables": [], "planned_start": "2026-04-01", "planned_end": "2026-04-30",
        "gate_checklist": [
            {"id": "g1", "label": "Concept approved by the client in writing", "done": False},
            {"id": "g2", "label": "Client feedback recorded and acted on", "done": True},
        ],
    }
    phase.update(overrides)
    return phase


def _update(monkeypatch, phase, body):
    """Run update_phase against an in-memory phase; returns the fake collection that took the write."""
    async def fake_user(*_a, **_k):
        return {"user_id": "u1", "org_id": "org_a", "role": "Admin"}

    async def visible(*_a, **_k):
        return {"id": "p1", "org_id": "org_a"}

    async def quiet_audit(*_a, **_k):
        return None

    db = _FakeDB(phase)
    monkeypatch.setattr(phases, "require_user", fake_user)
    monkeypatch.setattr(phases, "get_visible_project", visible)
    monkeypatch.setattr(phases, "audit", quiet_audit)
    monkeypatch.setattr(phases, "sdb", db)
    asyncio.run(phases.update_phase("p1", "ph_1", phases.PhaseUpdateIn(**body), request=None))
    return db.project_phases


def test_a_phase_cannot_be_marked_done_while_its_gate_is_open(monkeypatch):
    with pytest.raises(HTTPException) as exc:
        _update(monkeypatch, _phase(), {"status": "done"})
    assert exc.value.status_code == 409
    assert "Concept approved by the client in writing" in exc.value.detail


def test_a_phase_is_marked_done_once_every_gate_item_is_ticked(monkeypatch):
    gate = [{"id": "g1", "label": "A", "done": True}, {"id": "g2", "label": "B", "done": True}]
    saved = _update(monkeypatch, _phase(gate_checklist=gate), {"status": "done"})
    assert saved.updates[0]["status"] == "done"
    assert saved.updates[0]["actual_end"]


def test_gate_items_can_be_ticked_and_added_while_the_phase_is_open(monkeypatch):
    saved = _update(monkeypatch, _phase(), {"gate_checklist": [
        {"id": "g1", "label": "Concept approved by the client in writing", "done": True},
        {"label": "Client sign-off on scope", "done": False},
    ]})
    items = saved.updates[0]["gate_checklist"]
    assert [g["done"] for g in items] == [True, False]
    assert items[1]["id"]


def test_a_done_phase_cannot_gain_an_unticked_gate_item(monkeypatch):
    done = _phase(status="done", gate_checklist=[{"id": "g1", "label": "A", "done": True}])
    with pytest.raises(HTTPException) as exc:
        _update(monkeypatch, done, {"gate_checklist": [
            {"id": "g1", "label": "A", "done": True},
            {"label": "New check", "done": False},
        ]})
    assert exc.value.status_code == 409


def test_plans_saved_before_stage_gates_read_with_no_stage_and_no_gate(monkeypatch):
    legacy = {"id": "ph_old", "project_id": "p1", "name": "Old", "status": "done", "deliverables": []}
    monkeypatch.setattr(phases, "sdb", _FakeDB(legacy))
    rows = asyncio.run(phases._phases("p1"))
    assert rows[0]["riba_stage"] is None
    assert rows[0]["gate_checklist"] == []
