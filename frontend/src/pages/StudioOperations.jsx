import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import {
  WarningCircle, CheckCircle, Blueprint, MagnifyingGlass, ArrowRight, ArrowsClockwise,
} from "@phosphor-icons/react";
import api from "../lib/api";
import PageHero from "../components/PageHero";
import { formatDate } from "../lib/format";
import { errText } from "../lib/errors";

const SNAG_CHIP = {
  open: ["Open", "chip-overdue"],
  fixed: ["To verify", "chip-sent"],
};
const DRAW_CHIP = {
  issued: ["Issued", "chip-sent"],
  approved: ["Approved", "chip-paid"],
  rejected: ["Changes asked", "chip-overdue"],
  commented: ["Commented", "chip-draft"],
};
const KIND_LABEL = {
  drawing: "Drawing",
  variation: "Variation",
  document: "Document",
  selection: "Selection",
  quotation: "Quotation",
};

/** Cross-project Studio Operations hub: Open Snags, Pending Client Approvals, Latest Drawings. */
export default function StudioOperations() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get("tab");
  const initialTab = ["snags", "approvals", "drawings"].includes(tabParam) ? tabParam : "snags";
  const [tab, setTab] = useState(initialTab);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");

  useEffect(() => {
    if (["snags", "approvals", "drawings"].includes(tabParam)) setTab(tabParam);
  }, [tabParam]);

  const setActiveTab = (next) => {
    setTab(next);
    const p = new URLSearchParams(searchParams);
    p.set("tab", next);
    setSearchParams(p, { replace: true });
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data: res } = await api.get("/operations/overview");
      setData(res);
    } catch (e) {
      toast.error(errText(e, "Could not load studio operations"));
      setData({ summary: {}, snags: [], approvals: [], drawings: [], can_view_drawings: false });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const s = data?.summary || {};
  const needle = q.trim().toLowerCase();

  const snags = useMemo(() => (data?.snags || []).filter((x) =>
    !needle || `${x.number} ${x.title} ${x.project_name} ${x.area || ""} ${x.assignee_name || ""} ${x.vendor_name || ""}`.toLowerCase().includes(needle)
  ), [data, needle]);

  const approvals = useMemo(() => (data?.approvals || []).filter((x) =>
    !needle || `${x.title} ${x.project_name} ${x.kind} ${x.requested_by_name || ""}`.toLowerCase().includes(needle)
  ), [data, needle]);

  const drawings = useMemo(() => (data?.drawings || []).filter((x) =>
    !needle || `${x.number} ${x.title} ${x.project_name} ${x.discipline || ""} ${x.rev || ""}`.toLowerCase().includes(needle)
  ), [data, needle]);

  return (
    <div className="space-y-6" data-testid="operations-page">
      <PageHero
        eyebrow="PROJECTS / STUDIO OPERATIONS"
        title="Operations"
        kicker="Open site snags, pending client approvals and latest drawings across every active project."
      >
        <button type="button" className="btn-ghost" onClick={load} disabled={loading}>
          <ArrowsClockwise size={14} /> Refresh
        </button>
      </PageHero>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <button type="button" onClick={() => setActiveTab("snags")} className="card-flat text-left hover:border-[var(--ink)] transition">
          <div className="overline">OPEN SNAGS</div>
          <div className={`font-display font-bold text-3xl mt-1 ${s.open_snags > 0 ? "text-[var(--danger)]" : ""}`}>{s.open_snags ?? "—"}</div>
          <div className="text-xs text-[var(--ink-3)] mt-0.5">Site punch list</div>
        </button>
        <button type="button" onClick={() => setActiveTab("approvals")} className="card-flat text-left hover:border-[var(--ink)] transition">
          <div className="overline">CLIENT APPROVALS</div>
          <div className={`font-display font-bold text-3xl mt-1 ${s.pending_approvals > 0 ? "text-[var(--accent-strong)]" : ""}`}>{s.pending_approvals ?? "—"}</div>
          <div className="text-xs text-[var(--ink-3)] mt-0.5">Waiting on client</div>
        </button>
        <button type="button" onClick={() => setActiveTab("drawings")} className="card-flat text-left hover:border-[var(--ink)] transition">
          <div className="overline">DRAWINGS AWAITING</div>
          <div className="font-display font-bold text-3xl mt-1">{s.awaiting_drawings ?? "—"}</div>
          <div className="text-xs text-[var(--ink-3)] mt-0.5">Issued for decision</div>
        </button>
        <div className="card-flat">
          <div className="overline">ACTIVE PROJECTS</div>
          <div className="font-display font-bold text-3xl mt-1">{s.projects ?? "—"}</div>
          <div className="text-xs text-[var(--ink-3)] mt-0.5">In scope</div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] pb-2">
        <div className="flex flex-wrap gap-1.5" role="tablist">
          {[
            ["snags", "Open snags", s.open_snags || 0, WarningCircle],
            ["approvals", "Client approvals", s.pending_approvals || 0, CheckCircle],
            ...(data?.can_view_drawings !== false ? [["drawings", "Drawings", (data?.drawings || []).length, Blueprint]] : []),
          ].map(([id, label, count, Icon]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setActiveTab(id)}
              data-testid={`ops-tab-${id}`}
              className={`px-3 py-1.5 text-xs rounded-full border inline-flex items-center gap-1.5 transition ${
                tab === id ? "bg-[var(--ink)] text-white border-[var(--ink)]" : "bg-white text-[var(--ink-2)] border-[var(--line)] hover:border-[var(--accent-strong)]"
              }`}>
              <Icon size={13} /> {label} <span className={tab === id ? "text-white/70" : "text-[var(--ink-3)]"}>{count}</span>
            </button>
          ))}
        </div>
        <div className="relative min-w-[240px] flex-1 max-w-sm">
          <MagnifyingGlass size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--ink-3)]" />
          <input className="input-flat w-full !pl-8" placeholder="Search project, title, number…" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      </div>

      {loading && <div className="overline py-8">LOADING…</div>}

      {!loading && tab === "snags" && (
        <div className="border border-[var(--line)] rounded-md overflow-x-auto bg-white">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-[var(--surface-2)] border-b border-[var(--line)]">
              <tr className="text-left overline">
                <th className="p-3">Snag</th><th className="p-3">Project</th><th className="p-3">Area</th>
                <th className="p-3">Owner</th><th className="p-3">Due</th><th className="p-3">Status</th><th className="p-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--line-soft)]">
              {snags.length === 0 && <tr><td colSpan={7} className="p-10 text-center text-[var(--ink-3)]">No open site snags across active projects.</td></tr>}
              {snags.map((item) => {
                const [label, cls] = SNAG_CHIP[item.status] || [item.status, "chip-draft"];
                return (
                  <tr key={item.id} className="hover:bg-[var(--surface-2)] cursor-pointer" onClick={() => navigate(`/projects/${item.project_id}?tab=Snags`)}>
                    <td className="p-3"><div className="font-mono text-xs text-[var(--ink-3)]">{item.number}</div><div className="font-semibold">{item.title}</div></td>
                    <td className="p-3">{item.project_name}</td>
                    <td className="p-3 text-xs text-[var(--ink-2)]">{item.area || "—"}</td>
                    <td className="p-3 text-xs">{item.assignee_name || item.vendor_name || "Unassigned"}</td>
                    <td className="p-3 font-mono text-xs whitespace-nowrap">{formatDate(item.due_date)}</td>
                    <td className="p-3"><span className={`status-chip ${cls}`}>{label}</span></td>
                    <td className="p-3 text-right"><ArrowRight size={14} className="text-[var(--ink-3)] inline" /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {!loading && tab === "approvals" && (
        <div className="border border-[var(--line)] rounded-md overflow-x-auto bg-white">
          <table className="w-full min-w-[680px] text-sm">
            <thead className="bg-[var(--surface-2)] border-b border-[var(--line)]">
              <tr className="text-left overline">
                <th className="p-3">Request</th><th className="p-3">Type</th><th className="p-3">Project</th>
                <th className="p-3">Sent by</th><th className="p-3">Requested</th><th className="p-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--line-soft)]">
              {approvals.length === 0 && <tr><td colSpan={6} className="p-10 text-center text-[var(--ink-3)]">No pending client approvals.</td></tr>}
              {approvals.map((a) => (
                <tr key={a.id} className="hover:bg-[var(--surface-2)] cursor-pointer" onClick={() => navigate(`/projects/${a.project_id}?tab=Approvals`)}>
                  <td className="p-3 font-semibold">{a.title}{a.rev ? <span className="ml-1.5 font-mono text-xs text-[var(--ink-3)]">rev {a.rev}</span> : null}</td>
                  <td className="p-3 text-xs uppercase font-mono">{KIND_LABEL[a.kind] || a.kind}</td>
                  <td className="p-3">{a.project_name}</td>
                  <td className="p-3 text-xs text-[var(--ink-2)]">{a.requested_by_name || "—"}</td>
                  <td className="p-3 font-mono text-xs whitespace-nowrap">{formatDate(a.requested_at)}</td>
                  <td className="p-3 text-right"><ArrowRight size={14} className="text-[var(--ink-3)] inline" /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {!loading && tab === "drawings" && (
        <div className="border border-[var(--line)] rounded-md overflow-x-auto bg-white">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-[var(--surface-2)] border-b border-[var(--line)]">
              <tr className="text-left overline">
                <th className="p-3">Number</th><th className="p-3">Title</th><th className="p-3">Project</th>
                <th className="p-3">Rev</th><th className="p-3">Issued</th><th className="p-3">Status</th><th className="p-3" />
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--line-soft)]">
              {drawings.length === 0 && <tr><td colSpan={7} className="p-10 text-center text-[var(--ink-3)]">No issued drawings yet.</td></tr>}
              {drawings.map((d) => {
                const [label, cls] = DRAW_CHIP[d.status] || [d.status || "Issued", "chip-draft"];
                return (
                  <tr key={d.id} className="hover:bg-[var(--surface-2)] cursor-pointer" onClick={() => navigate(`/projects/${d.project_id}?tab=Drawings`)}>
                    <td className="p-3 font-mono font-semibold whitespace-nowrap">{d.number}</td>
                    <td className="p-3"><div className="font-semibold">{d.title}</div><div className="text-xs text-[var(--ink-3)]">{d.discipline}</div></td>
                    <td className="p-3">{d.project_name}</td>
                    <td className="p-3 font-mono text-xs">{d.rev || "—"}</td>
                    <td className="p-3 font-mono text-xs whitespace-nowrap">{formatDate(d.issued_on)}</td>
                    <td className="p-3"><span className={`status-chip ${cls}`}>{label}</span></td>
                    <td className="p-3 text-right"><ArrowRight size={14} className="text-[var(--ink-3)] inline" /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
