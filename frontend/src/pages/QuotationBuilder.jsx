import { useEffect, useMemo, useState, useCallback } from "react";
import { formatDate, formatINR } from "../lib/format";
import { errText } from "../lib/errors";
import { toast } from "sonner";
import { useParams, useNavigate, Link } from "react-router-dom";
import api, { API } from "../lib/api";
import { useAuth } from "../context/AuthContext";
import {
  ArrowLeft, FloppyDisk, FilePdf, Plus, Trash, ArrowRight,
  CheckCircle, Clock,
} from "@phosphor-icons/react";
import { ProposalDetails, ProposalFees } from "../components/ConsultancyProposal";
import { askForm, confirmAction } from "../lib/confirm";
import { amountOrZero, typedNumber } from "../lib/numbers";
import useUnsavedWarning from "../lib/useUnsavedWarning";
import { PdfFrame } from "../components/PdfPreview";
import ProductPicker from "../components/ProductPicker";

const TABS = ["Overview", "BOQ Builder", "Rooms", "Materials", "Costing", "Payment Plan", "Timeline", "Terms", "Versions", "Preview"];
const CONSULT_TABS = ["Overview", "Fee Schedule", "Costing", "Payment Plan", "Timeline", "Terms", "Versions", "Preview"];
// Consultancy proposals (letter-style, the firm's own format)
const PROPOSAL_TABS = ["Proposal", "Fees & schedule", "Terms", "Versions", "Preview"];
const TYPE_LABELS = { turnkey: "Turnkey", consultancy: "Consultancy", execution: "Execution Only", hybrid: "Hybrid" };
const SELECTABLE_TYPE_LABELS = { turnkey: TYPE_LABELS.turnkey, consultancy: TYPE_LABELS.consultancy };

// A new BOQ line's rate starts blank so its "0.00" hint shows; a blank box is saved as 0.
const numericBoq = (boq) => (boq || []).map((cat) => ({
  ...cat,
  items: (cat.items || []).map((it) => ({
    ...it, quantity: amountOrZero(it.quantity), rate: amountOrZero(it.rate), margin_pct: amountOrZero(it.margin_pct),
  })),
}));
const fmt = (n) => formatINR(n, { decimals: 0 });

export default function QuotationBuilder() {
  const { hasPerm } = useAuth();
  const { id } = useParams();
  const navigate = useNavigate();
  const [q, setQ] = useState(null);
  const [tpl, setTpl] = useState(null);
  const [tab, setTab] = useState("Overview");
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  useUnsavedWarning(dirty);

  const load = useCallback(async () => {
    const [qr, tr] = await Promise.all([
      api.get(`/quotations-adv/${id}`),
      api.get(`/quotations-adv/templates`),
    ]);
    setQ(qr.data);
    setTpl(tr.data);
    setDirty(false);
  }, [id]);

  useEffect(() => { load(); }, [load]);

  const canUpdate = hasPerm("quotations.update") && q?.status !== "converted";
  const canVersion = hasPerm("quotations.create") && q?.status !== "converted";
  const canConvert = hasPerm("quotations.update") && hasPerm("projects.create") && hasPerm("tasks.create") && q?.status !== "converted";

  const update = (patch) => {
    if (!canUpdate) return;
    setQ((prev) => ({ ...prev, ...patch }));
    setDirty(true);
  };

  const save = async () => {
    if (!q) return;
    setSaving(true);
    try {
      const payload = {
        type: q.type, project_title: q.project_title, client_id: q.client_id,
        client_name: q.client_name, project_location: q.project_location, area_sqft: Number(q.area_sqft || 0),
        client_requirement: q.client_requirement, design_intent: q.design_intent,
        highlights: q.highlights, design_scope: q.design_scope, execution_scope: q.execution_scope,
        exclusions: q.exclusions, deliverables: q.deliverables, boq: numericBoq(q.boq), materials: q.materials,
        cost: q.cost, payment_plan: q.payment_plan, timeline: q.timeline, terms: q.terms,
        ...(q.proposal ? { proposal: q.proposal } : {}),
      };
      const { data } = await api.put(`/quotations-adv/${id}`, payload);
      setQ(data);
      setDirty(false);
      toast.success("Quotation saved");
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not save the quotation. Try again.");
    } finally {
      setSaving(false);
    }
  };

  const setStatus = async (status) => {
    try {
      await api.post(`/quotations-adv/${id}/status`, { status });
      toast.success(`Quotation marked ${status}`);
      load();
    } catch (e) {
      toast.error(errText(e, "Could not update status"));
    }
  };

  // Puts this exact version in the project's client portal; the client accepts
  // or asks for changes with their personal link, and the decision names them.
  const sendForAcceptance = async () => {
    if (dirty) { toast.error("Save your changes first, so the client sees this version."); return; }
    const v = await askForm({
      title: "Send to the client for acceptance",
      body: "The client sees this version (PDF and total) in the project's portal and can accept it or ask for changes. If you edit the quotation afterwards, the request closes and you send the new version.",
      fields: [{ name: "note", label: "Message to the client (optional)", multiline: true, placeholder: "Revised after our site meeting" }],
      confirmLabel: "Send to client",
    });
    if (!v) return;
    try {
      await api.post(`/quotations-adv/${id}/send-for-acceptance`, { note: v.note || null });
      toast.success("Sent to the client portal");
      load();
    } catch (e) { toast.error(errText(e, "Could not send the quotation")); }
  };

  const newVersion = async () => {
    const v = await askForm({ title: "Create a new version", confirmLabel: "Create version", fields: [
      { name: "note", label: "What changed?", multiline: true, placeholder: "e.g. Revised fee after site visit" },
    ] });
    if (!v) return;
    try {
      await api.post(`/quotations-adv/${id}/version`, { note: v.note });
      toast.success("New version created");
      load();
    } catch (e) {
      toast.error(errText(e, "Could not create a new version"));
    }
  };

  const convert = async () => {
    // One project per job: if this client already has a project (e.g. from the
    // converted lead), offer to link the accepted quotation to it.
    let existing = [];
    if (q.client_id) {
      try {
        const { data } = await api.get("/projects");
        existing = (Array.isArray(data) ? data : data.items || []).filter((p) =>
          p.client_id === q.client_id && !p.from_quotation_id && !p.archived && p.status !== "archived");
      } catch { existing = []; }
    }
    let body;
    if (existing.length) {
      const v = await askForm({
        title: "Accepted quotation → project",
        body: `${q.client_name || "This client"} already has ${existing.length === 1 ? "a project" : `${existing.length} projects`}. Link the quotation to it so there is one project for this job, or start a new one. Tasks from the quotation's phases are added either way.`,
        fields: [{ name: "project_id", label: "Project", required: true, defaultValue: existing[0].id,
          options: [...existing.map((p) => ({ value: p.id, label: `Link to ${p.name}` })), { value: "__new__", label: "Create a new project" }] }],
        confirmLabel: "Continue",
      });
      if (!v) return;
      body = v.project_id === "__new__" ? undefined : { project_id: v.project_id };
    } else if (!await confirmAction("Convert this quotation into a project? Tasks will be auto-created.")) return;
    try {
      const { data } = await api.post(`/quotations-adv/${id}/convert-to-project`, body);
      toast.success(data.linked_existing ? "Quotation linked to the existing project" : "Project created from this quotation");
      navigate(`/projects/${data.project_id}`);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Failed to convert");
    }
  };

  if (!q || !tpl) return <div className="overline">LOADING…</div>;

  const isConsult = q.type === "consultancy";
  const isProposal = isConsult && !!q.proposal;
  const visibleTabs = isProposal ? PROPOSAL_TABS : isConsult ? CONSULT_TABS : TABS;
  // If the current tab was hidden by a type switch, snap back to the first tab
  const activeTab = visibleTabs.includes(tab) ? tab : visibleTabs[0];
  const allowedTypes = (tpl.allowed_types || Object.keys(SELECTABLE_TYPE_LABELS)).filter((t) => SELECTABLE_TYPE_LABELS[t]);
  const canSwitchType = canUpdate && (q.status || "draft") === "draft" && allowedTypes.length > 1;

  const swapType = async (newType) => {
    if (newType === q.type) return;
    if (!await confirmAction(`Switch this draft to a ${TYPE_LABELS[newType]} quotation? Type-specific sections will reset to their defaults.`)) return;
    const patch = { type: newType };
    if (newType === "consultancy") {
      patch.proposal = q.proposal || {
        ...JSON.parse(JSON.stringify(tpl.proposal_default || {})),
        greeting_name: q.client_name || "",
      };
      patch.cost = { ...(q.cost || {}), tax_pct: 0, discount_pct: 0, contingency_pct: 0 };
      if (!(q.design_scope || []).length) patch.design_scope = [...(tpl.proposal_scope || [])];
    } else {
      patch.payment_plan = tpl.payment_plans[newType].map((p) => ({ ...p }));
      patch.timeline = tpl.timelines[newType].map((p) => ({ ...p }));
      patch.deliverables = { ...tpl.deliverables[newType] };
      patch.terms = tpl.default_terms.map((t) => ({ ...t }));
      patch.cost = { ...(q.cost || {}), tax_pct: 18 };
    }
    update(patch);
    setTab(newType === "consultancy" ? "Proposal" : "Overview");
  };

  return (
    <div className="space-y-6 pb-32" data-testid="quotation-builder">
      <Link to="/quotations" className="inline-flex items-center gap-1 text-sm text-[var(--ink-2)] hover:text-[var(--ink)]">
        <ArrowLeft size={14} /> All quotations
      </Link>

      {/* Header */}
      <div className="border border-[var(--line)] p-6 rounded-xl flex flex-wrap gap-6 items-start justify-between bg-white">
        <div className="flex-1 min-w-[280px]">
          <div className="overline mb-2 flex items-center gap-3">
            {q.number} · {TYPE_LABELS[q.type]} · {q.version_label}
            <span className={`status-chip chip-${q.status === "approved" || q.status === "converted" ? "paid" : q.status === "rejected" ? "overdue" : q.status === "sent" || q.status === "under_review" ? "sent" : "draft"}`}>{q.status}</span>
          </div>
          <input placeholder="Quotation title"
            value={q.project_title || ""}
            onChange={(e) => update({ project_title: e.target.value })}
            aria-label="Quotation title"
            className="font-display font-bold tracking-tight text-2xl sm:text-3xl w-full bg-transparent outline-none border-b border-transparent focus:border-[var(--accent)]"
            data-testid="builder-title"
          />
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-[var(--ink-2)]">
            <div><span className="overline">CLIENT</span> <span className="ml-1 text-[var(--ink)]">{q.client_name || "—"}</span></div>
            <div><span className="overline">LOCATION</span> <span className="ml-1 text-[var(--ink)]">{q.project_location || "—"}</span></div>
            {Number(q.area_sqft) > 0 && <div><span className="overline">AREA</span> <span className="ml-1 text-[var(--ink)]">{q.area_sqft} sq.ft</span></div>}
          </div>
        </div>
        <div className="text-right">
          <div className="overline">{isProposal ? "DESIGN FEE" : "GRAND TOTAL"}</div>
          <div className="font-display font-bold text-4xl tracking-tight accent-blue" data-testid="builder-total">{fmt(q.cost?.grand_total)}</div>
          <div className="overline mt-1">
            {isProposal
              ? (Number(q.cost?.tax_pct) > 0 ? "incl GST" : "professional fee")
              : `incl GST · ${q.total_duration_weeks || 0} weeks`}
          </div>
        </div>
      </div>

      {/* Action bar */}
      <div className="flex flex-wrap items-center gap-2">
        {canUpdate && <button onClick={save} disabled={saving || !dirty} className="btn-primary relative" data-testid="save-quotation-btn">
          <FloppyDisk size={14} /> {saving ? "Saving…" : dirty ? "Save changes •" : "Saved"}
        </button>}
        <a href={`${API}/quotations-adv/${id}/pdf`} target="_blank" rel="noreferrer" className="btn-ghost" data-testid="pdf-btn">
          <FilePdf size={14} /> Download PDF
        </a>
        {canSwitchType && (
          <label className="flex items-center gap-2 text-sm">
            <span className="text-[var(--ink-2)]">Type</span>
            <select aria-label="Quotation type" className="input-flat !w-auto" value={q.type}
                    onChange={(e) => swapType(e.target.value)} data-testid="builder-type">
              {allowedTypes.map((t) => <option key={t} value={t}>{SELECTABLE_TYPE_LABELS[t]}</option>)}
            </select>
          </label>
        )}
        {canVersion && <button onClick={newVersion} className="btn-ghost">
          New version
        </button>}
        {canUpdate && ["draft", "rejected"].includes(q.status) && <button onClick={() => setStatus("sent")} className="btn-ghost">Mark sent</button>}
        {canUpdate && ["sent", "rejected"].includes(q.status) && <button onClick={() => setStatus("approved")} className="btn-ghost">Mark approved</button>}
        {canUpdate && q.status !== "converted" && <button onClick={sendForAcceptance} className="btn-ghost" data-testid="send-for-acceptance">
          <CheckCircle size={14} /> Send to client for acceptance
        </button>}
        {canConvert && ["approved", "sent", "under_review"].includes(q.status) && <button onClick={convert} className="btn-ghost">
          <ArrowRight size={14} /> Convert to project
        </button>}
      </div>
      <ClientAcceptance approval={q.approval} />

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 border-b border-[var(--line)]">
        {visibleTabs.map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={`px-4 py-2 text-sm font-semibold border-b-2 -mb-px transition ${
              activeTab === t ? "border-[var(--accent)] text-[var(--accent-strong)]" : "border-transparent text-[var(--ink-2)] hover:text-[var(--ink)]"
            }`}
            data-testid={`tab-${t.replace(/\s/g, "-")}`}
          >
            {t}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div>
        {activeTab === "Proposal" && <ProposalDetails q={q} update={update} tpl={tpl} readOnly={!canUpdate} />}
        {activeTab === "Fees & schedule" && <ProposalFees q={q} update={update} readOnly={!canUpdate} />}
        {activeTab === "Overview" && <Overview q={q} update={update} isConsult={isConsult} />}
        {(activeTab === "BOQ Builder" || activeTab === "Fee Schedule") && <BoqBuilder q={q} update={update} tpl={tpl} isConsult={isConsult} />}
        {activeTab === "Rooms" && !isConsult && <Rooms q={q} />}
        {activeTab === "Materials" && !isConsult && <Materials q={q} update={update} tpl={tpl} />}
        {activeTab === "Costing" && <Costing q={q} update={update} />}
        {activeTab === "Payment Plan" && <PaymentPlan q={q} update={update} tpl={tpl} />}
        {activeTab === "Timeline" && <Timeline q={q} update={update} tpl={tpl} />}
        {activeTab === "Terms" && <Terms q={q} update={update} tpl={tpl} />}
        {activeTab === "Versions" && <Versions q={q} />}
        {activeTab === "Preview" && <Preview qid={id} />}
      </div>
    </div>
  );
}

/* ========= Overview ========= */
function Overview({ q, update, isConsult }) {
  const setHL = (k, v) => update({ highlights: { ...(q.highlights || {}), [k]: v } });
  const setDel = (k, v) => update({ deliverables: { ...(q.deliverables || {}), [k]: Number(v) || 0 } });

  const editList = async (key) => {
    const current = (q[key] || []).join("\n");
    const v = await askForm({ title: "Edit list", body: "One item per line.", fields: [
      { name: "items", label: "Items", multiline: true, defaultValue: current },
    ] });
    if (!v) return;
    update({ [key]: v.items.split("\n").map((s) => s.trim()).filter(Boolean) });
  };

  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-6" data-testid="tab-overview">
      <div className="lg:col-span-2 space-y-6">
        <Card title="EXECUTIVE SUMMARY">
          <Field label="Client requirement">
            <textarea placeholder="Client requirement" rows={3} className="input-flat" value={q.client_requirement || ""} onChange={(e) => update({ client_requirement: e.target.value })} />
          </Field>
          <Field label="Design intent">
            <textarea placeholder="Design intent" rows={3} className="input-flat" value={q.design_intent || ""} onChange={(e) => update({ design_intent: e.target.value })} />
          </Field>
          <div className="grid grid-cols-3 gap-3">
            <Field label="Budget range">
              <input placeholder="Budget range" className="input-flat" value={q.highlights?.budget_range || ""} onChange={(e) => setHL("budget_range", e.target.value)} />
            </Field>
            <Field label="Timeline">
              <input placeholder="Timeline" className="input-flat" value={q.highlights?.timeline || ""} onChange={(e) => setHL("timeline", e.target.value)} />
            </Field>
            <Field label="Quality level">
              <select aria-label="Quality level" className="input-flat" value={q.highlights?.quality_level || "Premium"} onChange={(e) => setHL("quality_level", e.target.value)}>
                <option>Premium</option><option>Mid</option><option>Budget</option>
              </select>
            </Field>
          </div>
        </Card>

        <Card title="SCOPE OF WORK">
          {(isConsult
            ? [["design_scope", "Design scope"], ["exclusions", "Exclusions"]]
            : [["design_scope", "Design scope"], ["execution_scope", "Execution scope"], ["exclusions", "Exclusions"]]
          ).map(([k, l]) => (
            <div key={k} className="border-t border-[var(--line-soft)] pt-4">
              <div className="flex items-center justify-between mb-2">
                <div className="overline">{l}</div>
                <button onClick={() => editList(k)} className="text-xs underline">edit</button>
              </div>
              <ul className="text-sm list-disc ml-5 space-y-1 text-[var(--ink)]">
                {(q[k] || []).map((it, i) => <li key={i}>{it}</li>)}
                {(q[k] || []).length === 0 && <li className="list-none text-[var(--ink-2)]">—</li>}
              </ul>
            </div>
          ))}
        </Card>

        <Card title="DELIVERABLES">
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            {[
              ["type_2d", "2D drawings"],
              ["type_3d", "3D renders"],
              ["drawings", "Tech drawings"],
              ["site_visits", "Site visits"],
              ["revision_limit", "Revision limit"],
            ].map(([k, l]) => (
              <Field key={k} label={l}>
                <input type="number" min="0" className="input-flat" value={q.deliverables?.[k] || ""} placeholder="0" onChange={(e) => setDel(k, e.target.value)} />
              </Field>
            ))}
          </div>
        </Card>
      </div>

      <div className="space-y-6">
        <Card title="META">
          <Field label="Client name">
            <input placeholder="Client name" className="input-flat" value={q.client_name || ""} onChange={(e) => update({ client_name: e.target.value })} />
          </Field>
          <Field label="Location">
            <input placeholder="Project location" className="input-flat" value={q.project_location || ""} onChange={(e) => update({ project_location: e.target.value })} />
          </Field>
          <Field label="Area (sq.ft)">
            <input type="number" min="0" className="input-flat" placeholder="Enter area (sq ft)" value={q.area_sqft ?? ""} onChange={(e) => update({ area_sqft: e.target.value === "" ? "" : Number(e.target.value) })} />
          </Field>
        </Card>
      </div>
    </div>
  );
}

/* ========= BOQ Builder / Fee Schedule ========= */
function BoqBuilder({ q, update, tpl, isConsult }) {
  const [showCatForm, setShowCatForm] = useState(false);
  const [newCat, setNewCat] = useState("");
  const [pickFor, setPickFor] = useState(null);   // category index receiving a library product
  const lib = isConsult ? (tpl.consultancy_fee_templates || {}) : tpl.boq_templates;

  // A product from the studio library arrives as a ready BOQ line (snapshot, not a live link).
  const addFromLibrary = (line) => {
    const boq = JSON.parse(JSON.stringify(q.boq));
    boq[pickFor].items.push({ ...line, room: tpl.rooms.includes(line.room) ? line.room : tpl.rooms[0] });
    update({ boq });
    toast.success("Added from the library");
    setPickFor(null);
  };

  const addTemplateCat = (name) => {
    const items = (lib[name] || []).map((it) => ({
      code: `${name.slice(0, 3).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
      description: it.description, unit: it.unit, quantity: it.quantity,
      rate: it.rate, margin_pct: isConsult ? 0 : it.margin_pct, amount: 0,
      room: isConsult ? "Unassigned" : tpl.rooms[0], brand_tier: "Standard", vendor: "",
    }));
    update({ boq: [...(q.boq || []), { category: name, items, category_total: 0 }] });
  };

  const addEmptyCat = () => {
    if (!newCat.trim()) return;
    update({ boq: [...(q.boq || []), { category: newCat.trim(), items: [], category_total: 0 }] });
    setNewCat(""); setShowCatForm(false);
  };

  const updateItem = (ci, ii, key, val) => {
    const boq = JSON.parse(JSON.stringify(q.boq));
    boq[ci].items[ii] = { ...boq[ci].items[ii], [key]: val };
    update({ boq });
  };

  const addItem = (ci) => {
    const boq = JSON.parse(JSON.stringify(q.boq));
    boq[ci].items.push({
      code: `LIN-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
      description: "", unit: isConsult ? "lot" : "nos", quantity: 1, rate: "",
      margin_pct: isConsult ? 0 : 15,
      amount: 0, room: isConsult ? "Unassigned" : tpl.rooms[0], brand_tier: "Standard", vendor: "",
    });
    update({ boq });
  };

  const removeItem = (ci, ii) => {
    const boq = JSON.parse(JSON.stringify(q.boq));
    boq[ci].items.splice(ii, 1);
    update({ boq });
  };

  const removeCat = async (ci) => {
    if (!await confirmAction("Remove this category?")) return;
    const boq = JSON.parse(JSON.stringify(q.boq));
    boq.splice(ci, 1);
    update({ boq });
  };

  return (
    <div className="space-y-6" data-testid="tab-boq">
      <Card title={isConsult ? "ADD FEE BLOCKS" : "ADD FROM LIBRARY"}>
        <div className="flex flex-wrap gap-2">
          {Object.keys(lib).map((name) => (
            <button key={name} onClick={() => addTemplateCat(name)} className="btn-ghost text-xs" data-testid={`add-tpl-${name}`}>
              <Plus size={12} /> {name}
            </button>
          ))}
          <button onClick={() => setShowCatForm(!showCatForm)} className="btn-ghost text-xs">
            <Plus size={12} /> Custom category
          </button>
        </div>
        {showCatForm && (
          <div className="mt-3 flex gap-2">
            <input className="input-flat" placeholder="Category name" value={newCat} onChange={(e) => setNewCat(e.target.value)} />
            <button onClick={addEmptyCat} className="btn-primary">Add</button>
          </div>
        )}
      </Card>

      {(q.boq || []).map((cat, ci) => (
        <Card key={ci} title={cat.category} actions={
          <div className="flex items-center gap-2">
            <span className="font-mono text-sm font-semibold">{fmt(cat.category_total)}</span>
            <button onClick={() => removeCat(ci)} aria-label="Remove category" className="text-[var(--danger)]"><Trash size={14} /></button>
          </div>
        }>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left border-b border-[var(--line)]">
                  <th className="py-2 overline" style={{ minWidth: 70 }}>Code</th>
                  <th className="py-2 overline" style={{ minWidth: 220 }}>{isConsult ? "Professional service" : "Description"}</th>
                  <th className="py-2 overline">Unit</th>
                  <th className="py-2 overline text-right">Qty</th>
                  <th className="py-2 overline text-right">Rate</th>
                  {!isConsult && <th className="py-2 overline text-right">Mgn%</th>}
                  <th className="py-2 overline text-right">Amount</th>
                  {!isConsult && <th className="py-2 overline">Room</th>}
                  {!isConsult && <th className="py-2 overline">Brand</th>}
                  <th className="py-2"></th>
                </tr>
              </thead>
              <tbody>
                {cat.items.map((it, ii) => {
                  const amt = (Number(it.quantity) || 0) * (Number(it.rate) || 0) * (1 + (Number(it.margin_pct) || 0) / 100);
                  return (
                    <tr key={ii} className="border-b border-[var(--line-soft)]">
                      <td><input placeholder="Code" className="input-flat" style={{ padding: "6px 8px" }} value={it.code || ""} onChange={(e) => updateItem(ci, ii, "code", e.target.value)} /></td>
                      <td>
                        <input placeholder="Description" className="input-flat" style={{ padding: "6px 8px" }} value={it.description || ""} onChange={(e) => updateItem(ci, ii, "description", e.target.value)} />
                        {it.product_snapshot && (
                          <div className="text-[10px] text-[var(--ink-3)] mt-0.5" data-testid="boq-library-note">
                            From library{it.product_snapshot.price != null ? ` · price ${formatINR(it.product_snapshot.price)}` : ""}{it.product_snapshot.price_valid_from ? ` from ${it.product_snapshot.price_valid_from}` : ""}
                          </div>
                        )}
                      </td>
                      <td><input placeholder="Unit" className="input-flat" style={{ padding: "6px 8px", width: 70 }} value={it.unit || ""} onChange={(e) => updateItem(ci, ii, "unit", e.target.value)} /></td>
                      <td><input placeholder="0" type="number" min="0" className="input-flat text-right" style={{ padding: "6px 8px", width: 80 }} value={it.quantity} aria-label="Quantity" onChange={(e) => updateItem(ci, ii, "quantity", typedNumber(e.target.value))} /></td>
                      <td><input placeholder="0.00" type="number" min="0" className="input-flat text-right" style={{ padding: "6px 8px", width: 100 }} value={it.rate} aria-label="Rate" onChange={(e) => updateItem(ci, ii, "rate", typedNumber(e.target.value))} /></td>
                      {!isConsult && <td><input placeholder="0.00" type="number" min="0" className="input-flat text-right" style={{ padding: "6px 8px", width: 70 }} value={it.margin_pct} aria-label="Margin percent" onChange={(e) => updateItem(ci, ii, "margin_pct", typedNumber(e.target.value))} /></td>}
                      <td className="font-mono text-right">{fmt(amt)}</td>
                      {!isConsult && (
                      <td>
                        <select aria-label="Room" className="input-flat" style={{ padding: "6px 8px" }} value={it.room || ""} onChange={(e) => updateItem(ci, ii, "room", e.target.value)}>
                          {tpl.rooms.map((r) => <option key={r}>{r}</option>)}
                        </select>
                      </td>
                      )}
                      {!isConsult && (
                      <td>
                        <select aria-label="Brand tier" className="input-flat" style={{ padding: "6px 8px" }} value={it.brand_tier || "Standard"} onChange={(e) => updateItem(ci, ii, "brand_tier", e.target.value)}>
                          {tpl.brand_tiers.map((b) => <option key={b}>{b}</option>)}
                        </select>
                      </td>
                      )}
                      <td><button onClick={() => removeItem(ci, ii)} aria-label="Remove line item" className="text-[var(--danger)]"><Trash size={14} /></button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap gap-2 mt-3">
            <button onClick={() => addItem(ci)} className="btn-ghost text-xs">
              <Plus size={12} /> Add line item
            </button>
            {!isConsult && (
              <button type="button" onClick={() => setPickFor(ci)} className="btn-ghost text-xs" data-testid={`boq-from-library-${ci}`}>
                <Plus size={12} /> From product library
              </button>
            )}
          </div>
        </Card>
      ))}
      {pickFor !== null && <ProductPicker room={tpl.rooms[0]} onPick={addFromLibrary} onClose={() => setPickFor(null)} />}
      {(!q.boq || q.boq.length === 0) && (
        <Card title={isConsult ? "EMPTY FEE SCHEDULE" : "EMPTY BOQ"}>
          <p className="text-sm text-[var(--ink-2)]">
            {isConsult
              ? "Add a fee block from the library above — design fees, consultations, site services and more."
              : "Add a category from the library above to get started."}
          </p>
        </Card>
      )}
    </div>
  );
}

/* ========= Rooms ========= */
function Rooms({ q }) {
  const rooms = q.room_totals || [];
  const total = rooms.reduce((s, r) => s + (r.total || 0), 0);
  // build items per room
  const itemsByRoom = useMemo(() => {
    const m = {};
    (q.boq || []).forEach((cat) => {
      cat.items.forEach((it) => {
        const r = it.room || "Unassigned";
        if (!m[r]) m[r] = [];
        m[r].push({ ...it, category: cat.category });
      });
    });
    return m;
  }, [q.boq]);

  return (
    <div className="space-y-4" data-testid="tab-rooms">
      <Card title="ROOM-WISE COST MAPPING">
        {rooms.length === 0 ? <p className="text-sm text-[var(--ink-2)]">No items yet. Add BOQ lines first.</p> : (
          <div className="space-y-2">
            {rooms.map((r) => {
              const pct = total ? (r.total / total) * 100 : 0;
              return (
                <div key={r.room} className="border border-[var(--line)] rounded-lg p-4">
                  <div className="flex items-center justify-between mb-2">
                    <div className="font-display font-semibold">{r.room}</div>
                    <div className="font-mono font-semibold">{fmt(r.total)} <span className="text-xs text-[var(--ink-2)] ml-2">({pct.toFixed(0)}%)</span></div>
                  </div>
                  <div className="h-1 bg-[var(--line-soft)] mb-3">
                    <div className="h-1 bg-[var(--accent)]" style={{ width: `${pct}%` }} />
                  </div>
                  <div className="text-xs text-[var(--ink-2)] space-y-1">
                    {(itemsByRoom[r.room] || []).slice(0, 8).map((it, i) => (
                      <div key={i} className="flex justify-between">
                        <span>{it.category} · {it.description}</span>
                        <span className="font-mono">{fmt(it.amount)}</span>
                      </div>
                    ))}
                    {(itemsByRoom[r.room] || []).length > 8 && <div className="italic">+ {itemsByRoom[r.room].length - 8} more…</div>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}

/* ========= Materials ========= */
function Materials({ q, update, tpl }) {
  const setRow = (i, key, val) => {
    const ms = JSON.parse(JSON.stringify(q.materials || []));
    ms[i] = { ...ms[i], [key]: val };
    update({ materials: ms });
  };
  const addRow = () => {
    update({ materials: [...(q.materials || []), { category: "", brand_premium: "", brand_standard: "", brand_budget: "", selected_tier: "Standard", notes: "" }] });
  };
  const removeRow = (i) => {
    const ms = JSON.parse(JSON.stringify(q.materials || []));
    ms.splice(i, 1); update({ materials: ms });
  };

  return (
    <Card title="MATERIAL SPECIFICATION SYSTEM" actions={<button onClick={addRow} className="btn-ghost text-xs"><Plus size={12} /> Add row</button>} testid="tab-materials">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left border-b border-[var(--line)]">
              <th className="py-2 overline">Category</th>
              <th className="py-2 overline">Premium</th>
              <th className="py-2 overline">Standard</th>
              <th className="py-2 overline">Budget</th>
              <th className="py-2 overline">Selected</th>
              <th className="py-2 overline">Notes</th>
              <th className="py-2"></th>
            </tr>
          </thead>
          <tbody>
            {(q.materials || []).map((m, i) => (
              <tr key={i} className="border-b border-[var(--line-soft)]">
                <td><input placeholder="Category" className="input-flat" style={{ padding: "6px 8px" }} value={m.category || ""} onChange={(e) => setRow(i, "category", e.target.value)} /></td>
                <td><input placeholder="Brand premium" className="input-flat" style={{ padding: "6px 8px" }} value={m.brand_premium || ""} onChange={(e) => setRow(i, "brand_premium", e.target.value)} /></td>
                <td><input placeholder="Brand standard" className="input-flat" style={{ padding: "6px 8px" }} value={m.brand_standard || ""} onChange={(e) => setRow(i, "brand_standard", e.target.value)} /></td>
                <td><input placeholder="Brand budget" className="input-flat" style={{ padding: "6px 8px" }} value={m.brand_budget || ""} onChange={(e) => setRow(i, "brand_budget", e.target.value)} /></td>
                <td>
                  <select aria-label="Selected tier" className="input-flat" style={{ padding: "6px 8px" }} value={m.selected_tier || "Standard"} onChange={(e) => setRow(i, "selected_tier", e.target.value)}>
                    {tpl.brand_tiers.map((b) => <option key={b}>{b}</option>)}
                  </select>
                </td>
                <td><input placeholder="Notes" className="input-flat" style={{ padding: "6px 8px" }} value={m.notes || ""} onChange={(e) => setRow(i, "notes", e.target.value)} /></td>
                <td><button onClick={() => removeRow(i)} aria-label={`Remove row ${i + 1}`} className="text-[var(--danger)]"><Trash size={14} /></button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/* ========= Costing ========= */
function Costing({ q, update }) {
  const c = q.cost || {};
  const setC = (k, v) => update({ cost: { ...c, [k]: Number(v) || 0 } });

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6" data-testid="tab-costing">
      <Card title="ADJUST COMMERCIALS">
        <Field label="Discount %"><input type="number" min="0" className="input-flat" placeholder="Enter discount %" value={c.discount_pct ?? ""} onChange={(e) => setC("discount_pct", e.target.value)} /></Field>
        <Field label="Contingency %"><input type="number" min="0" className="input-flat" placeholder="Enter contingency %" value={c.contingency_pct ?? ""} onChange={(e) => setC("contingency_pct", e.target.value)} /></Field>
        <Field label="GST %"><input placeholder="0.00" type="number" min="0" className="input-flat" value={c.tax_pct || 18} onChange={(e) => setC("tax_pct", e.target.value)} /></Field>
        <p className="text-xs text-[var(--ink-2)] mt-2">Save to recompute totals on the server.</p>
      </Card>

      <Card title="SUMMARY">
        <Row label="Subtotal (BOQ)" val={c.subtotal} />
        <Row label={`Discount (${c.discount_pct || 0}%)`} val={-(c.discount_amt || 0)} />
        <Row label={`Contingency (${c.contingency_pct || 0}%)`} val={c.contingency_amt} />
        <Row label={`GST (${c.tax_pct || 18}%)`} val={c.tax_amt} />
        <div className="border-t border-[var(--ink)] mt-3 pt-3">
          <div className="flex items-center justify-between">
            <div className="font-display font-bold tracking-tight text-xl">GRAND TOTAL</div>
            <div className="font-display font-bold tracking-tight text-2xl accent-blue">{fmt(c.grand_total)}</div>
          </div>
        </div>

        <div className="mt-6 border-t border-[var(--line-soft)] pt-4">
          <div className="overline mb-2">CATEGORY BREAKDOWN</div>
          {(q.category_totals || []).map((c) => (
            <div key={c.category} className="flex justify-between text-sm py-1">
              <span>{c.category}</span><span className="font-mono">{fmt(c.total)}</span>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

/* ========= Payment Plan ========= */
function PaymentPlan({ q, update, tpl }) {
  const setRow = (i, key, val) => {
    const arr = JSON.parse(JSON.stringify(q.payment_plan || []));
    arr[i] = { ...arr[i], [key]: key === "label" || key === "type" || key === "notes" ? val : Number(val) || 0 };
    update({ payment_plan: arr });
  };
  const addRow = () => update({ payment_plan: [...(q.payment_plan || []), { label: "Milestone", type: "milestone", percentage: 10, due_after_days: 30, amount: 0, notes: "" }] });
  const removeRow = (i) => {
    const arr = JSON.parse(JSON.stringify(q.payment_plan || [])); arr.splice(i, 1); update({ payment_plan: arr });
  };
  const loadPreset = async () => {
    if (!await confirmAction("Load default plan for this type? Current plan will be replaced.")) return;
    update({ payment_plan: tpl.payment_plans[q.type].map((p) => ({ ...p })) });
  };

  const totalPct = (q.payment_plan || []).reduce((s, p) => s + (Number(p.percentage) || 0), 0);

  return (
    <Card title="PAYMENT STRUCTURE BUILDER" actions={
      <div className="flex items-center gap-2">
        <button onClick={loadPreset} className="btn-ghost text-xs">Load preset</button>
        <button onClick={addRow} className="btn-ghost text-xs"><Plus size={12} /> Add</button>
      </div>
    } testid="tab-payment">
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left border-b border-[var(--line)]">
              <th className="py-2 overline" style={{ minWidth: 200 }}>Milestone</th>
              <th className="py-2 overline">Type</th>
              <th className="py-2 overline text-right">%</th>
              <th className="py-2 overline text-right">Days</th>
              <th className="py-2 overline text-right">Amount</th>
              <th className="py-2 overline">Notes</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {(q.payment_plan || []).map((p, i) => (
              <tr key={i} className="border-b border-[var(--line-soft)]">
                <td><input placeholder="Label" className="input-flat" style={{ padding: "6px 8px" }} value={p.label || ""} onChange={(e) => setRow(i, "label", e.target.value)} /></td>
                <td>
                  <select aria-label="Milestone type" className="input-flat" style={{ padding: "6px 8px" }} value={p.type || "milestone"} onChange={(e) => setRow(i, "type", e.target.value)}>
                    <option value="milestone">milestone</option>
                    <option value="time">time</option>
                    <option value="custom">custom</option>
                  </select>
                </td>
                <td><input placeholder="0.00" type="number" min="0" className="input-flat text-right" style={{ padding: "6px 8px", width: 80 }} value={p.percentage} onChange={(e) => setRow(i, "percentage", e.target.value)} /></td>
                <td><input type="number" min="0" className="input-flat text-right" style={{ padding: "6px 8px", width: 80 }} placeholder="Days" value={p.due_after_days ?? ""} onChange={(e) => setRow(i, "due_after_days", e.target.value)} /></td>
                <td className="font-mono text-right">{fmt(p.amount)}</td>
                <td><input placeholder="Notes" className="input-flat" style={{ padding: "6px 8px" }} value={p.notes || ""} onChange={(e) => setRow(i, "notes", e.target.value)} /></td>
                <td><button onClick={() => removeRow(i)} aria-label={`Remove row ${i + 1}`} className="text-[var(--danger)]"><Trash size={14} /></button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className={`mt-4 text-sm font-mono ${Math.abs(totalPct - 100) < 0.5 ? "text-[var(--success)]" : "text-[var(--danger)]"}`}>
        Total: {totalPct}% {Math.abs(totalPct - 100) < 0.5 ? "✓" : "(should be 100%)"}
      </div>
    </Card>
  );
}

/* ========= Timeline ========= */
function Timeline({ q, update, tpl }) {
  const setRow = (i, key, val) => {
    const arr = JSON.parse(JSON.stringify(q.timeline || []));
    arr[i] = { ...arr[i], [key]: key === "phase" ? val : Number(val) || 0 };
    update({ timeline: arr });
  };
  const addRow = () => update({ timeline: [...(q.timeline || []), { phase: "Phase", duration_weeks: 2, start_offset_weeks: 0 }] });
  const removeRow = (i) => {
    const arr = JSON.parse(JSON.stringify(q.timeline || [])); arr.splice(i, 1); update({ timeline: arr });
  };
  const loadPreset = async () => {
    if (!await confirmAction("Load default timeline for this type?")) return;
    update({ timeline: tpl.timelines[q.type].map((p) => ({ ...p })) });
  };

  const total = (q.timeline || []).reduce((m, p) => Math.max(m, (p.start_offset_weeks || 0) + (p.duration_weeks || 0)), 0);

  return (
    <Card title="PROJECT TIMELINE" actions={
      <div className="flex items-center gap-2">
        <span className="overline">{total} WEEKS TOTAL</span>
        <button onClick={loadPreset} className="btn-ghost text-xs">Load preset</button>
        <button onClick={addRow} className="btn-ghost text-xs"><Plus size={12} /> Add</button>
      </div>
    } testid="tab-timeline">
      <div className="space-y-3">
        {(q.timeline || []).map((p, i) => (
          <div key={i} className="grid grid-cols-12 gap-3 items-center">
            <input className="input-flat col-span-5" value={p.phase || ""} onChange={(e) => setRow(i, "phase", e.target.value)} placeholder="Phase name" />
            <div className="col-span-2"><input type="number" min="0" className="input-flat" value={p.start_offset_weeks ?? ""} onChange={(e) => setRow(i, "start_offset_weeks", e.target.value)} placeholder="Start (wk)" /></div>
            <div className="col-span-2"><input type="number" min="0" className="input-flat" value={p.duration_weeks ?? ""} onChange={(e) => setRow(i, "duration_weeks", e.target.value)} placeholder="Duration" /></div>
            <div className="col-span-2 h-6 bg-[var(--line-soft)] relative">
              <div className="absolute top-0 h-6 bg-[var(--accent)]" style={{ left: `${(p.start_offset_weeks / Math.max(total, 1)) * 100}%`, width: `${(p.duration_weeks / Math.max(total, 1)) * 100}%` }} />
            </div>
            <button onClick={() => removeRow(i)} aria-label={`Remove row ${i + 1}`} className="text-[var(--danger)]"><Trash size={14} /></button>
          </div>
        ))}
      </div>
    </Card>
  );
}

/* ========= Terms ========= */
function Terms({ q, update, tpl }) {
  const setRow = (i, key, val) => {
    const arr = JSON.parse(JSON.stringify(q.terms || []));
    arr[i] = { ...arr[i], [key]: val };
    update({ terms: arr });
  };
  const addRow = () => update({ terms: [...(q.terms || []), { section: "New section", content: "" }] });
  const removeRow = (i) => {
    const arr = JSON.parse(JSON.stringify(q.terms || [])); arr.splice(i, 1); update({ terms: arr });
  };
  const loadPreset = async () => {
    if (!await confirmAction("Reset to default terms?")) return;
    const preset = q.type !== "consultancy" ? tpl.default_terms
      : q.proposal ? [{ section: "Validity", content: "This proposal is valid for 30 days from the date of issue." }]
        : tpl.consultancy_terms;
    update({ terms: preset.map((t) => ({ ...t })) });
  };

  return (
    <Card title="TERMS & CONDITIONS" actions={
      <div className="flex items-center gap-2">
        <button onClick={loadPreset} className="btn-ghost text-xs">Reset to default</button>
        <button onClick={addRow} className="btn-ghost text-xs"><Plus size={12} /> Add</button>
      </div>
    } testid="tab-terms">
      <div className="space-y-4">
        {(q.terms || []).map((t, i) => (
          <div key={i} className="border border-[var(--line)] rounded-lg p-4">
            <div className="flex items-center justify-between mb-2">
              <input placeholder="Section" className="font-display font-bold text-lg bg-transparent outline-none border-b border-transparent focus:border-[var(--accent)]" value={t.section || ""} onChange={(e) => setRow(i, "section", e.target.value)} />
              <button onClick={() => removeRow(i)} aria-label={`Remove row ${i + 1}`} className="text-[var(--danger)]"><Trash size={14} /></button>
            </div>
            <textarea placeholder="Content" rows={3} className="input-flat" value={t.content || ""} onChange={(e) => setRow(i, "content", e.target.value)} />
          </div>
        ))}
      </div>
    </Card>
  );
}

/* ========= Versions ========= */
function Versions({ q }) {
  return (
    <Card title="VERSION HISTORY" testid="tab-versions">
      <div className="overline mb-2">CURRENT</div>
      <div className="border border-[var(--ink)] rounded-lg p-4 mb-6">
        <div className="flex items-center justify-between">
          <div>
            <div className="font-display font-bold text-lg">{q.version_label}</div>
            <div className="text-xs text-[var(--ink-2)]">Live working version</div>
          </div>
          <div className="font-mono font-semibold">{fmt(q.cost?.grand_total)}</div>
        </div>
      </div>
      <div className="overline mb-2">PREVIOUS SNAPSHOTS</div>
      {(q.versions_log || []).length === 0 ? (
        <p className="text-sm text-[var(--ink-2)]">No prior versions yet. Use "New version" to snapshot the current quotation.</p>
      ) : (
        <div className="space-y-2">
          {[...(q.versions_log || [])].reverse().map((v, i) => {
            const diff = (q.cost?.grand_total || 0) - (v.grand_total || 0);
            return (
              <div key={i} className="border border-[var(--line)] rounded-lg p-4">
                <div className="flex items-center justify-between mb-1">
                  <div className="font-display font-bold">{v.version_label}</div>
                  <div className="font-mono">{fmt(v.grand_total)}</div>
                </div>
                <div className="text-xs text-[var(--ink-2)] flex items-center gap-2">
                  <Clock size={12} />
                  {(v.snapshot_at || "").slice(0, 16).replace("T", " ")} · by {v.by || "—"}
                </div>
                {v.note && <p className="text-sm mt-2">{v.note}</p>}
                <div className={`text-xs mt-1 font-mono ${diff > 0 ? "text-[var(--success)]" : diff < 0 ? "text-[var(--danger)]" : "text-[var(--ink-2)]"}`}>
                  Δ vs current: {diff >= 0 ? "+" : ""}{fmt(diff)}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

/* ========= Preview ========= */
function Preview({ qid }) {
  return (
    <div className="border border-[var(--line)] rounded-lg overflow-hidden" style={{ height: "85vh" }} data-testid="tab-preview">
      <PdfFrame path={`/quotations-adv/${qid}/pdf`} title="Quotation preview" />
    </div>
  );
}

/* ========= Reusable subcomponents ========= */
function Card({ title, children, actions, testid }) {
  return (
    <div className="card-flat" data-testid={testid}>
      <div className="flex items-center justify-between mb-4">
        <div className="overline">{title}</div>
        {actions}
      </div>
      <div className="space-y-3">{children}</div>
    </div>
  );
}

function Field({ label, children }) {
  return (
    <label className="block">
      <div className="overline mb-1">{label}</div>
      {children}
    </label>
  );
}

function Row({ label, val }) {
  return (
    <div className="flex items-center justify-between text-sm py-1">
      <span className="text-[var(--ink-2)]">{label}</span>
      <span className="font-mono">{fmt(val)}</span>
    </div>
  );
}

function ClientAcceptance({ approval }) {
  const a = approval || {};
  if (!a.client_status) return null;
  const by = a.client_by || "The client";
  const text = {
    pending: `Waiting for the client to accept in the portal (sent ${formatDate(a.client_requested_at)}).`,
    approved: `Accepted by ${by} on ${formatDate(a.client_at)}: version ${a.client_version || "-"}, ${formatINR(a.client_total || 0)}.`,
    changes_requested: `${by} asked for changes on ${formatDate(a.client_at)}${a.client_response ? `: "${a.client_response}"` : "."}`,
    superseded: "The quotation changed after it was sent, so the client's request closed. Send this version again when it is ready.",
    withdrawn: "The request to the client was withdrawn.",
  }[a.client_status];
  if (!text) return null;
  const tone = a.client_status === "approved" ? "border-[var(--success)] text-[var(--success)]"
    : a.client_status === "changes_requested" ? "border-[var(--danger)] text-[var(--danger)]"
      : "border-[var(--line-strong)] text-[var(--ink-2)]";
  return <p className={`border-l-4 pl-3 text-sm ${tone}`} role="status" data-testid="client-acceptance">{text}</p>;
}
