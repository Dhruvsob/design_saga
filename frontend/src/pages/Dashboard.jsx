import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import api from "../lib/api";
import { errText } from "../lib/errors";
import { useAuth } from "../context/AuthContext";
import GettingStarted from "../components/GettingStarted";
import MyDay from "../components/MyDay";
import ApprovalInbox from "../components/ApprovalInbox";
import { formatDate, statusLabel } from "../lib/format";
import {
  ArrowUpRight, Clock, Briefcase, Lightning, CheckCircle, Warning,
  CaretRight, ChartBar, UsersThree, Kanban, CalendarCheck, Stack, Books, Receipt, Files,
} from "@phosphor-icons/react";

// Owner, 2026-12-01: the main dashboard is the operational summary of the whole
// ERP. It carries no money: revenue, cash and collections are on the Accounting
// overview. Every section is returned only to users who may see it.

const PRIORITY_TONE = { urgent: "#B22B22", critical: "#B22B22", high: "#A86400", medium: "#8B7F6A", low: "#5C5C5C" };

export default function Dashboard() {
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const navigate = useNavigate();
  const { hasPerm, user, currentOrg } = useAuth();
  const enabledModules = currentOrg?.features?.modules || {};
  const modOn = (m) => enabledModules[m] !== false;
  const canStats = hasPerm("dashboard.read");
  // Items this user can decide right now (empty for everyone else).
  const [inbox, setInbox] = useState({ items: [], counts: { total: 0 } });

  const loadInbox = async () => {
    try {
      const { data } = await api.get("/attendance/approval-inbox");
      setInbox(data);
    } catch {
      /* keep the last list; the counts above still show */
    }
  };

  useEffect(() => { if (canStats) loadInbox(); }, [canStats]);   // eslint-disable-line react-hooks/exhaustive-deps

  const load = async () => {
    if (!canStats) { setLoading(false); return; }
    try {
      const { data } = await api.get("/dashboard/stats");
      setStats(data);
      setLoadError("");
    } catch (e) {
      setLoadError(errText(e, "Could not load your dashboard summary. Please try again."));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, [canStats]);   // eslint-disable-line react-hooks/exhaustive-deps

  const k = stats?.kpis || {};
  const sec = stats?.sections || {};
  const tasks = stats?.tasks;
  const projects = stats?.projects;
  const people = stats?.people;
  const approvals = stats?.approvals || [];
  const sales = stats?.sales;
  const alerts = stats?.alerts || [];
  const util = stats?.utilization || [];
  const pulse = stats?.studio_pulse || {};
  const maxUtil = Math.max(...util.map((u) => u.load), 1);
  const maxFunnel = Math.max(...(sales?.pipeline || []).map((p) => p.count), 1);
  const totalLeads = (sales?.pipeline || []).reduce((s, p) => s + p.count, 0);
  const wonRate = totalLeads ? Math.round(((sales.pipeline.find((p) => p.stage === "Won")?.count || 0) / totalLeads) * 100) : 0;
  const firstName = (user?.name || "").trim().split(/\s+/)[0];
  // Sales panels are for the roles that act on leads (as before): leads.create.
  const showSales = hasPerm("leads.create");
  const today = stats?.date ? formatDate(stats.date) : "";

  const kpis = [
    sec.projects && {
      key: "projects", label: "Active projects", value: k.active_projects ?? 0,
      sub: `${k.total_projects ?? 0} in total${projects?.overdue ? ` · ${projects.overdue} past end date` : ""}`,
      Icon: Briefcase, accent: "#8B7F6A", onClick: () => navigate("/projects"),
    },
    sec.tasks && {
      key: "tasks", label: "Open tasks", value: k.open_tasks ?? 0,
      sub: `${k.overdue_tasks ?? 0} overdue · ${tasks?.due_today ?? 0} due today`,
      Icon: Kanban, accent: (k.overdue_tasks ? "#B22B22" : "#5C5C5C"), onClick: () => navigate("/tasks"),
      trend: k.overdue_tasks ? "ACTION" : "ON TRACK",
    },
    sec.people && {
      key: "people", label: "Present today", value: `${k.present_today ?? 0} / ${k.total_people ?? 0}`,
      sub: `${people?.on_leave?.length ?? 0} on leave · ${people?.not_checked_in?.length ?? 0} not checked in`,
      Icon: UsersThree, accent: "#1D633E", onClick: () => navigate("/attendance"),
    },
    (sec.approvals || sec.people) && {
      key: "approvals", label: "Waiting for approval", value: k.waiting_approval ?? 0,
      sub: approvals.length ? approvals.map((a) => `${a.count} ${a.label.toLowerCase()}`).slice(0, 2).join(" · ") : "Nothing waiting",
      Icon: CheckCircle, accent: (k.waiting_approval ? "#A86400" : "#5C5C5C"),
      trend: k.waiting_approval ? "REVIEW" : "CLEAR", onClick: () => navigate("/attendance?tab=leaves"),
    },
  ].filter(Boolean);

  return (
    <div className="space-y-8" data-testid="dashboard-page">
      {/* ============== HERO ============== */}
      <div className="fade-in flex items-end justify-between flex-wrap gap-x-6 gap-y-3 pb-5 border-b border-[var(--line)]">
        <div>
          <div className="text-xs font-medium text-[var(--ink-3)] mb-1.5">{today}</div>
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

      <GettingStarted />
      <MyDay />

      {!canStats ? null : loading ? <DashboardSkeleton /> : loadError && !stats ? (
        <div className="card-flat p-6 flex flex-wrap items-center justify-between gap-3 border-[var(--danger)] bg-[var(--danger-soft)]" role="alert" data-testid="dashboard-error">
          <span className="text-sm text-[var(--danger)]">{loadError}</span>
          <button type="button" className="btn-ghost text-xs" onClick={() => { setLoading(true); load(); }}>Try again</button>
        </div>
      ) : <>

      {/* ============== KPI ROW ============== */}
      {kpis.length > 0 && <div className="fade-up">
        <div className={`grid grid-cols-1 md:grid-cols-2 ${kpis.length >= 4 ? "lg:grid-cols-4" : kpis.length === 3 ? "lg:grid-cols-3" : "lg:grid-cols-2"} border-t border-l border-[var(--line)] kpi-grid`}>
          {kpis.map((c) => (
            <Kpi key={c.key} label={c.label} value={c.value} sub={c.sub} Icon={c.Icon} accent={c.accent}
                 trend={c.trend} onClick={c.onClick} testid={`kpi-${c.key}`} />
          ))}
        </div>
      </div>}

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

      {/* ============== ATTENTION ROW ============== */}
      <div className="fade-up grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="card-flat card-bordered-accent" data-testid="alerts-panel">
          <div className="flex items-center justify-between mb-4">
            <div className="overline">ATTENTION / NOW</div>
            <Lightning size={16} className="text-[var(--danger)]" />
          </div>
          {alerts.length === 0 ? (
            <div className="py-8 text-center">
              <CheckCircle size={28} className="mx-auto mb-2 text-[var(--success)]" />
              <p className="text-sm text-[var(--ink-2)]">Nothing urgent.<br />Proceed calmly.</p>
            </div>
          ) : (
            <div className="space-y-3">
              {alerts.map((a, i) => (
                <div key={i} role={a.link ? "link" : undefined} tabIndex={a.link ? 0 : undefined}
                  onClick={a.link ? () => navigate(a.link) : undefined}
                  onKeyDown={a.link ? (e) => { if (e.key === "Enter") navigate(a.link); } : undefined}
                  className={`border-l-2 rounded-r-md pl-3 py-2 hover:bg-[var(--surface-2)] transition ${a.link ? "cursor-pointer" : ""}`}
                  style={{ borderColor: a.level === "high" ? "#B22B22" : "#8B7F6A" }}
                  data-testid={a.link ? "alert-link" : undefined}>
                  <div className={`text-[10px] font-mono uppercase tracking-widest ${a.level === "high" ? "text-[var(--danger)]" : "text-[var(--ink-2)]"}`}>
                    {a.level === "high" ? "Needs attention" : "Follow up"}
                  </div>
                  <div className="text-sm font-medium">{a.message}</div>
                </div>
              ))}
            </div>
          )}
        </div>

        {sec.people && <div className="card-flat lg:col-span-2" data-testid="team-today">
          <div className="flex items-center justify-between mb-4">
            <div className="overline">TEAM / TODAY</div>
            <button onClick={() => navigate("/attendance")} className="overline hover:text-[var(--accent-strong)] flex items-center gap-1 py-2.5 -my-2.5">
              ATTENDANCE <CaretRight size={10} weight="bold" />
            </button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <PeopleList title="Absent / not checked in" tone="#B22B22" rows={people?.not_checked_in || []}
              empty="Everyone is in or on leave." testid="absent-list" onOpen={() => navigate("/attendance")} />
            <PeopleList title="On leave" tone="#5F5A4B" rows={people?.on_leave || []} empty="No one on leave today."
              showType testid="leave-list" onOpen={() => navigate("/attendance?tab=leaves")} />
            <PeopleList title="Late today" tone="#A86400" rows={people?.late || []} empty="No late check-ins today."
              testid="late-list" onOpen={() => navigate("/attendance")} />
          </div>
          {people?.documents_expiring_count > 0 && (
            <div className="mt-4 border-t border-[var(--line)] pt-3" data-testid="documents-expiring">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-semibold text-[var(--warning)]">Staff documents expired or expiring within 60 days</span>
                <span className="font-display font-bold text-lg tabular-nums">{people.documents_expiring_count}</span>
              </div>
              <ul className="space-y-1.5">
                {people.documents_expiring.map((d) => (
                  <li key={`${d.employee_id}-${d.label}-${d.expires_on}`} className="flex items-center justify-between gap-3 text-sm">
                    <button type="button" onClick={() => navigate(`/employees/${d.employee_id}`)} className="text-left truncate hover:underline min-w-0">
                      {d.employee_name} · {d.label}{d.registration_number ? ` · ${d.registration_number}` : ""}
                    </button>
                    <span className={`text-xs shrink-0 ${d.expired ? "text-[var(--danger)] font-semibold" : "text-[var(--ink-2)]"}`}>
                      {d.expired ? "Expired" : "Expires"} {formatDate(d.expires_on)}
                    </span>
                  </li>
                ))}
              </ul>
              {people.documents_expiring_count > people.documents_expiring.length && (
                <p className="text-xs text-[var(--ink-3)] mt-2">and {people.documents_expiring_count - people.documents_expiring.length} more</p>
              )}
            </div>
          )}
        </div>}
      </div>

      {/* ============== WORK ROW ============== */}
      {(sec.tasks || sec.approvals) && <div className={`fade-up grid grid-cols-1 ${sec.tasks && sec.approvals ? "lg:grid-cols-2" : ""} gap-6`}>
        {sec.tasks && <div className="card-flat" data-testid="pending-tasks">
          <div className="flex items-center justify-between mb-4">
            <div className="overline">PENDING WORK / OVERDUE TASKS · {tasks?.overdue ?? 0}</div>
            <button onClick={() => navigate("/tasks")} className="overline hover:text-[var(--accent-strong)] flex items-center gap-1 py-2.5 -my-2.5">
              TASK BOARD <CaretRight size={10} weight="bold" />
            </button>
          </div>
          {!tasks || tasks.overdue_list.length === 0 ? (
            <div className="text-sm text-[var(--ink-2)] py-6 flex items-center gap-2"><CheckCircle size={16} className="text-[var(--success)]" /> No overdue tasks.</div>
          ) : (
            <ul className="divide-y divide-[var(--line-soft)]">
              {tasks.overdue_list.map((t) => (
                <li key={t.id}>
                  <button type="button" onClick={() => navigate(`/tasks/${t.id}`)}
                    className="w-full flex items-center gap-3 py-2 text-left hover:bg-[var(--surface-2)] px-1">
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ background: PRIORITY_TONE[(t.priority || "medium").toLowerCase()] || "#8B7F6A" }} />
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm font-medium truncate">{t.title}</span>
                      <span className="block text-[11px] text-[var(--ink-3)] truncate">{[t.assignee_name, t.project_name].filter(Boolean).join(" · ") || "Unassigned"}</span>
                    </span>
                    <span className="text-[11px] text-[var(--danger)] font-semibold shrink-0">was due {formatDate(t.due_date)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {tasks?.due_today > 0 && <div className="text-xs text-[var(--ink-2)] mt-3">{tasks.due_today} more {tasks.due_today === 1 ? "task is" : "tasks are"} due today.</div>}
        </div>}

        {sec.approvals && <div className="card-flat" data-testid="approvals-panel">
          <div className="flex items-center justify-between mb-4">
            <div className="overline">WAITING FOR YOU</div>
            <Stack size={16} className="text-[var(--ink-3)]" />
          </div>
          {approvals.length === 0 && inbox.items.length === 0 ? (
            <div className="text-sm text-[var(--ink-2)] py-6 flex items-center gap-2"><CheckCircle size={16} className="text-[var(--success)] shrink-0" /> <span>Nothing waiting for you. Leave requests, late arrivals, site check-ins and corrections appear here for a decision.</span></div>
          ) : (
            <div className="space-y-2">
              {approvals.map((a) => (
                <button key={a.key} type="button" onClick={() => navigate(a.link)} data-testid={`approval-${a.key}`}
                  className="w-full flex items-center justify-between border border-[var(--line)] rounded-md px-3 py-2.5 hover:border-[var(--ink)] transition text-left">
                  <span className="text-sm flex items-center gap-2">
                    {a.key === "leaves" ? <CalendarCheck size={14} /> : a.key === "claims" ? <Clock size={14} /> : <Stack size={14} />}
                    {a.label}
                  </span>
                  <span className="font-display font-bold text-lg tabular-nums">{a.count}</span>
                </button>
              ))}
            </div>
          )}
          {inbox.items.length > 0 && (
            <div className="mt-4 pt-4 border-t border-[var(--line-soft)]" data-testid="dashboard-approve-list">
              <div className="overline mb-1">DECIDE HERE · {inbox.counts.total}</div>
              <ApprovalInbox items={inbox.items} limit={6}
                onDecided={() => { loadInbox(); load(); }} />
              {inbox.counts.total > 6 && (
                <button type="button" onClick={() => navigate("/attendance")}
                  className="-mt-0.5 -mb-2.5 py-2.5 overline hover:text-[var(--accent-strong)]">
                  OPEN ATTENDANCE FOR ALL {inbox.counts.total} →
                </button>
              )}
            </div>
          )}
        </div>}
      </div>}

      {/* ============== PROJECTS & SALES ROW ============== */}
      {(sec.projects || showSales) && <div className={`fade-up grid grid-cols-1 ${sec.projects && showSales ? "lg:grid-cols-2" : ""} gap-6`}>
        {sec.projects && <div className="card-flat" data-testid="projects-summary">
          <div className="flex items-center justify-between mb-4">
            <div className="overline">PROJECTS / BY STAGE · {projects?.active ?? 0} ACTIVE</div>
            <button onClick={() => navigate("/projects")} className="overline hover:text-[var(--accent-strong)] flex items-center gap-1 py-2.5 -my-2.5">
              ALL PROJECTS <CaretRight size={10} weight="bold" />
            </button>
          </div>
          <div className="space-y-2.5">
            {Object.entries(projects?.by_stage || {}).map(([stage, n]) => (
              <div key={stage} className="flex items-center gap-3">
                <span className="w-28 text-xs font-mono uppercase tracking-wider text-[var(--ink-2)] truncate">{stage}</span>
                <div className="flex-1 h-3 bg-[var(--hover)] rounded-full overflow-hidden">
                  <div className="h-3 rounded-full bg-[var(--accent)]" style={{ width: `${(n / Math.max(projects?.active || 1, 1)) * 100}%` }} />
                </div>
                <span className="w-8 text-right font-mono text-sm tabular-nums">{n}</span>
              </div>
            ))}
            {Object.keys(projects?.by_stage || {}).length === 0 && <p className="text-sm text-[var(--ink-2)] py-4">No active projects yet.</p>}
          </div>
          <div className="mt-5">
            <div className="overline mb-2">DUE IN THE NEXT 14 DAYS</div>
            {(projects?.due_soon || []).length === 0 ? (
              <p className="text-sm text-[var(--ink-2)]">No project end dates in the next two weeks.</p>
            ) : (
              <ul className="divide-y divide-[var(--line-soft)]">
                {projects.due_soon.map((p) => (
                  <li key={p.id}>
                    <button type="button" onClick={() => navigate(`/projects/${p.id}`)} className="w-full flex items-center justify-between py-2 text-left hover:bg-[var(--surface-2)] px-1">
                      <span className="text-sm truncate">{p.name}</span>
                      <span className="text-[11px] text-[var(--ink-2)] shrink-0">{formatDate(p.end_date)} · {statusLabel(p.stage)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>}

        {showSales && <div className="card-flat" data-testid="pipeline-funnel">
          <div className="flex items-center justify-between mb-4">
            <div>
              <div className="overline mb-1">SALES / PIPELINE</div>
              <div className="text-sm text-[var(--ink-2)]">{sales?.new_this_week ?? 0} new this week · {sales?.followups_due ?? 0} follow-ups due</div>
            </div>
            <div className="flex items-center gap-2 overline"><ChartBar size={14} className="text-[var(--accent-strong)]" />{totalLeads} TOTAL · {wonRate}% WIN</div>
          </div>
          <div className="space-y-2.5">
            {totalLeads > 0 && (sales?.pipeline || []).map((s) => (
              <div key={s.stage} className="flex items-center gap-3">
                <span className="w-24 text-xs font-mono uppercase tracking-wider text-[var(--ink-2)]">{s.stage}</span>
                <div className="flex-1 h-7 bg-[var(--hover)] relative overflow-hidden rounded-md">
                  {s.count > 0 && <div className="h-full flex items-center px-3"
                    style={{ width: `${(s.count / maxFunnel) * 100}%`, background: s.stage === "Won" ? "#1D633E" : s.stage === "Lost" ? "#B22B22" : "#8B7F6A" }}>
                    <span className="text-xs font-mono font-semibold text-white whitespace-nowrap">{s.count}</span>
                  </div>}
                </div>
              </div>
            ))}
            {totalLeads === 0 && <p className="text-sm text-[var(--ink-2)] py-4 text-center">No leads yet. Add your first enquiry with "New lead".</p>}
          </div>
          {(sales?.followup_list || []).length > 0 && <div className="mt-5">
            <div className="overline mb-2">FOLLOW-UPS DUE</div>
            <ul className="divide-y divide-[var(--line-soft)]">
              {sales.followup_list.map((f) => (
                <li key={f.id}>
                  <button type="button" onClick={() => navigate("/crm")} className="w-full flex items-center justify-between py-2 text-left hover:bg-[var(--surface-2)] px-1">
                    <span className="text-sm truncate">{f.name || "Lead"}</span>
                    <span className="text-[11px] text-[var(--danger)] shrink-0">due {formatDate(f.due)} · {statusLabel(f.stage)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>}
        </div>}
      </div>}

      {/* ============== TEAM ROW ============== */}
      {sec.team && <div className="fade-up grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="card-flat" data-testid="utilization">
          <div className="flex items-center justify-between mb-4">
            <div className="overline">TEAM / WORKLOAD</div>
            <div className="overline">{util.length} {util.length === 1 ? "PERSON" : "PEOPLE"}</div>
          </div>
          {util.length === 0 ? (
            <p className="text-sm text-[var(--ink-2)] py-6">No open tasks assigned.</p>
          ) : (
            <div className="space-y-4">
              {util.map((u) => (
                <div key={u.name}>
                  <div className="flex items-center justify-between mb-1.5">
                    <span className="text-sm font-medium">{u.name}</span>
                    <span className="font-mono text-sm tabular-nums"><span className="font-semibold">{u.load}</span><span className="text-[var(--ink-3)]"> load</span></span>
                  </div>
                  <div className="h-2 bg-[var(--line-soft)] rounded-full overflow-hidden">
                    <div className="h-2 bg-[var(--ink)] rounded-full" style={{ width: `${(u.load / maxUtil) * 100}%` }} />
                  </div>
                </div>
              ))}
            </div>
          )}
          <p className="text-[11px] text-[var(--ink-3)] mt-4">Load counts open tasks, weighted by priority (urgent 3, high 2, medium and low 1).</p>
        </div>
        {showSales && (sales?.sources || []).length > 0 && <div className="card-flat" data-testid="sources">
          <div className="overline mb-4">LEADS / BY SOURCE</div>
          <div className="grid grid-cols-2 gap-3">
            {sales.sources.map((s) => (
              <div key={s.source} className="border border-[var(--line)] rounded-lg p-4">
                <div className="overline">{statusLabel(s.source)}</div>
                <div className="font-display font-bold text-3xl tracking-tighter mt-1">{s.count}</div>
              </div>
            ))}
          </div>
        </div>}
      </div>}

      </>}
    </div>
  );
}

function PeopleList({ title, tone, rows, empty, showType, testid, onOpen }) {
  return (
    <div className="border border-[var(--line)] rounded-md p-3" data-testid={testid}>
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-semibold" style={{ color: tone }}>{title}</span>
        <span className="font-display font-bold text-lg tabular-nums">{rows.length}</span>
      </div>
      {rows.length === 0 ? (
        <p className="text-xs text-[var(--ink-3)]">{empty}</p>
      ) : (
        <ul className="space-y-1.5 max-h-48 overflow-y-auto">
          {rows.map((r) => (
            <li key={r.id}>
              <button type="button" onClick={onOpen} className="w-full text-left text-sm hover:underline truncate">
                {r.name}
                <span className="text-[11px] text-[var(--ink-3)]">{showType && r.leave_type ? ` · ${r.leave_type}` : r.designation ? ` · ${r.designation}` : ""}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/* ============== KPI Card ============== */
function Kpi({ label, value, sub, Icon, accent, trend, testid, onClick }) {
  return (
    <div onClick={onClick} role={onClick ? "button" : undefined} data-testid={testid}
      className={`border-r border-b border-[var(--line)] p-6 bg-white hover:bg-[var(--surface-2)] transition relative group ${onClick ? "cursor-pointer" : ""}`}>
      <div className="absolute left-0 top-0 bottom-0 w-[3px] opacity-0 group-hover:opacity-100 transition-opacity" style={{ background: accent || "#0A0A0A" }} />
      <div className="flex items-start justify-between mb-8">
        <div className="overline">{label}</div>
        <Icon size={18} style={{ color: accent || "#5C5C5C" }} weight="duotone" />
      </div>
      <div className="font-display font-bold tracking-tighter text-4xl lg:text-5xl" style={{ color: accent || "#0A0A0A" }}>{value}</div>
      <div className="mt-2 flex items-center justify-between gap-2">
        <div className="text-xs text-[var(--ink-2)] truncate flex-1">{sub}</div>
        {trend && <div className="font-mono text-[10px] font-semibold tracking-widest" style={{ color: accent || "#5C5C5C" }}>{trend}</div>}
      </div>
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
        </div>
      </div>
    </div>
  );
}

function greeting() {
  const h = Number(new Date().toLocaleString("en-IN", { hour: "numeric", hour12: false, timeZone: "Asia/Kolkata" }));
  return h < 12 ? "Good morning" : h < 17 ? "Good afternoon" : "Good evening";
}
