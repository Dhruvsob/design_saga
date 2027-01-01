import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  MagnifyingGlass, Stack, ArrowRight, FilePdf, CheckCircle, Clock, WarningCircle,
} from "@phosphor-icons/react";
import api from "../lib/api";
import PageHero from "../components/PageHero";
import { usePaged } from "../components/Pager";
import { downloadCsv } from "../lib/csv";
import { formatDate } from "../lib/format";

const FILTERS = [
  ["all", "All Projects"],
  ["selection", "Needs Selection"],
  ["progress", "In Progress"],
  ["not_started", "Not Started"],
  ["done", "Completed"],
];

export default function FFESchedules() {
  const navigate = useNavigate();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState("all");

  useEffect(() => {
    let alive = true;
    api.get("/ffe/overview")
      .then(({ data: d }) => { if (alive) setData(d); })
      .catch((e) => { if (alive) setErr(e?.response?.data?.detail || "Could not load FF&E schedules."); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);

  const rows = useMemo(() => {
    const list = data?.projects || [];
    const term = q.trim().toLowerCase();
    return list.filter((r) => {
      if (filter === "selection" && r.selection_req === 0) return false;
      if (filter === "progress" && (!r.has_roadmap || r.progress_pct === 100 || r.ongoing === 0)) return false;
      if (filter === "not_started" && r.has_roadmap) return false;
      if (filter === "done" && (!r.has_roadmap || r.total_items === 0 || r.progress_pct < 100)) return false;
      if (term) {
        const hay = `${r.name || ""} ${r.client_name || ""} ${r.stage || ""} ${r.project_type || ""}`.toLowerCase();
        if (!hay.includes(term)) return false;
      }
      return true;
    });
  }, [data, q, filter]);

  const totals = data?.totals || {};
  const { pageRows: pagedRows, pager: ffePager } = usePaged(rows, { size: 24, key: "ffe-schedules" });

  const exportCsv = () => {
    downloadCsv(
      "ffe-schedules-overview.csv",
      ["Project", "Client", "Stage", "Zones", "SqFt", "Items", "Selection Req", "In Progress", "Completed", "Linked Tasks", "Progress %", "Revision", "Portal Live"],
      rows.map((r) => [
        r.name, r.client_name || "", r.stage || "", r.zones || 0, r.total_sqft || 0,
        r.total_items || 0, r.selection_req || 0, r.ongoing || 0, r.done || 0,
        r.linked_tasks || 0, r.progress_pct || 0, r.revision_code || "Rev A", r.portal_enabled ? "Yes" : "No",
      ]),
    );
  };

  return (
    <div className="space-y-6" data-testid="ffe-portfolio-page">
      <PageHero
        eyebrow="PROJECTS / FF&E"
        title="FF&E Schedules"
        kicker="Studio-wide overview of every project's room roadmap, pending selections, execution progress, and client schedules."
      >
        <button type="button" onClick={exportCsv} disabled={!rows.length} className="btn-ghost text-xs">
          Export CSV
        </button>
        <button type="button" onClick={() => navigate("/library")} className="btn-ghost text-xs">
          Product Library
        </button>
        <button type="button" onClick={() => navigate("/projects")} className="btn-primary text-xs">
          All Projects
        </button>
      </PageHero>

      {err && (
        <div className="border border-[var(--danger)] bg-[var(--danger-soft)] rounded-lg p-4 text-sm text-[var(--danger)]">
          {err}
        </div>
      )}

      {loading ? (
        <div className="space-y-3">
          <div className="skeleton h-24 w-full rounded-xl" />
          <div className="skeleton h-64 w-full rounded-xl" />
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 border-t border-l border-[var(--line)] kpi-grid bg-white rounded-xl overflow-hidden">
            {[
              ["Projects", totals.projects || 0, null],
              ["Roadmaps live", totals.projects_started || 0, null],
              ["Planned items", totals.total_items || 0, null],
              ["Selection req.", totals.selection_req || 0, totals.selection_req > 0 ? "#8A5314" : null],
              ["In progress", totals.ongoing || 0, totals.ongoing > 0 ? "#A63D19" : null],
              ["Completed", totals.done || 0, totals.done > 0 ? "#1D633E" : null],
            ].map(([label, val, color]) => (
              <div key={label} className="border-r border-b border-[var(--line)] p-4">
                <div className="overline">{label}</div>
                <div className="font-display font-bold text-2xl mt-1" style={color ? { color } : undefined}>{val}</div>
              </div>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="relative flex-1 min-w-[220px] max-w-md">
              <MagnifyingGlass size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--ink-3)]" />
              <input
                className="input-flat w-full pl-8 bg-white text-sm"
                placeholder="Search project, client or stage..."
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
            </div>
            <div className="flex flex-wrap gap-1.5">
              {FILTERS.map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setFilter(k)}
                  className={`px-3 py-1.5 text-xs rounded-full border transition ${
                    filter === k
                      ? "bg-[var(--ink)] text-white border-[var(--ink)]"
                      : "bg-white text-[var(--ink-2)] border-[var(--line)] hover:border-[var(--accent-strong)]"
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          {rows.length === 0 ? (
            <div className="bg-white border border-dashed border-[var(--line-strong)] rounded-xl p-10 text-center space-y-2">
              <Stack size={28} className="mx-auto text-[var(--ink-3)]" />
              <div className="font-display font-bold text-lg">No matching project roadmaps</div>
              <p className="text-sm text-[var(--ink-2)]">Open any project and click <strong>Work → FF&amp;E Schedule</strong> to start planning areas and items.</p>
            </div>
          ) : (
            <>
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {pagedRows.map((r) => (
                <article key={r.project_id} className="bg-white border border-[var(--line)] rounded-xl p-5 hover:border-[var(--ink)] transition flex flex-col gap-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono uppercase tracking-wider text-[var(--ink-3)]">
                        <span>{r.project_type || "Project"}</span>
                        {r.client_name && <span>· {r.client_name}</span>}
                        {r.stage && <span>· {r.stage}</span>}
                      </div>
                      <h2 className="font-display font-bold text-xl tracking-tight mt-0.5 truncate">{r.name}</h2>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {r.has_roadmap && (
                        <span className={`font-mono text-[10px] px-2 py-0.5 rounded-full border ${r.portal_enabled ? "bg-[var(--success-soft)] text-[var(--success)] border-[#C4E0C8]" : "bg-[var(--surface-2)] text-[var(--ink-3)] border-[var(--line)]"}`}>
                          {r.portal_enabled ? "Portal live" : "Internal"}
                        </span>
                      )}
                      <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-[var(--surface-2)] border border-[var(--line)]">
                        {r.has_roadmap ? r.revision_code : "Not started"}
                      </span>
                    </div>
                  </div>

                  {r.has_roadmap ? (
                    <>
                      <div className="grid grid-cols-4 gap-2 text-xs">
                        <div><div className="overline">Zones</div><div className="font-semibold text-base mt-0.5">{r.zones}</div></div>
                        <div><div className="overline">Sq.Ft.</div><div className="font-semibold text-base mt-0.5">{r.total_sqft ? Number(r.total_sqft).toLocaleString() : "—"}</div></div>
                        <div><div className="overline">Items</div><div className="font-semibold text-base mt-0.5">{r.total_items}</div></div>
                        <div><div className="overline">Linked Tasks</div><div className="font-semibold text-base mt-0.5">{r.linked_tasks}</div></div>
                      </div>
                      <div>
                        <div className="flex items-center justify-between text-xs mb-1">
                          <span className="flex flex-wrap items-center gap-3 text-[var(--ink-2)]">
                            {r.selection_req > 0 && <span className="inline-flex items-center gap-1 text-[#8A5314] font-medium"><WarningCircle size={12} /> {r.selection_req} selection req.</span>}
                            {r.ongoing > 0 && <span className="inline-flex items-center gap-1 text-[#A63D19]"><Clock size={12} /> {r.ongoing} in progress</span>}
                            {r.done > 0 && <span className="inline-flex items-center gap-1 text-[#1D633E]"><CheckCircle size={12} /> {r.done} done</span>}
                            {r.selection_req === 0 && r.ongoing === 0 && r.done === 0 && <span>Planned</span>}
                          </span>
                          <span className="font-mono font-semibold">{r.progress_pct}%</span>
                        </div>
                        <div className="h-2 rounded-full bg-[var(--surface-2)] border border-[var(--line)] overflow-hidden flex">
                          <div className="bg-[#1D633E]" style={{ width: `${r.total_items ? (r.done / r.total_items) * 100 : 0}%` }} />
                          <div className="bg-[#C2410C]" style={{ width: `${r.total_items ? (r.ongoing / r.total_items) * 100 : 0}%` }} />
                        </div>
                      </div>
                    </>
                  ) : (
                    <p className="text-xs text-[var(--ink-3)] py-2">
                      No areas or FF&amp;E items recorded yet. Start from a template or add rooms inside this project.
                    </p>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-[var(--line-soft)] mt-auto">
                    <span className="text-[11px] text-[var(--ink-3)]">
                      {r.last_updated ? `Updated ${formatDate(r.last_updated)}` : "Ready to plan"}
                    </span>
                    <div className="flex items-center gap-2">
                      {r.has_roadmap && (
                        <button
                          type="button"
                          onClick={() => navigate(`/projects/${r.project_id}?tab=${encodeURIComponent("FF&E Schedule")}&view=preview`)}
                          className="btn-ghost text-xs py-1.5"
                        >
                          <FilePdf size={13} /> Preview &amp; PDF
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => navigate(`/projects/${r.project_id}?tab=${encodeURIComponent("FF&E Schedule")}`)}
                        className="btn-primary text-xs py-1.5"
                      >
                        {r.has_roadmap ? "Open Roadmap" : "Start Roadmap"} <ArrowRight size={13} />
                      </button>
                    </div>
                  </div>
                </article>
              ))}
            </div>
            {ffePager}
            </>
          )}
        </>
      )}
    </div>
  );
}
