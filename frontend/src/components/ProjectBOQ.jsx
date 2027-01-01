import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Plus, FileXls, CheckCircle, Trash, PencilSimple, Copy, X } from "@phosphor-icons/react";
import api from "../lib/api";
import { confirmAction } from "../lib/confirm";
import { downloadFile } from "../lib/download";
import { formatINR } from "../lib/format";
import RowActions from "./RowActions";

const inr = (n) => formatINR(n, { decimals: 2 });

const EMPTY_ITEM = {
  room: "Living Room", category: "Carpentry", item_code: "", description: "", specification: "",
  unit: "sqft", quantity: "1", material_rate: "0", labour_rate: "0", wastage_pct: "0",
  transport: "0", installation: "0", markup_pct: "0", client_rate_override: "", discount_pct: "0", tax_rate: "18",
};

export default function ProjectBOQ({ projectId, projectName }) {
  const [data, setData] = useState(null);
  const [selectedId, setSelectedId] = useState("");
  const [variance, setVariance] = useState(null);
  const [showItemForm, setShowItemForm] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY_ITEM);
  const [busy, setBusy] = useState(false);
  const [groupView, setGroupView] = useState("items");
  const [itemSearch, setItemSearch] = useState("");
  const [roomFilter, setRoomFilter] = useState("");
  const [catFilter, setCatFilter] = useState("");

  const load = async (boqId = selectedId) => {
    try {
      const { data: d } = await api.get(`/projects/${projectId}/boq`, { params: boqId ? { boq_id: boqId } : {} });
      setData(d);
      if (d?.active?.id) setSelectedId(d.active.id);
      if (d?.can_see_costing) {
        api.get(`/projects/${projectId}/boq/variance`).then(({ data: v }) => setVariance(v)).catch(() => setVariance(null));
      }
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not load BOQ");
      setData({ versions: [], active: null, items: [], summary: {}, by_category: [], by_room: [], categories: [] });
    }
  };

  useEffect(() => { load(""); }, [projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const createVersion = async (cloneFrom = null) => {
    setBusy(true);
    try {
      const { data: v } = await api.post(`/projects/${projectId}/boq`, {
        label: cloneFrom ? `Revision from v${data?.active?.version || 1}` : "Initial BOQ",
        clone_from_id: cloneFrom || undefined,
      });
      toast.success(`BOQ v${v.version} created`);
      setSelectedId(v.id);
      await load(v.id);
    } catch (e) { toast.error(e?.response?.data?.detail || "Could not create BOQ revision"); }
    finally { setBusy(false); }
  };

  const approve = async () => {
    if (!data?.active) return;
    if (!await confirmAction(`Approve BOQ v${data.active.version}? It will lock permanently; future changes require a new revision.`)) return;
    setBusy(true);
    try {
      await api.post(`/boq/${data.active.id}/approve`);
      toast.success(`BOQ v${data.active.version} approved & locked`);
      await load(data.active.id);
    } catch (e) { toast.error(e?.response?.data?.detail || "Could not approve BOQ"); }
    finally { setBusy(false); }
  };

  const saveItem = async (e) => {
    e.preventDefault();
    if (!data?.active) return;
    setBusy(true);
    const payload = {
      room: form.room, category: form.category, item_code: form.item_code || null,
      description: form.description, specification: form.specification || null, unit: form.unit,
      quantity: Number(form.quantity),
      material_rate: Number(form.material_rate || 0),
      labour_rate: Number(form.labour_rate || 0),
      wastage_pct: Number(form.wastage_pct || 0),
      transport: Number(form.transport || 0),
      installation: Number(form.installation || 0),
      markup_pct: Number(form.markup_pct || 0),
      client_rate_override: form.client_rate_override === "" ? null : Number(form.client_rate_override),
      discount_pct: Number(form.discount_pct || 0),
      tax_rate: Number(form.tax_rate || 0),
    };
    try {
      if (editing) {
        await api.patch(`/boq/${data.active.id}/items/${editing.id}`, payload);
        toast.success("BOQ line updated");
      } else {
        await api.post(`/boq/${data.active.id}/items`, payload);
        toast.success("BOQ line added");
      }
      setShowItemForm(false);
      setEditing(null);
      setForm(EMPTY_ITEM);
      await load(data.active.id);
    } catch (err) { toast.error(err?.response?.data?.detail || "Could not save BOQ item"); }
    finally { setBusy(false); }
  };

  const startEdit = (item) => {
    setEditing(item);
    setForm({
      room: item.room || "General", category: item.category || "Other", item_code: item.item_code || "",
      description: item.description || "", specification: item.specification || "", unit: item.unit || "nos",
      quantity: String(item.quantity ?? 1),
      material_rate: String(item.material_rate ?? 0), labour_rate: String(item.labour_rate ?? 0),
      wastage_pct: String(item.wastage_pct ?? 0), transport: String(item.transport ?? 0),
      installation: String(item.installation ?? 0), markup_pct: String(item.markup_pct ?? 0),
      client_rate_override: item.client_rate_override != null ? String(item.client_rate_override) : "",
      discount_pct: String(item.discount_pct ?? 0), tax_rate: String(item.tax_rate ?? 18),
    });
    setShowItemForm(true);
  };

  const removeItem = async (item) => {
    if (!await confirmAction(`Delete "${item.description}" from this draft BOQ?`)) return;
    try {
      await api.delete(`/boq/${data.active.id}/items/${item.id}`);
      toast.success("Item removed");
      await load(data.active.id);
    } catch (e) { toast.error(e?.response?.data?.detail || "Could not remove item"); }
  };

  if (!data) return <div className="p-6 overline">LOADING BOQ…</div>;

  const active = data.active;
  const isDraft = active?.status === "draft";
  const showInternal = !!data.can_see_costing;
  const sum = data.summary || {};

  const allItems = data.items || [];
  const usedRooms = [...new Set(allItems.map((i) => i.room).filter(Boolean))].sort();
  const usedCats = [...new Set(allItems.map((i) => i.category).filter(Boolean))].sort();
  const qBoq = itemSearch.trim().toLowerCase();
  const visibleItems = allItems.filter((i) =>
    (!roomFilter || i.room === roomFilter)
    && (!catFilter || i.category === catFilter)
    && (!qBoq || `${i.item_code || ""} ${i.description || ""} ${i.specification || ""} ${i.room || ""} ${i.category || ""}`.toLowerCase().includes(qBoq))
  );

  return (
    <div className="space-y-4" data-testid="project-boq">
      <div className="flex flex-wrap items-center gap-2">
        <div className="text-sm text-[var(--ink-2)] mr-auto">
          {active ? (
            <span className="inline-flex items-center gap-2 flex-wrap">
              <select className="input-flat text-xs" aria-label="BOQ version" value={selectedId}
                onChange={(e) => { setSelectedId(e.target.value); load(e.target.value); }}>
                {data.versions.map((v) => (
                  <option key={v.id} value={v.id}>v{v.version} · {v.label} ({v.status})</option>
                ))}
              </select>
              <span className={`status-chip ${active.status === "approved" ? "chip-paid" : active.status === "superseded" ? "chip-cancelled" : "chip-draft"}`}>
                {active.status}
              </span>
            </span>
          ) : "No BOQ created yet."}
        </div>
        {active && (
          <>
            <button type="button" className="btn-ghost text-xs"
              onClick={() => downloadFile(`/boq/${active.id}/export.xlsx?audience=client`, `boq-${projectName || projectId}-v${active.version}-client.xlsx`).catch(() => toast.error("Export failed"))}>
              <FileXls size={14} /> Client Excel
            </button>
            {showInternal && (
              <button type="button" className="btn-ghost text-xs"
                onClick={() => downloadFile(`/boq/${active.id}/export.xlsx?audience=internal`, `boq-${projectName || projectId}-v${active.version}-internal.xlsx`).catch(() => toast.error("Export failed"))}>
                <FileXls size={14} /> Internal Excel
              </button>
            )}
          </>
        )}
        {data.can_edit && (
          <button type="button" className="btn-ghost text-xs" disabled={busy}
            onClick={() => createVersion(active?.id || null)} data-testid="boq-new-version">
            <Copy size={14} /> {active ? "New revision" : "Create BOQ v1"}
          </button>
        )}
        {data.can_approve && isDraft && (sum.item_count || 0) > 0 && (
          <button type="button" className="btn-primary text-xs" disabled={busy} onClick={approve} data-testid="boq-approve">
            <CheckCircle size={14} /> Approve &amp; lock
          </button>
        )}
        {data.can_edit && isDraft && (
          <button type="button" className="btn-primary text-xs" onClick={() => { setEditing(null); setForm(EMPTY_ITEM); setShowItemForm(true); }} data-testid="boq-add-item">
            <Plus size={14} /> Add item
          </button>
        )}
      </div>

      {active && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
          {showInternal && (
            <div className="border border-[var(--line)] rounded-lg p-3">
              <div className="overline">Internal cost</div>
              <div className="font-display font-bold text-lg tabular-nums">{inr(sum.internal_cost)}</div>
            </div>
          )}
          <div className="border border-[var(--line)] rounded-lg p-3">
            <div className="overline">Taxable value</div>
            <div className="font-display font-bold text-lg tabular-nums">{inr(sum.taxable_total)}</div>
          </div>
          <div className="border border-[var(--line)] rounded-lg p-3">
            <div className="overline">Client total (incl. tax)</div>
            <div className="font-display font-bold text-lg tabular-nums">{inr(sum.client_total)}</div>
          </div>
          {showInternal && (
            <div className="border border-[var(--line)] rounded-lg p-3">
              <div className="overline">Margin (pre-tax)</div>
              <div className={`font-display font-bold text-lg tabular-nums ${(sum.margin_amount || 0) < 0 ? "text-[var(--danger)]" : "text-[var(--success)]"}`}>
                {inr(sum.margin_amount)} ({sum.margin_pct || 0}%)
              </div>
            </div>
          )}
        </div>
      )}

      {showInternal && variance?.has_baseline && (
        <div className={`border rounded-lg p-3 text-xs flex flex-wrap gap-x-6 gap-y-1 ${variance.over_budget ? "border-[var(--danger)] bg-[var(--danger-soft)]" : "border-[var(--line)] bg-[var(--surface-2)]"}`}>
          <span className="font-semibold">Budget vs. Actual (v{variance.baseline_version} {variance.baseline_status}):</span>
          <span>Est. Cost: <strong className="font-mono">{inr(variance.estimated_cost)}</strong></span>
          {!variance.is_consultancy && <span>PO Committed: <strong className="font-mono">{inr(variance.po_committed)}</strong></span>}
          {!variance.is_consultancy && <span>Vendor Bills: <strong className="font-mono">{inr(variance.vendor_bills_actual)}</strong></span>}
          <span>Expenses: <strong className="font-mono">{inr(variance.expenses_actual)}</strong></span>
          <span>Variance: <strong className={`font-mono ${variance.variance < 0 ? "text-[var(--danger)]" : "text-[var(--success)]"}`}>{inr(variance.variance)}</strong></span>
        </div>
      )}

      {showItemForm && isDraft && (
        <form onSubmit={saveItem} className="card-flat space-y-3" data-testid="boq-item-form">
          <div className="flex items-center justify-between">
            <div className="overline">{editing ? "EDIT BOQ ITEM" : "NEW BOQ ITEM"}</div>
            <button type="button" className="btn-icon" onClick={() => { setShowItemForm(false); setEditing(null); }} aria-label="Close"><X size={14} /></button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
            <label className="text-[var(--ink-2)]">Room / Area<input required className="input-flat w-full mt-1" value={form.room} onChange={(e) => setForm({ ...form, room: e.target.value })} /></label>
            <label className="text-[var(--ink-2)]">Category
              <select className="input-flat w-full mt-1" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
                {(data.categories || []).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label className="text-[var(--ink-2)]">Item code<input className="input-flat w-full mt-1" placeholder="e.g. CAR-01" value={form.item_code} onChange={(e) => setForm({ ...form, item_code: e.target.value })} /></label>
            <label className="text-[var(--ink-2)]">Unit<input required className="input-flat w-full mt-1" placeholder="sqft / nos / rft" value={form.unit} onChange={(e) => setForm({ ...form, unit: e.target.value })} /></label>
            <label className="text-[var(--ink-2)] md:col-span-2">Description<input required className="input-flat w-full mt-1" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
            <label className="text-[var(--ink-2)] md:col-span-2">Specification<input className="input-flat w-full mt-1" value={form.specification} onChange={(e) => setForm({ ...form, specification: e.target.value })} /></label>
            <label className="text-[var(--ink-2)]">Quantity<input required type="number" step="any" min="0.001" className="input-flat w-full mt-1" value={form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value })} /></label>
            {showInternal && <>
              <label className="text-[var(--ink-2)]">Wastage %<input type="number" step="0.01" min="0" max="100" className="input-flat w-full mt-1" value={form.wastage_pct} onChange={(e) => setForm({ ...form, wastage_pct: e.target.value })} /></label>
              <label className="text-[var(--ink-2)]">Material rate (₹)<input type="number" step="0.01" min="0" className="input-flat w-full mt-1" value={form.material_rate} onChange={(e) => setForm({ ...form, material_rate: e.target.value })} /></label>
              <label className="text-[var(--ink-2)]">Labour rate (₹)<input type="number" step="0.01" min="0" className="input-flat w-full mt-1" value={form.labour_rate} onChange={(e) => setForm({ ...form, labour_rate: e.target.value })} /></label>
              <label className="text-[var(--ink-2)]">Transport (₹)<input type="number" step="0.01" min="0" className="input-flat w-full mt-1" value={form.transport} onChange={(e) => setForm({ ...form, transport: e.target.value })} /></label>
              <label className="text-[var(--ink-2)]">Installation (₹)<input type="number" step="0.01" min="0" className="input-flat w-full mt-1" value={form.installation} onChange={(e) => setForm({ ...form, installation: e.target.value })} /></label>
              <label className="text-[var(--ink-2)]">Markup %<input type="number" step="0.01" min="0" className="input-flat w-full mt-1" value={form.markup_pct} onChange={(e) => setForm({ ...form, markup_pct: e.target.value })} /></label>
            </>}
            <label className="text-[var(--ink-2)]">Client rate override (₹/unit)<input type="number" step="0.01" min="0" placeholder="Optional" className="input-flat w-full mt-1" value={form.client_rate_override} onChange={(e) => setForm({ ...form, client_rate_override: e.target.value })} /></label>
            <label className="text-[var(--ink-2)]">Discount %<input type="number" step="0.01" min="0" max="100" className="input-flat w-full mt-1" value={form.discount_pct} onChange={(e) => setForm({ ...form, discount_pct: e.target.value })} /></label>
            <label className="text-[var(--ink-2)]">GST %<input type="number" step="0.01" min="0" max="100" className="input-flat w-full mt-1" value={form.tax_rate} onChange={(e) => setForm({ ...form, tax_rate: e.target.value })} /></label>
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost text-xs" onClick={() => { setShowItemForm(false); setEditing(null); }}>Cancel</button>
            <button type="submit" disabled={busy} className="btn-primary text-xs">{busy ? "Saving…" : editing ? "Save changes" : "Add line"}</button>
          </div>
        </form>
      )}

      {active && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex border border-[var(--line)] p-0.5" role="tablist">
              {[["items", "Line items"], ["category", "By category"], ["room", "By room"]].map(([k, label]) => (
                <button key={k} type="button" role="tab" aria-selected={groupView === k} onClick={() => setGroupView(k)}
                  className={`px-3 py-1 text-xs font-semibold ${groupView === k ? "bg-[var(--ink)] text-white" : "text-[var(--ink-2)]"}`}>{label}</button>
              ))}
            </div>
            {groupView === "items" && allItems.length > 0 && (
              <>
                <input className="input-flat text-xs bg-white min-w-[180px]" placeholder="Search item, spec, code…" value={itemSearch} onChange={(e) => setItemSearch(e.target.value)} />
                <select aria-label="Filter BOQ by room" className="input-flat text-xs bg-white" value={roomFilter} onChange={(e) => setRoomFilter(e.target.value)}>
                  <option value="">All rooms</option>
                  {usedRooms.map((rm) => <option key={rm} value={rm}>{rm}</option>)}
                </select>
                <select aria-label="Filter BOQ by category" className="input-flat text-xs bg-white" value={catFilter} onChange={(e) => setCatFilter(e.target.value)}>
                  <option value="">All categories</option>
                  {usedCats.map((ct) => <option key={ct} value={ct}>{ct}</option>)}
                </select>
                {(itemSearch || roomFilter || catFilter) && (
                  <button type="button" className="btn-ghost text-xs" onClick={() => { setItemSearch(""); setRoomFilter(""); setCatFilter(""); }}><X size={12} /> Clear</button>
                )}
              </>
            )}
          </div>
          {groupView === "items" ? (
            <div className="border border-[var(--line)] overflow-x-auto">
              <table className="w-full text-sm min-w-[780px]">
                <thead className="bg-[var(--surface-2)] overline text-left">
                  <tr>
                    <th className="p-3">Room / Category</th><th className="p-3">Description</th>
                    <th className="p-3 text-right">Qty</th>
                    {showInternal && <th className="p-3 text-right">Internal cost</th>}
                    <th className="p-3 text-right">Client rate</th>
                    <th className="p-3 text-right">Total (incl. tax)</th>
                    {showInternal && <th className="p-3 text-right">Margin</th>}
                    <th className="p-3" />
                  </tr>
                </thead>
                <tbody>
                  {visibleItems.length === 0 && (
                    <tr><td colSpan={showInternal ? 8 : 6} className="p-8 text-center text-[var(--ink-3)]">{allItems.length === 0 ? "No line items in this BOQ yet." : "No BOQ items match these filters."}</td></tr>
                  )}
                  {visibleItems.map((item) => (
                    <tr key={item.id} className="border-t border-[var(--line-soft)]">
                      <td className="p-3"><div className="font-semibold text-xs">{item.room}</div><div className="text-[11px] text-[var(--ink-3)]">{item.category}</div></td>
                      <td className="p-3"><div className="font-semibold">{item.item_code ? `${item.item_code} · ` : ""}{item.description}</div>{item.specification && <div className="text-xs text-[var(--ink-3)]">{item.specification}</div>}</td>
                      <td className="p-3 text-right font-mono text-xs whitespace-nowrap">{item.quantity} {item.unit}</td>
                      {showInternal && <td className="p-3 text-right font-mono text-xs">{inr(item.internal_cost)}</td>}
                      <td className="p-3 text-right font-mono text-xs">{inr(item.client_rate)}</td>
                      <td className="p-3 text-right font-mono text-xs font-semibold">{inr(item.client_total)}</td>
                      {showInternal && <td className={`p-3 text-right font-mono text-xs ${(item.margin_amount || 0) < 0 ? "text-[var(--danger)]" : ""}`}>{inr(item.margin_amount)} ({item.margin_pct || 0}%)</td>}
                      <td className="p-3 text-right">
                        {data.can_edit && isDraft && (
                          <RowActions label={item.description} actions={[
                            { label: "Edit", icon: PencilSimple, onSelect: () => startEdit(item) },
                            { label: "Delete", icon: Trash, danger: true, divider: true, onSelect: () => removeItem(item) },
                          ]} />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="border border-[var(--line)] overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="bg-[var(--surface-2)] overline text-left">
                  <tr>
                    <th className="p-3">{groupView === "category" ? "Category" : "Room"}</th>
                    <th className="p-3 text-right">Items</th>
                    {showInternal && <th className="p-3 text-right">Internal cost</th>}
                    <th className="p-3 text-right">Taxable</th>
                    <th className="p-3 text-right">Client total</th>
                  </tr>
                </thead>
                <tbody>
                  {(groupView === "category" ? data.by_category : data.by_room).map((row) => (
                    <tr key={row.category || row.room} className="border-t border-[var(--line-soft)]">
                      <td className="p-3 font-semibold">{row.category || row.room}</td>
                      <td className="p-3 text-right font-mono text-xs">{row.items}</td>
                      {showInternal && <td className="p-3 text-right font-mono text-xs">{inr(row.internal_cost)}</td>}
                      <td className="p-3 text-right font-mono text-xs">{inr(row.taxable_amount)}</td>
                      <td className="p-3 text-right font-mono text-xs font-semibold">{inr(row.client_total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
