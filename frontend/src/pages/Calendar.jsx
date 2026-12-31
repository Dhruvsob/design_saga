import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import api from "../lib/api";
import PageHero from "../components/PageHero";
import { useAuth } from "../context/AuthContext";
import { dateForInput, empName, formatDate } from "../lib/format";
import {
  CaretLeft, CaretRight, Plus, X, Trash, MapPin, Clock as ClockIcon,
  Bell, Users, Lock, Globe, HardHat, UserCircle, SpeakerHigh, SpeakerSlash,
  GoogleLogo, ArrowsClockwise, CheckCircle, Copy,
} from "@phosphor-icons/react";
import SearchSelect from "../components/SearchSelect";
import { confirmAction } from "../lib/confirm";

/* ---------- constants ---------- */
const KIND_META = {
  task:             { label: "Tasks",       color: "#625C4D" },
  meeting:          { label: "Meetings",    color: "#1D633E" },
  reminder:         { label: "Reminders",   color: "#8F5B00" },
  milestone:        { label: "Milestones",  color: "#5A4AB8" },
  project_deadline: { label: "Deadlines",   color: "#0A0A0A" },
  invoice_due:      { label: "Invoices",    color: "#B22B22" },
  holiday:          { label: "Holidays",    color: "#2B5299" },
  leave:            { label: "Leaves",      color: "#7F4F00" },
  deadline:         { label: "Deadlines",   color: "#0A0A0A" },
  other:            { label: "Other",       color: "#5C5C5C" },
};
const kindColor = (k) => (KIND_META[k] || KIND_META.other).color;
// Feed items of kind "deadline" share the Deadlines chip.
const kindKey = (k) => (k === "deadline" ? "project_deadline" : k);
const LEGEND_KINDS = Object.keys(KIND_META).filter((k) => k !== "deadline" && k !== "other");

const MONTHS = ["January","February","March","April","May","June","July","August","September","October","November","December"];
const WEEKDAYS = ["Mon","Tue","Wed","Thu","Fri","Sat","Sun"];

/* Local YYYY-MM-DD (never use toISOString — TZ shifts the day) */
const ymd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const istTodayDate = () => {
  const [year, month, day] = dateForInput(new Date()).split("-").map(Number);
  return new Date(year, month - 1, day);
};
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const mondayOf = (d) => { const x = new Date(d); const wd = (x.getDay() + 6) % 7; return addDays(x, -wd); };
const fmtNice = (s) => {
  if (!s) return "";
  const [y, m, dd] = s.split("-").map(Number);
  return new Date(y, m - 1, dd).toLocaleDateString("en-IN", { weekday: "short", day: "numeric", month: "short" });
};

export default function CalendarPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { user, hasPerm } = useAuth();
  const canAddEvent = hasPerm("calendar.read");   // the server lets calendar readers add their own events
  const [view, setView] = useState("month");            // month | week | agenda
  const [cursor, setCursor] = useState(istTodayDate);
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [onlyKinds, setOnlyKinds] = useState([]);      // legend filter: [] = every kind
  const [scope, setScope] = useState("all");             // all | studio | project
  const [projectFilter, setProjectFilter] = useState("");
  const [selectedDay, setSelectedDay] = useState(null); // YYYY-MM-DD
  const [modal, setModal] = useState(null);             // null | {mode:"create"|"edit", data}
  const [google, setGoogle] = useState(null);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [ics, setIcs] = useState(null);
  const [icsBusy, setIcsBusy] = useState(false);
  const [icsUrl, setIcsUrl] = useState(null);
  const [soundOn, setSoundOn] = useState(() => {
    try { return (localStorage.getItem("cal_reminder_sound") ?? "on") !== "off"; } catch { return true; }
  });
  const toggleSound = () => {
    setSoundOn((prev) => {
      const next = !prev;
      try { localStorage.setItem("cal_reminder_sound", next ? "on" : "off"); } catch { /* ignore */ }
      toast.message(next ? "Reminder sound on" : "Reminder sound muted");
      return next;
    });
  };

  /* ---- visible range for the current view ---- */
  const range = useMemo(() => {
    if (view === "week") {
      const start = mondayOf(cursor);
      return { start, end: addDays(start, 6) };
    }
    if (view === "agenda") {
      return { start: new Date(cursor), end: addDays(cursor, 29) };
    }
    // month grid — Monday-start, 6 rows
    const first = new Date(cursor.getFullYear(), cursor.getMonth(), 1);
    const gridStart = mondayOf(first);
    return { start: gridStart, end: addDays(gridStart, 41) };
  }, [view, cursor]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.get(`/calendar/feed?start=${ymd(range.start)}&end=${ymd(range.end)}`);
      setItems(data.items || []);
    } catch {
      toast.error("Could not load the calendar feed");
    } finally { setLoading(false); }
  }, [range.start, range.end]);
  useEffect(() => { load(); }, [load]);

  const loadGoogle = useCallback(async () => {
    try {
      const { data } = await api.get("/calendar/google/status");
      setGoogle(data);
    } catch { setGoogle(null); }
  }, []);
  useEffect(() => { loadGoogle(); }, [loadGoogle]);
  const loadIcs = useCallback(async () => {
    try {
      const { data } = await api.get("/calendar/ics/token");
      setIcs(data);
    } catch { setIcs(null); }
  }, []);
  useEffect(() => { loadIcs(); }, [loadIcs]);
  const createIcs = async () => {
    if (ics?.enabled && !await confirmAction("Create a new calendar link? Your previous phone/watch link will stop updating until you re-subscribe.")) return;
    setIcsBusy(true);
    try {
      const { data } = await api.post("/calendar/ics/token");
      setIcs({ enabled: true, created_at: data.created_at, email: ics?.email });
      setIcsUrl({ url: data.url, webcal: data.webcal_url });
      toast.success("Personal calendar subscription link ready — copy it or open in Calendar.");
    } catch (ex) {
      toast.error(ex?.response?.data?.detail || "Could not create calendar link");
    } finally { setIcsBusy(false); }
  };
  const revokeIcs = async () => {
    if (!await confirmAction("Revoke your personal phone/watch calendar link? Subscribed devices will stop receiving updates.")) return;
    setIcsBusy(true);
    try {
      await api.delete("/calendar/ics/token");
      setIcs({ enabled: false, created_at: null, email: ics?.email });
      setIcsUrl(null);
      toast.success("Calendar link revoked");
    } catch (ex) {
      toast.error(ex?.response?.data?.detail || "Could not revoke calendar link");
    } finally { setIcsBusy(false); }
  };
  const copyIcs = async () => {
    if (!icsUrl?.url) return;
    try {
      await navigator.clipboard.writeText(icsUrl.url);
      toast.success("Subscription link copied");
    } catch { toast.error("Could not copy automatically — select and copy the link manually."); }
  };
  useEffect(() => {
    const outcome = searchParams.get("google");
    if (!outcome) return;
    if (outcome === "connected") toast.success("Google Calendar connected");
    else if (outcome === "access_denied") toast.error("Google blocked access — your email may not be added as a test user in Google Cloud Console. Ask your admin to publish the OAuth app or add your email as a test user.");
    else if (outcome === "account_in_use") toast.error("That Google account belongs to another ERP user. Each employee must connect their own Google account.");
    else if (outcome === "redirect_uri_mismatch") toast.error("OAuth redirect URI mismatch — the callback URL registered in Google Cloud Console does not match the server. Contact your admin.");
    else if (outcome === "invalid_state") toast.error("Google connection expired. Please try again.");
    else toast.error("Google Calendar could not be connected. Please try again.");
    const next = new URLSearchParams(searchParams);
    next.delete("google");
    setSearchParams(next, { replace: true });
    loadGoogle();
  }, [searchParams, setSearchParams, loadGoogle]);

  const connectGoogle = async () => {
    setGoogleBusy(true);
    try {
      const { data } = await api.post("/calendar/google/connect");
      window.location.assign(data.authorization_url);
    } catch (ex) {
      toast.error(ex?.response?.data?.detail || "Could not start Google connection");
      setGoogleBusy(false);
    }
  };
  const syncGoogle = async () => {
    setGoogleBusy(true);
    try {
      const { data } = await api.post("/calendar/google/sync");
      toast.success(`${data.synced || 0} calendar item(s) synced`);
      await loadGoogle();
    } catch (ex) {
      toast.error(ex?.response?.data?.detail || "Google Calendar sync failed");
    } finally { setGoogleBusy(false); }
  };
  const disconnectGoogle = async () => {
    if (!await confirmAction("Disconnect Google Calendar? Existing Google events will remain.")) return;
    setGoogleBusy(true);
    try {
      await api.delete("/calendar/google/connection");
      toast.success("Google Calendar disconnected");
      await loadGoogle();
    } catch (ex) {
      toast.error(ex?.response?.data?.detail || "Could not disconnect Google Calendar");
    } finally { setGoogleBusy(false); }
  };
  const googleNeedsReconnect = google?.status === "reconnect_required";

  const scoped = useMemo(() => items.filter((i) => {
    const sc = i.scope || (i.project_id ? "project" : "studio");
    if (scope !== "all" && sc !== scope) return false;
    if (projectFilter && i.project_id !== projectFilter) return false;
    return true;
  }), [items, scope, projectFilter]);
  const visible = useMemo(
    () => (onlyKinds.length ? scoped.filter((i) => onlyKinds.includes(kindKey(i.kind))) : scoped),
    [scoped, onlyKinds],
  );
  const kindCounts = useMemo(() => {
    const m = {};
    for (const i of scoped) m[kindKey(i.kind)] = (m[kindKey(i.kind)] || 0) + 1;
    return m;
  }, [scoped]);
  const toggleKind = (k) => setOnlyKinds((cur) => (cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k]));
  const scopeCounts = useMemo(() => ({
    all: items.length,
    studio: items.filter((i) => (i.scope || (i.project_id ? "project" : "studio")) === "studio").length,
    project: items.filter((i) => (i.scope || (i.project_id ? "project" : "studio")) === "project").length,
  }), [items]);
  const projectOptions = useMemo(() => {
    const m = new Map();
    items.forEach((i) => { if (i.project_id) m.set(i.project_id, i.project_name || "Project"); });
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [items]);
  const byDate = useMemo(() => {
    const m = {};
    for (const it of visible) {
      if (!it.date) continue;
      (m[it.date] = m[it.date] || []).push(it);
    }
    return m;
  }, [visible]);

  /* ---- navigation ---- */
  const go = (dir) => {
    const x = new Date(cursor);
    if (view === "month") {
      // Normalise to the 1st before shifting months — otherwise e.g.
      // Aug 31 + 1 month rolls over to Oct 1 (Sep 31 doesn't exist).
      x.setDate(1);
      x.setMonth(x.getMonth() + dir);
    }
    else if (view === "week") x.setDate(x.getDate() + dir * 7);
    else x.setDate(x.getDate() + dir * 30);
    setCursor(x);
    setSelectedDay(null);
  };
  const goToday = () => { setCursor(istTodayDate()); setSelectedDay(null); };

  const headerLabel = view === "month"
    ? `${MONTHS[cursor.getMonth()]} ${cursor.getFullYear()}`
    : view === "week"
      ? `${fmtNice(ymd(mondayOf(cursor)))} → ${fmtNice(ymd(addDays(mondayOf(cursor), 6)))}`
      : `${fmtNice(ymd(cursor))} → ${fmtNice(ymd(addDays(cursor, 29)))}`;

  /* ---- item interaction ---- */
  const openItem = (it) => {
    if (it.event) {
      setModal({ mode: "edit", data: { ...it.event } });
    } else if (it.link) {
      navigate(it.link);
    }
  };

  const todayStr = dateForInput(new Date());

  return (
    <div className="space-y-6" data-testid="calendar-page">
      <PageHero
        eyebrow="STUDIO / CALENDAR"
        title="Calendar"
        kicker="Studio events (meetings, office, holidays) and project work (tasks, deadlines, site visits) in one calendar."
      >
        {canAddEvent && <button className="btn-primary" onClick={() => setModal({ mode: "create", data: { kind: "meeting", date: selectedDay || todayStr, project_id: scope !== "studio" ? projectFilter : "" } })}
                data-testid="new-event-btn">
          <Plus size={14} /> New event
        </button>}
      </PageHero>

      {google?.can_manage && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-y border-[var(--line)] py-3" data-testid="google-calendar-status">
          <div className={`flex min-w-0 gap-3 ${googleNeedsReconnect ? "items-start" : "items-center"}`}>
            <GoogleLogo size={22} weight="bold" aria-hidden="true" className={`shrink-0 ${google.connected ? "text-[var(--success)]" : "text-[var(--ink-2)]"}`} />
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-sm font-medium">
                Google Calendar
                {google.connected && <CheckCircle size={14} weight="fill" className="text-[var(--success)]" />}
                {googleNeedsReconnect && <span className="status-chip chip-pending" data-testid="google-calendar-paused">Paused</span>}
              </div>
              {googleNeedsReconnect ? (
                <div className="max-w-2xl space-y-1 text-xs text-[var(--ink-2)]" data-testid="google-calendar-reconnect-help">
                  <p>
                    <span className="font-medium text-[var(--ink)] break-all">{google.email || "Your Google account"}</span>
                    {" "}needs reconnecting. Google stopped accepting its authorization
                    {google.paused_since ? ` on ${formatDate(google.paused_since)}` : ""}, so new and changed
                    ERP items are not reaching your Google Calendar. Your ERP data is safe; reconnecting
                    sends everything that changed meanwhile.
                  </p>
                  {google.testing_limit_likely && (
                    <p className="text-[var(--warning)]">
                      Google ended it {Math.round(google.authorization_days)} days after it was granted. Google does
                      this every 7 days while the studio&apos;s Google sign-in app is in Testing mode. Ask your
                      administrator to publish the app in Google Cloud Console so it stops expiring.
                    </p>
                  )}
                </div>
              ) : (
                <>
                  <div className="truncate text-xs text-[var(--ink-2)]">
                    {google.connected
                      ? `${google.email || "Connected"}${google.pending ? ` · ${google.pending} pending` : ""}`
                      : google.configured ? "Personal connection: use your own Google account. Only your own, assigned, or explicitly shared items sync." : "OAuth setup is required on the server"}
                  </div>
                  {google.last_error && <div className="text-xs text-[var(--warning)]">{google.last_error}</div>}
                </>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2">
            {googleNeedsReconnect && (
              <button type="button" className="btn-ghost text-xs text-[var(--danger)]" onClick={disconnectGoogle} disabled={googleBusy} data-testid="google-calendar-disconnect">
                Disconnect
              </button>
            )}
            {google.connected ? (
              <>
                <button type="button" className="btn-ghost text-xs" onClick={syncGoogle} disabled={googleBusy} data-testid="google-calendar-sync">
                  <ArrowsClockwise size={14} className={googleBusy ? "animate-spin" : ""} /> Sync now
                </button>
                <button type="button" className="btn-ghost text-xs text-[var(--danger)]" onClick={disconnectGoogle} disabled={googleBusy} data-testid="google-calendar-disconnect">
                  Disconnect
                </button>
              </>
            ) : (
              <button type="button" className="btn-primary text-xs" onClick={connectGoogle}
                      disabled={googleBusy || !google.configured} data-testid="google-calendar-connect">
                <GoogleLogo size={14} weight="bold" />
                {googleNeedsReconnect ? "Reconnect Google" : "Connect Google"}
              </button>
            )}
          </div>
        </div>
      )}

      {ics && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] pb-3 text-xs" data-testid="ics-calendar-status">
          <div className="flex items-start gap-3 min-w-0">
            <Bell size={18} className="shrink-0 text-[var(--accent-strong)] mt-0.5" aria-hidden="true" />
            <div className="min-w-0">
              <div className="font-medium text-sm text-[var(--ink)]">
                Personal Phone &amp; Watch Reminders (.ics)
              </div>
              <div className="text-[var(--ink-2)]">
                Works on iPhone, Apple Watch, Android, Outlook &amp; Google Calendar for <b>{ics.email || user?.email || "your login"}</b> — even without Google OAuth. Each team member gets their own private link.
              </div>
              {icsUrl?.url && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <input readOnly aria-label="Personal calendar subscription link" value={icsUrl.url}
                    className="input-flat font-mono text-[11px] w-full sm:w-[380px]" data-testid="ics-feed-url" />
                  <button type="button" onClick={copyIcs} className="btn-ghost text-xs" data-testid="ics-copy-btn">
                    <Copy size={12} /> Copy
                  </button>
                  <a href={icsUrl.webcal} className="btn-ghost text-xs" data-testid="ics-open-btn">
                    Open in Calendar
                  </a>
                </div>
              )}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={createIcs} disabled={icsBusy} className="btn-ghost text-xs" data-testid="ics-generate-btn">
              {ics.enabled ? "Rotate link" : "Get phone/watch link"}
            </button>
            {ics.enabled && (
              <button type="button" onClick={revokeIcs} disabled={icsBusy} className="btn-ghost text-xs text-[var(--danger)]" data-testid="ics-revoke-btn">
                Revoke
              </button>
            )}
          </div>
        </div>
      )}

      {/* Studio / Project scope */}
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-[var(--line)]" data-testid="calendar-scope">
        <div className="flex items-end gap-6" role="tablist" aria-label="Calendar scope">
          {[["all", "All"], ["studio", "Studio"], ["project", "Projects"]].map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={scope === id}
                    onClick={() => { setScope(id); if (id === "studio") setProjectFilter(""); }}
                    className={`relative pb-2.5 font-display text-xl transition-colors ${scope === id ? "text-[var(--ink)]" : "text-[var(--ink-3)] hover:text-[var(--ink-2)]"}`}
                    data-testid={`scope-${id}`}>
              {label}
              <span className="ml-1.5 align-middle text-xs font-sans text-[var(--ink-3)] tabular">{scopeCounts[id]}</span>
              {scope === id && <span className="absolute left-0 right-0 -bottom-px h-[2px] bg-[var(--accent)] rounded-full" />}
            </button>
          ))}
        </div>
        {scope !== "studio" && (
          <select aria-label="Filter by project" className="input-flat !w-auto mb-2 min-w-[200px]" value={projectFilter}
                  onChange={(e) => setProjectFilter(e.target.value)} data-testid="calendar-project-filter">
            <option value="">All projects</option>
            {projectOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        )}
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-3 justify-between">
        <div className="flex items-center gap-2">
          <button onClick={() => go(-1)} className="btn-ghost px-2" aria-label="Previous" data-testid="cal-prev"><CaretLeft size={16} /></button>
          <button onClick={goToday} className="btn-ghost text-xs font-mono uppercase" data-testid="cal-today">Today</button>
          <button onClick={() => go(1)} className="btn-ghost px-2" aria-label="Next" data-testid="cal-next"><CaretRight size={16} /></button>
          <div className="font-display font-bold text-lg ml-2" data-testid="cal-header-label">{headerLabel}</div>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={toggleSound} aria-label="Reminder sound" aria-pressed={soundOn} className="btn-ghost px-2"
                  title={soundOn ? "Reminder sound on — click to mute" : "Reminder sound muted — click to enable"}
                  data-testid="cal-sound-toggle">
            {soundOn ? <SpeakerHigh size={16} /> : <SpeakerSlash size={16} className="text-[var(--ink-3)]" />}
          </button>
          <div className="flex items-center gap-1 border border-[var(--line)] rounded-md overflow-hidden">
            {["month", "week", "agenda"].map((v) => (
              <button key={v} onClick={() => setView(v)}
                className={`px-3 py-1.5 text-xs font-mono uppercase tracking-wider ${view === v ? "bg-[var(--ink)] text-white" : "text-[var(--ink-2)] hover:text-[var(--ink)]"}`}
                data-testid={`view-${v}`}>{v}</button>
            ))}
          </div>
        </div>
      </div>

      {/* Legend = filter: pick one or more kinds to see only those; "All" shows everything */}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Show on calendar" data-testid="kind-filters">
        <button type="button" onClick={() => setOnlyKinds([])} aria-pressed={onlyKinds.length === 0}
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition ${onlyKinds.length === 0
            ? "border-[var(--ink)] bg-[var(--ink)] text-white" : "border-[var(--line)] text-[var(--ink-2)] hover:border-[var(--ink-3)]"}`}
          data-testid="filter-all">
          All <span className="tabular opacity-70">{scoped.length}</span>
        </button>
        {LEGEND_KINDS.map((k) => {
          const meta = KIND_META[k];
          const on = onlyKinds.includes(k);
          const dimmed = onlyKinds.length > 0 && !on;
          const n = kindCounts[k] || 0;
          return (
            <button key={k} type="button" onClick={() => toggleKind(k)} aria-pressed={on}
              title={on ? `Showing ${meta.label.toLowerCase()} — click to remove` : `Show only ${meta.label.toLowerCase()}`}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-semibold border transition ${dimmed
                ? "border-[var(--line)] text-[var(--ink-3)] bg-white hover:text-[var(--ink-2)]"
                : on ? "shadow-[inset_0_0_0_1px_currentColor]" : "border-transparent"}`}
              style={dimmed ? {} : { background: `${meta.color}${on ? "22" : "14"}`, color: meta.color, borderColor: on ? meta.color : "transparent" }}
              data-testid={`filter-${k}`}>
              <span className="w-2 h-2 rounded-full" style={{ background: dimmed ? "#C9C9C9" : meta.color }} />
              {meta.label}
              <span className="tabular opacity-70" data-testid={`filter-count-${k}`}>{n}</span>
            </button>
          );
        })}
        {onlyKinds.length > 0 && (
          <span className="text-[11px] text-[var(--ink-3)]" data-testid="kind-filter-note">
            Showing {visible.length} of {scoped.length}
          </span>
        )}
      </div>

      {loading && <div className="skeleton h-96 w-full" data-testid="calendar-loading" />}

      {/* ============ MONTH ============ */}
      {!loading && view === "month" && (
        <div data-testid="month-grid">
          <div className="grid grid-cols-7 border-l border-t border-[var(--line)]">
            {WEEKDAYS.map((d) => (
              <div key={d} className="bg-[var(--surface-2)] border-r border-b border-[var(--line)] p-1.5 text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)] text-center">{d}</div>
            ))}
            {Array.from({ length: 42 }).map((_, i) => {
              const d = addDays(range.start, i);
              const ds = ymd(d);
              const inMonth = d.getMonth() === cursor.getMonth();
              const dayItems = byDate[ds] || [];
              const isToday = ds === todayStr;
              return (
                <button key={ds} onClick={() => setSelectedDay(selectedDay === ds ? null : ds)}
                  className={`min-h-[92px] flex flex-col justify-start items-stretch border-r border-b border-[var(--line)] p-1 text-left transition hover:bg-[var(--hover)] ${inMonth ? "bg-white" : "bg-[var(--surface-2)]"} ${selectedDay === ds ? "ring-2 ring-inset ring-[var(--accent)]" : ""}`}
                  data-testid={`day-${ds}`}>
                  <div className={`text-[11px] font-mono mb-1 w-6 h-6 flex items-center justify-center ${isToday ? "bg-[var(--accent-strong)] text-white rounded-full" : inMonth ? "text-[var(--ink)]" : "text-[var(--ink-3)]"}`}>
                    {d.getDate()}
                  </div>
                  <div className="space-y-0.5">
                    {dayItems.slice(0, 3).map((it) => (
                      <div key={it.id} className="truncate text-[10px] leading-4 px-1 rounded-sm"
                           style={{ background: `${kindColor(it.kind)}14`, color: kindColor(it.kind) }}>
                        {it.time ? `${it.time} · ` : ""}{it.title}
                      </div>
                    ))}
                    {dayItems.length > 3 && (
                      <div className="text-[10px] text-[var(--ink-2)] px-1">+{dayItems.length - 3} more</div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Selected day detail */}
          {selectedDay && (
            <div className="card-flat mt-4" data-testid="selected-day-panel">
              <div className="flex items-center justify-between mb-3">
                <div className="overline">{fmtNice(selectedDay).toUpperCase()} · {(byDate[selectedDay] || []).length} items</div>
                <div className="flex items-center gap-2">
                  {canAddEvent && <button className="btn-ghost text-xs" onClick={() => setModal({ mode: "create", data: { kind: "meeting", date: selectedDay } })}
                          data-testid="day-add-event"><Plus size={12} /> Add event</button>}
                  <button className="btn-ghost text-xs" onClick={() => setSelectedDay(null)} aria-label="Close day details"><X size={12} /></button>
                </div>
              </div>
              {(byDate[selectedDay] || []).length === 0 && (
                <div className="text-sm text-[var(--ink-3)] py-4 text-center">Nothing scheduled on this day.</div>
              )}
              <div className="space-y-1.5">
                {(byDate[selectedDay] || []).map((it) => <AgendaRow key={it.id} it={it} onOpen={openItem} />)}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ============ WEEK ============ */}
      {!loading && view === "week" && (
        <div className="grid grid-cols-1 md:grid-cols-7 border-l border-t border-[var(--line)]" data-testid="week-grid">
          {Array.from({ length: 7 }).map((_, i) => {
            const d = addDays(range.start, i);
            const ds = ymd(d);
            const dayItems = byDate[ds] || [];
            const isToday = ds === todayStr;
            return (
              <div key={ds} className="border-r border-b border-[var(--line)] bg-white min-h-[160px]">
                <div className={`p-2 border-b border-[var(--line-soft)] flex items-center justify-between ${isToday ? "bg-[var(--hover)]" : "bg-[var(--surface-2)]"}`}>
                  <span className="text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">{WEEKDAYS[i]}</span>
                  <span className={`text-xs font-mono ${isToday ? "text-[var(--accent-strong)] font-bold" : ""}`}>{d.getDate()}</span>
                </div>
                <div className="p-1.5 space-y-1">
                  {dayItems.map((it) => (
                    <button key={it.id} onClick={() => openItem(it)}
                      className="w-full text-left text-[11px] leading-4 px-1.5 py-1 rounded-sm hover:opacity-80"
                      style={{ background: `${kindColor(it.kind)}14`, color: kindColor(it.kind) }}
                      data-testid={`week-item-${it.id}`}>
                      {it.time && <span className="font-mono">{it.time} · </span>}{it.title}
                    </button>
                  ))}
                  {dayItems.length === 0 && <div className="text-[10px] text-[#D5D5D5] px-1 py-2">—</div>}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* ============ AGENDA ============ */}
      {!loading && view === "agenda" && (
        <div className="space-y-4" data-testid="agenda-list">
          {Object.keys(byDate).sort().map((ds) => (
            <div key={ds}>
              <div className={`overline mb-1.5 ${ds === todayStr ? "text-[var(--accent-strong)]" : ""}`}>
                {fmtNice(ds).toUpperCase()}{ds === todayStr ? " · TODAY" : ""}
              </div>
              <div className="space-y-1.5">
                {byDate[ds].map((it) => <AgendaRow key={it.id} it={it} onOpen={openItem} />)}
              </div>
            </div>
          ))}
          {visible.length === 0 && (
            <div className="card-flat text-center py-14 text-[var(--ink-3)]" data-testid="agenda-empty">
              Nothing scheduled in the next 30 days.
              <div className="mt-3">
                <button className="btn-primary" onClick={() => setModal({ mode: "create", data: { kind: "meeting", date: todayStr } })}>
                  <Plus size={13} /> Schedule something
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {modal && (
        <EventModal
          mode={modal.mode}
          initial={modal.data}
          me={user}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); load(); }}
        />
      )}
    </div>
  );
}

/* ---------- agenda row ---------- */
function AgendaRow({ it, onOpen }) {
  const c = kindColor(it.kind);
  return (
    <button onClick={() => onOpen(it)}
      className="w-full card-flat !py-2.5 flex items-center gap-3 text-left hover:border-[var(--ink)] transition"
      data-testid={`agenda-item-${it.id}`}>
      <span className="w-1 self-stretch rounded-full" style={{ background: c }} />
      <div className="flex-1 min-w-0">
        <div className="text-sm font-semibold truncate">{it.title}</div>
        {(it.subtitle || it.meta?.status) && (
          <div className="text-xs text-[var(--ink-2)] truncate">
            {[it.subtitle, it.meta?.status, it.meta?.priority].filter(Boolean).join(" · ")}
          </div>
        )}
      </div>
      {it.time && <span className="text-xs font-mono text-[var(--ink-2)] flex items-center gap-1"><ClockIcon size={12} />{it.time}</span>}
      <span className="text-[10px] font-mono uppercase tracking-wider px-2 py-0.5"
            style={{ background: `${c}14`, color: c }}>
        {(KIND_META[it.kind] || KIND_META.other).label.replace(/s$/, "")}
      </span>
    </button>
  );
}

/* ---------- create / edit event modal ---------- */
const REMINDER_OPTS = [
  { v: "none", l: "No reminder" },
  { v: "0", l: "At start time" },
  { v: "5", l: "5 min before" },
  { v: "15", l: "15 min before" },
  { v: "30", l: "30 min before" },
  { v: "60", l: "1 hour before" },
  { v: "1440", l: "1 day before" },
];

function EventModal({ mode, initial, me, onClose, onSaved }) {
  const isEdit = mode === "edit";
  const [f, setF] = useState({
    title: initial?.title || "",
    kind: initial?.kind || "meeting",
    date: initial?.date || "",
    start_time: initial?.start_time || "",
    end_time: initial?.end_time || "",
    location: initial?.location || "",
    notes: initial?.notes || "",
    visibility: initial?.visibility || "private",
    reminder_minutes: initial?.reminder_minutes ?? null,
    employee_ids: initial?.employee_ids || [],
    vendor_id: initial?.vendor_id || "",
    client_id: initial?.client_id || "",
    project_id: initial?.project_id || "",
  });
  const [opts, setOpts] = useState({ employees: [], vendors: [], clients: [], projects: [] });
  const [busy, setBusy] = useState(false);
  const [empQuery, setEmpQuery] = useState("");
  const canDelete = isEdit && (initial?.created_by === me?.user_id || me?.role === "Admin" || me?.is_super_admin);

  useEffect(() => {
    let alive = true;
    (async () => {
      const grab = async (url) => { try { const { data } = await api.get(url); return Array.isArray(data) ? data : []; } catch { return []; } };
      const [emps, vends, clis, projs] = await Promise.all([grab("/employees"), grab("/vendors"), grab("/clients"), grab("/projects")]);
      if (alive) setOpts({ employees: emps, vendors: vends, clients: clis, projects: projs });
    })();
    return () => { alive = false; };
  }, []);

  const toggleEmp = (id) =>
    setF((s) => ({ ...s, employee_ids: s.employee_ids.includes(id) ? s.employee_ids.filter((x) => x !== id) : [...s.employee_ids, id] }));

  const filteredEmps = opts.employees.filter((e) =>
    empName(e).toLowerCase().includes(empQuery.trim().toLowerCase()));
  const canAssign = opts.employees.length > 0 || opts.vendors.length > 0 || opts.clients.length > 0;

  const save = async (e) => {
    e.preventDefault();
    if (!f.title.trim() || !f.date) { toast.error("Title and date are required"); return; }
    setBusy(true);
    try {
      const payload = {
        ...f,
        vendor_id: f.vendor_id || null,
        client_id: f.client_id || null,
        project_id: f.project_id || null,
      };
      if (isEdit) {
        await api.patch(`/calendar/events/${initial.id}`, payload);
        toast.success("Event updated");
      } else {
        await api.post("/calendar/events", payload);
        toast.success("Event added to the calendar");
      }
      onSaved();
    } catch (ex) {
      const d = ex?.response?.data?.detail;
      toast.error(typeof d === "string" ? d : "Could not save the event");
    } finally { setBusy(false); }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await api.delete(`/calendar/events/${initial.id}`);
      toast.success("Event deleted");
      onSaved();
    } catch {
      toast.error("Could not delete this event");
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-[200] flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-black/40 backdrop-blur-sm" onClick={onClose} />
      <form onSubmit={save} className="relative bg-white border border-[var(--line)] w-full max-w-lg p-6 space-y-4 shadow-xl max-h-[92vh] overflow-y-auto"
            data-testid="event-modal">
        <div className="flex items-center justify-between">
          <div className="overline">{isEdit ? "EDIT EVENT" : "NEW EVENT"}</div>
          <button type="button" onClick={onClose} aria-label="Close" className="btn-ghost px-1" data-testid="event-modal-close"><X size={16} /></button>
        </div>

        <div className="flex gap-2">
          {[["meeting", "Meeting"], ["reminder", "Reminder"], ["other", "Other"]].map(([k, l]) => (
            <button type="button" key={k} onClick={() => setF({ ...f, kind: k })}
              className={`px-3 py-1.5 text-xs font-mono uppercase tracking-wider border ${f.kind === k ? "bg-[var(--ink)] text-white border-[var(--ink)]" : "border-[var(--line)] text-[var(--ink-2)]"}`}
              data-testid={`event-kind-${k}`}>{l}</button>
          ))}
        </div>

        <input className="input-flat w-full" placeholder="Title — e.g. Client design review"
               value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })}
               data-testid="event-title-input" autoFocus />

        <div className="grid grid-cols-3 gap-2">
          <div className="col-span-1">
            <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">Date</label>
            <input type="date" aria-label="Date" required className="input-flat w-full" value={f.date}
                   onChange={(e) => setF({ ...f, date: e.target.value })} data-testid="event-date-input" />
          </div>
          <div>
            <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">Start</label>
            <input type="time" aria-label="Start time" className="input-flat w-full" value={f.start_time}
                   onChange={(e) => setF({ ...f, start_time: e.target.value })} data-testid="event-start-input" />
          </div>
          <div>
            <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">End</label>
            <input type="time" aria-label="End time" className="input-flat w-full" value={f.end_time}
                   onChange={(e) => setF({ ...f, end_time: e.target.value })} />
          </div>
        </div>

        {/* Studio or project */}
        <div>
          <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">Project (leave empty for a studio event)</label>
          <select aria-label="Project" className="input-flat w-full" value={f.project_id}
                  onChange={(e) => setF({ ...f, project_id: e.target.value })} data-testid="event-project-select">
            <option value="">Studio event (not linked to a project)</option>
            {opts.projects.map((pr) => <option key={pr.id} value={pr.id}>{pr.name}</option>)}
          </select>
        </div>

        {/* Reminder */}
        <div>
          <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1 flex items-center gap-1.5">
            <Bell size={12} /> Reminder
          </label>
          <select aria-label="Null"
            className="input-flat w-full"
            value={f.reminder_minutes === null || f.reminder_minutes === undefined ? "none" : String(f.reminder_minutes)}
            onChange={(e) => setF({ ...f, reminder_minutes: e.target.value === "none" ? null : Number(e.target.value) })}
            data-testid="event-reminder-select"
          >
            {REMINDER_OPTS.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}
          </select>
          {f.reminder_minutes !== null && !f.start_time && (
            <p className="text-[10px] text-[var(--warning)] mt-1">Set a start time so the reminder can fire.</p>
          )}
        </div>

        {/* Visibility / privacy */}
        <div>
          <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">Visibility</label>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setF({ ...f, visibility: "private" })}
              className={`flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs border transition ${f.visibility === "private" ? "bg-[var(--ink)] text-white border-[var(--ink)]" : "border-[var(--line)] text-[var(--ink-2)] hover:border-[var(--ink)]"}`}
              data-testid="event-visibility-private">
              <Lock size={13} /> Private
            </button>
            <button type="button" onClick={() => setF({ ...f, visibility: "org" })}
              className={`flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs border transition ${f.visibility === "org" ? "bg-[var(--success)] text-white border-[var(--success)]" : "border-[var(--line)] text-[var(--ink-2)] hover:border-[var(--ink)]"}`}
              data-testid="event-visibility-org">
              <Globe size={13} /> Shared with team
            </button>
          </div>
          <p className="text-[10px] text-[var(--ink-3)] mt-1">
            {f.visibility === "private"
              ? "Only you and the people you tag can see this event."
              : "Everyone in your team can see this event."}
          </p>
        </div>

        {/* Assignment / tagging */}
        {canAssign && (
          <div className="border border-[var(--line)] rounded-lg p-3 space-y-3" data-testid="event-assign-section">
            <div className="overline flex items-center gap-1.5"><Users size={12} /> Assign / tag</div>

            {opts.employees.length > 0 && (
              <div>
                <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">Employees</label>
                <input className="input-flat w-full mb-1.5" placeholder="Search employees…"
                       value={empQuery} onChange={(e) => setEmpQuery(e.target.value)}
                       data-testid="event-emp-search" />
                <div className="max-h-32 overflow-y-auto border border-[var(--line-soft)] divide-y divide-[var(--hover)]" data-testid="event-emp-list">
                  {filteredEmps.length === 0 && <div className="text-[11px] text-[var(--ink-3)] px-2 py-2">No matches.</div>}
                  {filteredEmps.map((emp) => {
                    const on = f.employee_ids.includes(emp.id);
                    return (
                      <button type="button" key={emp.id} onClick={() => toggleEmp(emp.id)}
                        className={`w-full flex items-center gap-2 px-2 py-1.5 text-left text-xs transition ${on ? "bg-[var(--hover)]" : "hover:bg-[var(--surface-2)]"}`}
                        data-testid={`event-emp-${emp.id}`}>
                        <span className={`w-3.5 h-3.5 border flex items-center justify-center ${on ? "bg-[var(--accent)] border-[var(--accent)]" : "border-[#C9C9C9]"}`}>
                          {on && <X size={9} className="text-white" weight="bold" />}
                        </span>
                        <span className="truncate">{empName(emp)}</span>
                        {emp.department && <span className="ml-auto text-[10px] text-[var(--ink-3)] shrink-0">{emp.department}</span>}
                      </button>
                    );
                  })}
                </div>
                {f.employee_ids.length > 0 && (
                  <div className="text-[10px] text-[var(--ink-2)] mt-1">{f.employee_ids.length} employee(s) tagged — only they are notified and each receives it in their own connected Google Calendar.</div>
                )}
              </div>
            )}

            <div className="grid grid-cols-2 gap-2">
              {opts.vendors.length > 0 && (
                <div>
                  <label className="text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1 flex items-center gap-1"><HardHat size={11} /> Vendor / Agency</label>
                  <SearchSelect className="input-flat w-full" value={f.vendor_id}
                          onChange={(e) => setF({ ...f, vendor_id: e.target.value })} data-testid="event-vendor-select">
                    <option value="">— None —</option>
                    {opts.vendors.map((v) => <option key={v.id} value={v.id}>{v.name || v.vendor_name || v.company_name || "Vendor"}</option>)}
                  </SearchSelect>
                </div>
              )}
              {opts.clients.length > 0 && (
                <div>
                  <label className="text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1 flex items-center gap-1"><UserCircle size={11} /> Client</label>
                  <SearchSelect className="input-flat w-full" value={f.client_id}
                          onChange={(e) => setF({ ...f, client_id: e.target.value })} data-testid="event-client-select">
                    <option value="">— None —</option>
                    {opts.clients.map((c) => <option key={c.id} value={c.id}>{c.name || "Client"}</option>)}
                  </SearchSelect>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="flex items-center gap-2">
          <MapPin size={14} className="text-[var(--ink-2)]" />
          <input className="input-flat flex-1" placeholder="Location (optional)"
                 value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })}
                 data-testid="event-location-input" />
        </div>

        <textarea className="input-flat w-full" rows={2} placeholder="Notes (optional)"
                  value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />

        <div className="flex items-center justify-between pt-1">
          {canDelete ? (
            <button type="button" onClick={remove} disabled={busy}
                    className="btn-ghost text-[var(--danger)] text-xs" data-testid="event-delete-btn">
              <Trash size={13} /> Delete
            </button>
          ) : <span />}
          <button type="submit" disabled={busy} className="btn-primary" data-testid="event-save-btn">
            {busy ? "Saving…" : isEdit ? "Save changes" : "Add to calendar"}
          </button>
        </div>
      </form>
    </div>
  );
}
