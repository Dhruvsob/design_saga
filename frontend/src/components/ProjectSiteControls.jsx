import { useEffect, useState } from "react";
import { toast } from "sonner";
import { CheckCircle, Plus, Trash } from "@phosphor-icons/react";
import api from "../lib/api";
import { askForm, confirmAction } from "../lib/confirm";
import { formatDate } from "../lib/format";

export default function ProjectSiteControls({ projectId }) {
  const [data, setData] = useState(null);
  const [view, setView] = useState("inspections");

  const load = async () => {
    try {
      const { data: d } = await api.get(`/projects/${projectId}/site-controls`);
      setData(d);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not load site QA controls");
    }
  };

  useEffect(() => { load(); }, [projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const addInspection = async () => {
    const v = await askForm({
      title: "Record site quality inspection",
      fields: [
        { name: "title", label: "Inspection title", required: true, placeholder: "e.g. False ceiling framing check" },
        { name: "area", label: "Room / area" },
        { name: "check_1", label: "Parameter 1", required: true, placeholder: "Level & plumb within tolerance" },
        { name: "res_1", label: "Result 1", defaultValue: "pass",
          options: [{ value: "pass", label: "Pass" }, { value: "fail", label: "Fail" }, { value: "na", label: "N/A" }] },
        { name: "check_2", label: "Parameter 2 (optional)" },
        { name: "res_2", label: "Result 2", defaultValue: "pass",
          options: [{ value: "pass", label: "Pass" }, { value: "fail", label: "Fail" }, { value: "na", label: "N/A" }] },
        { name: "corrective_action", label: "Corrective action (if failed)", multiline: true },
      ],
      confirmLabel: "Save inspection",
    });
    if (!v) return;
    const items = [{ parameter: v.check_1, result: v.res_1 }];
    if (v.check_2) items.push({ parameter: v.check_2, result: v.res_2 });
    try {
      await api.post(`/projects/${projectId}/inspections`, {
        title: v.title, area: v.area || null, corrective_action: v.corrective_action || null, items,
      });
      toast.success("Inspection saved");
      load();
    } catch (e) { toast.error(e?.response?.data?.detail || "Could not save inspection"); }
  };

  const addInstruction = async () => {
    const v = await askForm({
      title: "Issue site instruction",
      fields: [
        { name: "title", label: "Instruction title", required: true },
        { name: "description", label: "Instruction details", required: true, multiline: true },
        { name: "assigned_to_name", label: "Assigned contractor / supervisor" },
        { name: "due_date", label: "Due date", type: "date" },
      ],
      confirmLabel: "Issue SI",
    });
    if (!v) return;
    try {
      await api.post(`/projects/${projectId}/site-instructions`, {
        title: v.title, description: v.description,
        assigned_to_name: v.assigned_to_name || null, due_date: v.due_date || null,
      });
      toast.success("Site instruction issued");
      load();
    } catch (e) { toast.error(e?.response?.data?.detail || "Could not issue site instruction"); }
  };

  const acknowledge = async (id) => {
    try { await api.post(`/site-instructions/${id}/acknowledge`); toast.success("Acknowledged"); load(); }
    catch (e) { toast.error(e?.response?.data?.detail || "Could not acknowledge"); }
  };

  const delInspection = async (id) => {
    if (!await confirmAction("Delete this site inspection?")) return;
    try { await api.delete(`/inspections/${id}`); load(); }
    catch (e) { toast.error(e?.response?.data?.detail || "Could not delete"); }
  };

  const delInstruction = async (id) => {
    if (!await confirmAction("Delete this unacknowledged site instruction?")) return;
    try { await api.delete(`/site-instructions/${id}`); load(); }
    catch (e) { toast.error(e?.response?.data?.detail || "Could not delete"); }
  };

  if (!data) return <div className="p-6 overline">LOADING SITE QA…</div>;

  return (
    <div className="space-y-4" data-testid="site-controls">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex border border-[var(--line)] p-0.5" role="tablist">
          {[["inspections", `Inspections (${data.inspections.length})`], ["instructions", `Site instructions (${data.instructions.length})`]].map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={view === k} onClick={() => setView(k)}
              className={`px-3 py-1 text-xs font-semibold ${view === k ? "bg-[var(--ink)] text-white" : "text-[var(--ink-2)]"}`}>{label}</button>
          ))}
        </div>
        {view === "inspections" && data.can_write && (
          <button type="button" onClick={addInspection} className="btn-primary text-xs"><Plus size={13} /> New inspection</button>
        )}
        {view === "instructions" && data.can_manage && (
          <button type="button" onClick={addInstruction} className="btn-primary text-xs"><Plus size={13} /> Issue instruction</button>
        )}
      </div>

      {view === "inspections" ? (
        data.inspections.length === 0 ? (
          <div className="border border-[var(--line)] p-8 text-center text-sm text-[var(--ink-3)]">No quality inspections logged yet.</div>
        ) : (
          <div className="space-y-2">
            {data.inspections.map((ins) => (
              <div key={ins.id} className="border border-[var(--line)] bg-white p-4 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="font-semibold text-sm">{ins.title}</div>
                    <div className="text-xs text-[var(--ink-3)]">{[ins.area, formatDate(ins.inspection_date), ins.inspector_name].filter(Boolean).join(" · ")}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className={`status-chip ${ins.outcome === "pass" ? "chip-paid" : ins.outcome === "fail" ? "chip-overdue" : "chip-draft"}`}>{ins.outcome}</span>
                    {data.can_manage && <button type="button" onClick={() => delInspection(ins.id)} className="btn-ghost text-[var(--danger)]" aria-label="Delete inspection"><Trash size={13} /></button>}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2 text-xs">
                  {(ins.items || []).map((it, i) => (
                    <span key={i} className={`px-2 py-0.5 rounded border ${it.result === "fail" ? "border-[var(--danger)] text-[var(--danger)]" : "border-[var(--line)] text-[var(--ink-2)]"}`}>
                      {it.parameter}: <strong>{it.result.toUpperCase()}</strong>
                    </span>
                  ))}
                </div>
                {ins.corrective_action && <div className="text-xs text-[var(--ink-2)]">Corrective action: {ins.corrective_action}</div>}
              </div>
            ))}
          </div>
        )
      ) : (
        data.instructions.length === 0 ? (
          <div className="border border-[var(--line)] p-8 text-center text-sm text-[var(--ink-3)]">No site instructions issued yet.</div>
        ) : (
          <div className="space-y-2">
            {data.instructions.map((si) => (
              <div key={si.id} className="border border-[var(--line)] bg-white p-4 flex flex-wrap items-start justify-between gap-3">
                <div className="flex-1 min-w-[200px]">
                  <div className="font-semibold text-sm"><span className="font-mono text-xs text-[var(--ink-3)] mr-2">{si.number}</span>{si.title}</div>
                  <div className="text-xs text-[var(--ink-2)] mt-1">{si.description}</div>
                  <div className="text-[11px] text-[var(--ink-3)] mt-1">
                    Issued by {si.issued_by_name}{si.assigned_to_name ? ` · To ${si.assigned_to_name}` : ""}{si.due_date ? ` · Due ${formatDate(si.due_date)}` : ""}
                    {si.acknowledged_by_name ? ` · Ack by ${si.acknowledged_by_name} on ${formatDate(si.acknowledged_at)}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`status-chip ${si.status === "acknowledged" ? "chip-paid" : "chip-sent"}`}>{si.status}</span>
                  {si.status !== "acknowledged" && data.can_write && (
                    <button type="button" onClick={() => acknowledge(si.id)} className="btn-ghost text-xs text-[var(--success)]"><CheckCircle size={13} /> Acknowledge</button>
                  )}
                  {si.status !== "acknowledged" && data.can_manage && (
                    <button type="button" onClick={() => delInstruction(si.id)} className="btn-ghost text-[var(--danger)]" aria-label="Delete instruction"><Trash size={13} /></button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )
      )}
    </div>
  );
}
