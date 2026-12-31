import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import api from "../lib/api";
import { useAuth } from "../context/AuthContext";
import GettingStarted from "../components/GettingStarted";
import MyDay from "../components/MyDay";
import { formatDate, formatINR, statusLabel } from "../lib/format";
import {
  ArrowUpRight, TrendUp, Warning, Clock, Money, Briefcase, Sparkle,
  CaretRight, ChartBar, Lightning, Stack, Books, Receipt, Files,
} from "@phosphor-icons/react";

const fmtMoney = (n) => formatINR(n);
const compactMoney = (value) => {
  const n = Number(value) || 0;
  if (!n) return "₹0";
  const sign = n < 0 ? "−" : "";   // a loss reads −₹2.00L, not ₹-200000
  const a = Math.abs(n);
  if (a >= 10000000) return `${sign}₹${(a / 10000000).toFixed(2)}Cr`;
  if (a >= 100000) return `${sign}₹${(a / 100000).toFixed(2)}L`;
  if (a >= 1000) return `${sign}₹${(a / 1000).toFixed(1)}K`;
  return `${sign}₹${Math.round(a)}`;
};

export default function Dashboard() {
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const navigate = useNavigate();
  const { hasPerm, user, currentOrg } = useAuth();
  const enabledModules = currentOrg?.features?.modules || {};
  const modOn = (m) => enabledModules[m] !== false;
  // Staff without dashboard.read get their own "My day" only. Calling the
  // studio statistics for them was refused (403) and the page then showed
  // misleading zeros such as "Overdue tasks 0 - All clear".
  const canStats = hasPerm("dashboard.read");

  const load = async () => {
    if (!canStats) { setLoading(false); return; }
    try {
      const { data } = await api.get("/dashboard/stats");
      setStats(data);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [canStats]);   // eslint-disable-line react-hooks/exhaustive-deps

  const kpis = stats?.kpis || {};
  const pipeline = stats?.pipeline || [];
  const alerts = stats?.alerts || [];
  const util = stats?.utilization || [];
  const sources = stats?.sources || [];
  const pulse = stats?.studio_pulse || {};
  const canSeeRevenue = hasPerm("finance.read") && stats?.financial_visibility?.revenue === true;
  const canSeeCollections = (hasPerm("finance.read") || hasPerm("invoices.read"))
    && stats?.financial_visibility?.collections === true;
  const kpiCount = 2 + Number(canSeeRevenue) + Number(canSeeCollections);
  // Sales and team widgets only for the roles that act on them.
  const showSales = hasPerm("leads.create");
  const showTeam = hasPerm("tasks.create") || hasPerm("projects.update");
  const kpiGrid = kpiCount === 4
    ? "lg:grid-cols-4"
    : kpiCount === 3 ? "lg:grid-cols-3" : "lg:grid-cols-2";

  const maxFunnel = Math.max(...pipeline.map((p) => p.count), 1);
  const maxUtil = Math.max(...util.map((u) => u.load), 1);
  const totalLeads = pipeline.reduce((s, p) => s + p.count, 0);
  const wonRate = totalLeads ? Math.round(((pipeline.find((p) => p.stage === "Won")?.count || 0) / totalLeads) * 100) : 0;

  const firstName = (user?.name || "").trim().split(/\s+/)[0];
  return (
    <div className="space-y-8" data-testid="dashboard-page">
      {/* ============== HERO ============== */}
      <div className="fade-in flex items-end justify-between flex-wrap gap-x-6 gap-y-3 pb-5 border-b border-[var(--line)]">
        <div>
          <div className="text-xs font-medium text-[var(--ink-3)] mb-1.5">
            {new Date().toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Kolkata" })}
          </div>
          <h1 className="font-display font-bold text-[26px] sm:text-[28px] leading-tight tracking-tight">
            {greeting()}{firstName ? `, ${firstName}` : ""}
          </h1>
          <p className="text-[var(--ink-3)] mt-1 text-sm">Here is what needs your attention today.</p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={() => navigate("/tasks")} className="btn-ghost" data-testid="go-tasks-btn">
            <Lightning size={14} /> Task board
          </button>
          {showSales && <button onClick={() => navigate("/crm")} className="btn-primary" data-testid="add-lead-btn">
            <ArrowUpRight size={14} /> New lead
          </button>}
        </div>
      </div>

      {/* Mounted right away so their requests run alongside the stats call. */}
      <GettingStarted />

      <MyDay />

      {!canStats ? null : loading ? <DashboardSkeleton /> : <>
      {/* ============== KPI ROW ============== */}
      <div className="fade-up">
        <div className={`grid grid-cols-1 md:grid-cols-2 ${kpiGrid} border-t border-l border-[var(--line)] kpi-grid`}>
          {canSeeRevenue && (
            <Kpi
              label="Revenue collected"
              value={compactMoney(kpis.revenue)}
              sub={fmtMoney(kpis.revenue)}
              Icon={Money}
              accent="#1D633E"
              onClick={() => navigate("/accounting")}
              testid="kpi-revenue"
            />
          )}
          <Kpi
            label="Active projects"
            value={kpis.active_projects || 0}
            sub={`${kpis.total_projects || 0} total`}
            Icon={Briefcase}
            accent="#8B7F6A"
            onClick={() => navigate("/projects")}
            testid="kpi-active-projects"
          />
          <Kpi
            label="Overdue tasks"
            value={kpis.overdue_tasks || 0}
            sub={kpis.overdue_tasks > 0 ? "Action needed" : "All clear"}
            Icon={Warning}
            accent={kpis.overdue_tasks ? "#B22B22" : "#5C5C5C"}
            trend={kpis.overdue_tasks > 0 ? "HOT" : "OK"}
            onClick={() => navigate("/tasks?filter=overdue")}
            testid="kpi-overdue"
          />
          {canSeeCollections && (
            <Kpi
              label="Collection due"
              value={compactMoney(kpis.collection_due)}
              sub={fmtMoney(kpis.collection_due)}
              Icon={Clock}
              accent="#8B7F6A"
              trend={kpis.collection_due > 0 ? "FOLLOW UP" : "—"}
              onClick={() => navigate("/accounting?tab=receivables")}
              testid="kpi-collection"
            />
          )}
        </div>
      </div>

      {/* ============== STUDIO OPERATIONS & QUICK SHORTCUTS ============== */}
      {modOn("projects") && hasPerm("projects.read") && (
        <div className="fade-up grid grid-cols-1 lg:grid-cols-12 gap-4" data-testid="studio-operations">
          <div className="lg:col-span-7 bg-white border border-[var(--line)] rounded-xl p-5 flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="overline">STUDIO OPERATIONS</div>
              <div className="font-display font-bold text-lg mt-0.5">Live project pulse</div>
            </div>
            <div className="flex flex-wrap gap-6 text-left">
              <button type="button" onClick={() => navigate("/ffe")} className="group text-left">
                <div className="overline group-hover:text-[var(--ink)]">FF&amp;E Selections</div>
                <div className={`font-display font-bold text-2xl mt-0.5 ${pulse.ffe_selection_req > 0 ? "text-[#8A5314]" : ""}`}>
                  {pulse.ffe_selection_req ?? 0}
                </div>
                <div className="text-[11px] text-[var(--ink-3)]">{pulse.ffe_total_items ?? 0} planned</div>
              </button>
              <button type="button" onClick={() => navigate("/operations?tab=snags")} className="group text-left">
                <div className="overline group-hover:text-[var(--ink)]">Open Snags</div>
                <div className={`font-display font-bold text-2xl mt-0.5 ${pulse.open_snags > 0 ? "text-[var(--danger)]" : ""}`}>
                  {pulse.open_snags ?? 0}
                </div>
                <div className="text-[11px] text-[var(--ink-3)]">Site punch list</div>
              </button>
              <button type="button" onClick={() => navigate("/operations?tab=approvals")} className="group text-left">
                <div className="overline group-hover:text-[var(--ink)]">Client Approvals</div>
                <div className={`font-display font-bold text-2xl mt-0.5 ${pulse.pending_approvals > 0 ? "text-[var(--accent-strong)]" : ""}`}>
                  {pulse.pending_approvals ?? 0}
                </div>
                <div className="text-[11px] text-[var(--ink-3)]">Awaiting sign-off</div>
              </button>
            </div>
          </div>

          <div className="lg:col-span-5 bg-white border border-[var(--line)] rounded-xl p-5 space-y-2.5">
            <div className="overline">QUICK SHORTCUTS</div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={() => navigate("/ffe")} className="btn-ghost text-xs py-1.5 px-2.5">
                <Stack size={13} /> FF&amp;E Schedules
              </button>
              <button type="button" onClick={() => navigate("/operations")} className="btn-ghost text-xs py-1.5 px-2.5">
                <Warning size={13} /> Operations
              </button>
              {modOn("vendors") && hasPerm("vendors.read") && (
                <button type="button" onClick={() => navigate("/library")} className="btn-ghost text-xs py-1.5 px-2.5">
                  <Books size={13} /> Library
                </button>
              )}
              {modOn("quotations") && hasPerm("quotations.read") && (
                <button type="button" onClick={() => navigate("/quotations")} className="btn-ghost text-xs py-1.5 px-2.5">
                  <Files size={13} /> Quotations
                </button>
              )}
              {modOn("invoices") && hasPerm("invoices.read") && (
                <button type="button" onClick={() => navigate("/invoices")} className="btn-ghost text-xs py-1.5 px-2.5">
                  <Receipt size={13} /> Invoices
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ============== ROW 2 ============== */}
      <div className={`fade-up grid grid-cols-1 ${showSales ? "lg:grid-cols-3" : ""} gap-6`}>
        {showSales && <div className="card-flat lg:col-span-2" data-testid="pipeline-funnel">
          <div className="flex items-center justify-between mb-2">
            <div>
              <div className="overline mb-1">PIPELINE / FUNNEL</div>
              <div className="font-display font-bold text-2xl tracking-tighter">Leads by stage</div>
            </div>
            <div className="flex items-center gap-2 overline">
              <ChartBar size={14} className="text-[var(--accent-strong)]" />
              {totalLeads} TOTAL · {wonRate}% WIN
            </div>
          </div>
          <div className="space-y-3 mt-6">
            {totalLeads > 0 && pipeline.map((s, i) => (
              <div key={s.stage} className="flex items-center gap-4 group">
                <div className="w-28 flex items-center gap-2">
                  <span className="font-mono text-[10px] text-[var(--ink-3)]">0{i + 1}</span>
                  <span className="text-xs font-mono tracking-wider uppercase text-[var(--ink-2)] group-hover:text-[var(--ink)] transition">{s.stage}</span>
                </div>
                <div className="flex-1 h-9 bg-[var(--hover)] relative overflow-hidden rounded-md border border-[#EFEDE7]">
                  {s.count > 0 && <div
                    className="h-full transition-all duration-700 ease-out flex items-center px-3"
                    style={{
                      width: `${(s.count / maxFunnel) * 100}%`,
                      background: s.stage === "Won" ? "#1D633E" : s.stage === "Lost" ? "#B22B22" : "#8B7F6A",
                      animation: "width-in 700ms cubic-bezier(0.16, 1, 0.3, 1)",
                    }}
                  >
                    <span className="text-xs font-mono font-semibold text-white whitespace-nowrap">
                      {s.count} {s.count === 1 ? "lead" : "leads"}
                    </span>
                  </div>}
                </div>
                <div className="w-12 text-right font-mono font-semibold tabular-nums">{s.count}</div>
              </div>
            ))}
            {totalLeads === 0 && (
              <p className="text-sm text-[var(--ink-2)] py-4 text-center">No leads yet. Add your first enquiry with "New lead" to see the pipeline here.</p>
            )}
          </div>
        </div>}

        <div className="card-flat card-bordered-accent" data-testid="alerts-panel">
          <div className="flex items-center justify-between mb-4">
            <div className="overline">ALERTS / NOW</div>
            <Lightning size={16} className="text-[var(--danger)]" />
          </div>
          {alerts.length === 0 ? (
            <div className="py-8 text-center">
              <div className="font-display text-3xl tracking-tighter text-[var(--success)] mb-1">⏤</div>
              <p className="text-sm text-[var(--ink-2)]">All clear.<br/>Proceed calmly.</p>
            </div>
          ) : (
            <div className="space-y-3">
              {alerts.map((a, i) => (
                <div
                  key={i}
                  role={a.link ? "link" : undefined}
                  tabIndex={a.link ? 0 : undefined}
                  onClick={a.link ? () => navigate(a.link) : undefined}
                  onKeyDown={a.link ? (e) => { if (e.key === "Enter") navigate(a.link); } : undefined}
                  className={`border-l-2 rounded-r-md pl-3 py-2 hover:bg-[var(--surface-2)] transition ${a.link ? "cursor-pointer" : ""}`}
                  style={{ borderColor: a.level === "high" ? "#B22B22" : "#8B7F6A" }}
                  data-testid={a.link ? "alert-link" : undefined}
                >
                  <div className={`text-[10px] font-mono uppercase tracking-widest ${a.level === "high" ? "text-[var(--danger)]" : "text-[var(--ink-2)]"}`}>{a.level === "high" ? "Needs attention" : "Follow up"}</div>
                  <div className="text-sm font-medium">{a.message}</div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* ============== ROW 3 ============== */}
      {(showTeam || showSales) && <div className={`fade-up grid grid-cols-1 ${showTeam && showSales ? "lg:grid-cols-2" : ""} gap-6`}>
        {showTeam && <div className="card-flat" data-testid="utilization">
          <div className="flex items-center justify-between mb-4">
            <div className="overline">TEAM / UTILIZATION</div>
            <div className="overline">{util.length} {util.length === 1 ? "PERSON" : "PEOPLE"}</div>
          </div>
          {util.length === 0 ? (
            <p className="text-sm text-[var(--ink-2)] py-6">No active tasks assigned.</p>
          ) : (
            <div className="space-y-4">
              {util.map((u, i) => {
                const pct = (u.load / maxUtil) * 100;
                return (
                  <div key={u.name} className="group">
                    <div className="flex items-center justify-between mb-1.5">
                      <div className="flex items-center gap-2">
                        <div className="w-6 h-6 bg-[var(--ink)] text-white flex items-center justify-center text-[10px] font-display font-bold rounded-full">
                          {u.name.slice(0, 1).toUpperCase()}
                        </div>
                        <span className="text-sm font-medium">{u.name}</span>
                      </div>
                      <span className="font-mono text-sm tabular-nums">
                        <span className="font-semibold">{u.load}</span>
                        <span className="text-[var(--ink-3)]"> tasks</span>
                      </span>
                    </div>
                    <div className="h-2 bg-[var(--line-soft)] relative overflow-hidden rounded-full">
                      <div
                        className="h-2 bg-[var(--ink)] group-hover:bg-[var(--accent)] transition-colors rounded-full"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>}

        {showSales && <div className="card-flat" data-testid="sources">
          <div className="flex items-center justify-between mb-4">
            <div className="overline">LEADS / BY SOURCE</div>
            <button onClick={() => navigate("/crm")} className="overline hover:text-[var(--accent-strong)] flex items-center gap-1 transition">
              VIEW PIPELINE <CaretRight size={10} weight="bold" />
            </button>
          </div>
          {sources.length === 0 ? (
            <p className="text-sm text-[var(--ink-2)] py-6">No leads recorded yet.</p>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              {sources.map((s) => (
                <div key={s.source} className="border border-[var(--line)] rounded-lg p-4 hover:border-[var(--ink)] hover:-translate-y-0.5 transition cursor-pointer">
                  <div className="overline">{statusLabel(s.source)}</div>
                  <div className="font-display font-bold text-3xl tracking-tighter mt-1">{s.count}</div>
                  <div className="mt-2 h-0.5 bg-[var(--accent)]" style={{ width: `${Math.min(100, s.count * 25)}%` }} />
                </div>
              ))}
            </div>
          )}
        </div>}
      </div>}
      </>}

    </div>
  );
}

/* ============== KPI Card with sparkline ============== */
function Kpi({ label, value, sub: rawSub, Icon, accent, trend, sparkData, testid, onClick }) {
  const sub = rawSub && String(rawSub) !== String(value) ? rawSub : null;
  const max = sparkData ? Math.max(...sparkData, 1) : 0;
  return (
    <div
      onClick={onClick}
      role={onClick ? "button" : undefined}
      className={`border-r border-b border-[var(--line)] p-6 bg-white hover:bg-[var(--surface-2)] transition relative group ${onClick ? "cursor-pointer" : ""}`}
      data-testid={testid}
    >
      {/* hover left bar */}
      <div className="absolute left-0 top-0 bottom-0 w-[3px] opacity-0 group-hover:opacity-100 transition-opacity" style={{ background: accent || "#0A0A0A" }} />

      <div className="flex items-start justify-between mb-8">
        <div className="overline">{label}</div>
        <Icon size={18} style={{ color: accent || "#5C5C5C" }} weight="duotone" />
      </div>

      <div
        className="font-display font-bold tracking-tighter text-4xl lg:text-5xl"
        style={{ color: accent || "#0A0A0A" }}
      >
        {value}
      </div>

      <div className="mt-2 flex items-center justify-between gap-2">
        <div className="text-xs text-[var(--ink-2)] truncate flex-1">{sub}</div>
        {trend && (
          <div className="font-mono text-[10px] font-semibold tracking-widest" style={{ color: accent || "#5C5C5C" }}>
            {trend}
          </div>
        )}
      </div>

      {/* Mini sparkline */}
      {sparkData && (
        <div className="mt-4 flex items-end gap-[3px] h-8">
          {sparkData.map((v, i) => (
            <div
              key={i}
              className="flex-1 transition-all"
              style={{
                height: `${(v / max) * 100}%`,
                background: i === sparkData.length - 1 ? (accent || "#0A0A0A") : "#E5E5E5",
                minHeight: 2,
              }}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/* ============== Skeleton ============== */
function DashboardSkeleton() {
  return (
    <div className="space-y-10" data-testid="dashboard-loading">
      <div className="grid grid-cols-1 md:grid-cols-4 gap-px bg-[var(--line)]">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="bg-white p-6 space-y-3">
            <div className="skeleton h-3 w-24"></div>
            <div className="skeleton h-12 w-32"></div>
            <div className="skeleton h-8 w-full"></div>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="card-flat lg:col-span-2 space-y-3">
          <div className="skeleton h-4 w-32"></div>
          {Array.from({ length: 6 }).map((_, i) => <div key={i} className="skeleton h-8 w-full"></div>)}
        </div>
        <div className="card-flat space-y-3">
          <div className="skeleton h-4 w-32"></div>
          <div className="skeleton h-20 w-full"></div>
          <div className="skeleton h-20 w-full"></div>
        </div>
      </div>
    </div>
  );
}

function greeting() {
  const h = Number(new Date().toLocaleString("en-IN", { hour: "numeric", hour12: false, timeZone: "Asia/Kolkata" }));
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}
