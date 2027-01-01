import { useEffect, useState } from "react";
import { toast } from "sonner";
import { CheckCircle, FloppyDisk, Plus, Trash } from "@phosphor-icons/react";
import api from "../lib/api";
import { askForm, confirmAction } from "../lib/confirm";
import { formatDate } from "../lib/format";
import { safeFileUrl } from "../lib/url";

export default function ProjectHandover({ projectId }) {
  const [data, setData] = useState(null);
  const [pkg, setPkg] = useState(null);
  const [saving, setSaving] = useState(false);

  const load = async () => {
    try {
      const { data: d } = await api.get(`/projects/${projectId}/handover`);
      setData(d);
      setPkg(d.package);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not load handover details");
    }
  };

  useEffect(() => { load(); }, [projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    if (!pkg) return;
    setSaving(true);
    try {
      const { data: updated } = await api.put(`/projects/${projectId}/handover`, {
        final_inspection_date: pkg.final_inspection_date || null,
        completion_certificate_date: pkg.completion_certificate_date || null,
        dlp_months: Number(pkg.dlp_months ?? 12),
        as_built_notes: pkg.as_built_notes || null,
        client_feedback_rating: pkg.client_feedback_rating ? Number(pkg.client_feedback_rating) : null,
        client_feedback_notes: pkg.client_feedback_notes || null,
        checklist: pkg.checklist || [],
      });
      setPkg(updated);
      toast.success("Handover checklist saved");
    } catch (e) { toast.error(e?.response?.data?.detail || "Could not save handover"); }
    finally { setSaving(false); }
  };

  const complete = async () => {
    const open = data?.live?.unresolved_snags || 0;
    let payload = { override_open_snags: false, override_reason: null };
    if (open > 0) {
      const v = await askForm({
        title: `${open} unresolved snag(s) remain`,
        body: "Normally all snags should be closed before final handover. Provide a manager reason to override.",
        fields: [{ name: "reason", label: "Override reason", required: true, multiline: true }],
        confirmLabel: "Override & hand over",
        danger: true,
      });
      if (!v) return;
      payload = { override_open_snags: true, override_reason: v.reason };
    } else if (!await confirmAction("Mark this project as handed over and start the Defect Liability Period (DLP)?")) {
      return;
    }
    try {
      const { data: updated } = await api.post(`/projects/${projectId}/handover/complete`, payload);
      setPkg(updated);
      toast.success("Project marked handed over");
      load();
    } catch (e) { toast.error(e?.response?.data?.detail || "Could not complete handover"); }
  };

  const addWarranty = async () => {
    const v = await askForm({
      title: "Add warranty / product manual",
      fields: [
        { name: "item_name", label: "Item / appliance / system", required: true },
        { name: "vendor_name", label: "Vendor / brand" },
        { name: "model_or_serial", label: "Model / serial no." },
        { name: "end_date", label: "Warranty expiry (YYYY-MM-DD)", type: "date" },
        { name: "manual_url", label: "Manual URL (https://...)" },
      ],
      confirmLabel: "Add warranty",
    });
    if (!v) return;
    try {
      await api.post(`/projects/${projectId}/handover/warranties`, {
        item_name: v.item_name, vendor_name: v.vendor_name || null,
        model_or_serial: v.model_or_serial || null, end_date: v.end_date || null,
        manual_url: v.manual_url || null,
      });
      toast.success("Warranty added");
      load();
    } catch (e) { toast.error(e?.response?.data?.detail || "Could not add warranty"); }
  };

  const removeWarranty = async (wid) => {
    if (!await confirmAction("Remove this warranty entry?")) return;
    try { await api.delete(`/projects/${projectId}/handover/warranties/${wid}`); load(); }
    catch (e) { toast.error(e?.response?.data?.detail || "Could not remove warranty"); }
  };

  const logTicket = async () => {
    const v = await askForm({
      title: "Log after-sales / DLP request",
      fields: [
        { name: "title", label: "Issue summary", required: true },
        { name: "room", label: "Room / area" },
        { name: "priority", label: "Priority", defaultValue: "medium",
          options: [{ value: "low", label: "Low" }, { value: "medium", label: "Medium" }, { value: "high", label: "High" }] },
        { name: "assigned_to_name", label: "Assigned vendor / staff" },
        { name: "description", label: "Details", multiline: true },
      ],
      confirmLabel: "Create ticket",
    });
    if (!v) return;
    try {
      await api.post(`/projects/${projectId}/after-sales`, {
        title: v.title, room: v.room || null, priority: v.priority,
        assigned_to_name: v.assigned_to_name || null, description: v.description || null,
      });
      toast.success("After-sales ticket logged");
      load();
    } catch (e) { toast.error(e?.response?.data?.detail || "Could not create ticket"); }
  };

  const setTicketStatus = async (tid, status) => {
    try { await api.patch(`/after-sales/${tid}`, { status }); load(); }
    catch (e) { toast.error(e?.response?.data?.detail || "Could not update ticket"); }
  };

  if (!data || !pkg) return <div className="p-6 overline">LOADING HANDOVER…</div>;

  const toggleItem = (idx) => {
    const next = [...(pkg.checklist || [])];
    next[idx] = { ...next[idx], done: !next[idx].done };
    setPkg({ ...pkg, checklist: next });
  };

  return (
    <div className="space-y-5" data-testid="project-handover">
      <div className="border border-[var(--line)] bg-white p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
          <div>
            <div className="overline">HANDOVER &amp; DEFECT LIABILITY PERIOD</div>
            <div className="text-xs text-[var(--ink-2)] mt-0.5">
              Unresolved snags: <strong>{data.live?.unresolved_snags || 0}</strong> · As-built drawings: <strong>{data.live?.as_built_drawings || 0}</strong>
              {pkg.dlp_end_date ? <> · DLP ends <strong>{formatDate(pkg.dlp_end_date)}</strong></> : null}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className={`status-chip ${pkg.status === "handed_over" ? "chip-paid" : "chip-draft"}`}>
              {pkg.status === "handed_over" ? "Handed over" : "In progress"}
            </span>
            {data.can_edit && pkg.status !== "handed_over" && (
              <button type="button" onClick={complete} className="btn-primary text-xs" data-testid="handover-complete-btn">
                <CheckCircle size={14} /> Complete handover
              </button>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
          <label className="text-[var(--ink-2)]">Final inspection date
            <input disabled={!data.can_edit} type="date" className="input-flat w-full mt-1" value={pkg.final_inspection_date || ""}
              onChange={(e) => setPkg({ ...pkg, final_inspection_date: e.target.value })} />
          </label>
          <label className="text-[var(--ink-2)]">Completion certificate date
            <input disabled={!data.can_edit} type="date" className="input-flat w-full mt-1" value={pkg.completion_certificate_date || ""}
              onChange={(e) => setPkg({ ...pkg, completion_certificate_date: e.target.value })} />
          </label>
          <label className="text-[var(--ink-2)]">DLP duration (months)
            <input disabled={!data.can_edit} type="number" min="0" max="120" className="input-flat w-full mt-1" value={pkg.dlp_months ?? 12}
              onChange={(e) => setPkg({ ...pkg, dlp_months: e.target.value })} />
          </label>
        </div>

        <div className="space-y-2">
          {(pkg.checklist || []).map((item, idx) => (
            <label key={item.key} className="flex items-center gap-2 text-sm cursor-pointer">
              <input disabled={!data.can_edit} type="checkbox" checked={!!item.done} onChange={() => toggleItem(idx)} className="h-4 w-4 accent-[var(--accent)]" />
              <span className={item.done ? "line-through text-[var(--ink-3)]" : ""}>{item.label}</span>
            </label>
          ))}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          <label className="text-[var(--ink-2)]">As-built / handover notes
            <textarea disabled={!data.can_edit} rows={2} className="input-flat w-full mt-1" value={pkg.as_built_notes || ""}
              onChange={(e) => setPkg({ ...pkg, as_built_notes: e.target.value })} />
          </label>
          <label className="text-[var(--ink-2)]">Client feedback (1–5) &amp; notes
            <div className="flex gap-2 mt-1">
              <select disabled={!data.can_edit} className="input-flat w-24" value={pkg.client_feedback_rating || ""}
                onChange={(e) => setPkg({ ...pkg, client_feedback_rating: e.target.value })}>
                <option value="">—</option>
                {[5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{n} / 5</option>)}
              </select>
              <input disabled={!data.can_edit} className="input-flat flex-1" placeholder="Client feedback summary"
                value={pkg.client_feedback_notes || ""} onChange={(e) => setPkg({ ...pkg, client_feedback_notes: e.target.value })} />
            </div>
          </label>
        </div>

        {data.can_edit && (
          <div className="flex justify-end">
            <button type="button" onClick={save} disabled={saving} className="btn-ghost text-xs">
              <FloppyDisk size={14} /> {saving ? "Saving…" : "Save checklist"}
            </button>
          </div>
        )}
      </div>

      {/* Warranty register */}
      <div className="border border-[var(--line)] bg-white p-5 space-y-3">
        <div className="flex items-center justify-between">
          <div className="overline">WARRANTIES &amp; PRODUCT MANUALS</div>
          {data.can_edit && <button type="button" onClick={addWarranty} className="btn-ghost text-xs"><Plus size={13} /> Add warranty</button>}
        </div>
        {(pkg.warranties || []).length === 0 ? (
          <div className="text-xs text-[var(--ink-3)]">No warranties logged yet.</div>
        ) : (
          <div className="divide-y divide-[var(--line-soft)]">
            {pkg.warranties.map((w) => {
              const url = safeFileUrl(w.manual_url);
              return (
                <div key={w.id} className="py-2 flex items-center justify-between gap-3 text-sm">
                  <div>
                    <div className="font-semibold">{w.item_name}</div>
                    <div className="text-xs text-[var(--ink-3)]">
                      {[w.vendor_name, w.model_or_serial, w.end_date ? `Expires ${formatDate(w.end_date)}` : null].filter(Boolean).join(" · ")}
                      {url && <> · <a href={url} target="_blank" rel="noopener noreferrer" className="underline text-[var(--accent-strong)]">Manual</a></>}
                    </div>
                  </div>
                  {data.can_edit && (
                    <button type="button" onClick={() => removeWarranty(w.id)} className="btn-ghost text-[var(--danger)]" aria-label="Remove warranty"><Trash size={13} /></button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* After-sales service requests */}
      <div className="border border-[var(--line)] bg-white p-5 space-y-3">
        <div className="flex items-center justify-between">
          <div className="overline">AFTER-SALES &amp; DLP REQUESTS</div>
          {data.can_log_ticket && <button type="button" onClick={logTicket} className="btn-ghost text-xs"><Plus size={13} /> Log request</button>}
        </div>
        {(data.after_sales || []).length === 0 ? (
          <div className="text-xs text-[var(--ink-3)]">No after-sales requests logged.</div>
        ) : (
          <div className="divide-y divide-[var(--line-soft)]">
            {data.after_sales.map((t) => (
              <div key={t.id} className="py-2 flex flex-wrap items-center justify-between gap-2 text-sm">
                <div>
                  <div className="font-semibold">{t.title}</div>
                  <div className="text-xs text-[var(--ink-3)]">{[t.room, t.priority, t.assigned_to_name].filter(Boolean).join(" · ")}</div>
                </div>
                {data.can_log_ticket ? (
                  <select className="input-flat text-xs" aria-label={`Status for ${t.title}`} value={t.status} onChange={(e) => setTicketStatus(t.id, e.target.value)}>
                    {["open", "in_progress", "resolved", "closed"].map((s) => <option key={s} value={s}>{s.replace("_", " ")}</option>)}
                  </select>
                ) : (
                  <span className="status-chip chip-draft">{t.status.replace("_", " ")}</span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
