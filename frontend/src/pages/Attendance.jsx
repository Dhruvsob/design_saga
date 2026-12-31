import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import api from "../lib/api";
import { errText } from "../lib/errors";
import CreateMyProfile from "../components/CreateMyProfile";
import PageHero from "../components/PageHero";
import GeoFenceMap from "../components/GeoFenceMap";
import {
  SignIn, SignOut, CheckCircle, Warning, Plus, X, PaperPlaneRight,
  CurrencyInr, ClipboardText, Gear, MapPin,
  DownloadSimple, Clock, ArrowsClockwise,
} from "@phosphor-icons/react";
import { useAuth } from "../context/AuthContext";
import { dateForInput, formatDate, formatDateTime, formatINR } from "../lib/format";
import SearchSelect from "../components/SearchSelect";
import { confirmAction } from "../lib/confirm";

const STATUS_COLORS = {
  present: "#1D633E", late: "#7A4E1A", absent: "#B22B22", half_day: "#8C5A00",
  leave: "#2B5299", paid_leave: "#2B5299", auto_paid_leave: "#1a7f5a", unpaid_leave: "#B22B22",
  holiday: "#2B5299", week_off: "#5C5C5C", pending_approval: "#8C5A00",
  upcoming: "#C9C9C9", site_visit: "#0E7490",
};
const WEEKDAYS = [
  { v: 0, l: "Mon" }, { v: 1, l: "Tue" }, { v: 2, l: "Wed" }, { v: 3, l: "Thu" },
  { v: 4, l: "Fri" }, { v: 5, l: "Sat" }, { v: 6, l: "Sun" },
];
const inr = (n) => formatINR(n);
// Old tab ids (nine tabs before Phase 2) -> the five tabs now.
const LEGACY_TABS = { me: "today", dashboard: "today", live: "today", setup: "settings", geo: "settings" };
const capWords = (s) => (s || "").replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
// Render a stored UTC ISO timestamp as HH:MM in IST
const fmtT = (iso) => {
  if (!iso) return null;
  try {
    return new Date(iso).toLocaleTimeString("en-IN", {
      hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Kolkata",
    });
  } catch { return iso.slice(11, 16); }
};

async function downloadPayslip(employeeId, y, m) {
  const res = await api.get(
    `/payroll/payslip.pdf?employee_id=${employeeId}&year=${y}&month=${m}`,
    { responseType: "blob" },
  );
  const url = URL.createObjectURL(res.data);
  const a = document.createElement("a");
  a.href = url;
  a.download = `payslip_${employeeId}_${y}_${String(m).padStart(2, "0")}.pdf`;
  a.click();
  URL.revokeObjectURL(url);
}

export default function Attendance() {
  const { hasPerm } = useAuth();
  const isHR = hasPerm("employees.read");
  const isHRWrite = hasPerm("employees.update");
  const isAdmin = hasPerm("*.*");
  const canPayroll = hasPerm("payroll.read");
  const navigate = useNavigate();
  // Five tabs; links to the old nine (?tab=geo, ?tab=live ...) still land in the right place.
  const [params, setParams] = useSearchParams();
  const rawTab = params.get("tab") || "today";
  const tab = LEGACY_TABS[rawTab] || rawTab;
  const setTab = (id) => {
    const next = new URLSearchParams(params);
    if (id === "today") next.delete("tab"); else next.set("tab", id);
    setParams(next, { replace: true });
  };
  const [todayView, setTodayView] = useState(rawTab === "dashboard" || rawTab === "live" ? "team" : "me");
  const [settingsSection, setSettingsSection] = useState(rawTab === "geo" ? "policy" : "setup");
  useEffect(() => { if (rawTab === "payroll") navigate("/payroll", { replace: true }); }, [rawTab, navigate]);
  const [today, setToday] = useState(null);
  const [summary, setSummary] = useState(null);
  const [mySalary, setMySalary] = useState(null);
  const [monthly, setMonthly] = useState(null);
  const [monthlyView, setMonthlyView] = useState("grid");   // grid (day-by-day) | summary
  const [leaves, setLeaves] = useState([]);
  const [myCorrections, setMyCorrections] = useState([]);
  const [meta, setMeta] = useState(null);
  const [policy, setPolicy] = useState(null);
  const [ym, setYm] = useState(() => {
    const [y, m] = dateForInput(new Date()).split("-").map(Number);
    return { y, m };
  });
  const [showLeaveForm, setShowLeaveForm] = useState(false);
  const [leaveForm, setLeaveForm] = useState({ leave_type: "casual", from_date: "", to_date: "", reason: "" });
  const [showCorrForm, setShowCorrForm] = useState(false);
  const [corrForm, setCorrForm] = useState({ date: "", in_time: "", out_time: "", reason: "" });
  // My day links here with ?tab=leaves&correct=YYYY-MM-DD for a missing check-out.
  const correctDate = params.get("correct");
  useEffect(() => {
    if (correctDate && /^\d{4}-\d{2}-\d{2}$/.test(correctDate)) {
      setShowCorrForm(true);
      setShowLeaveForm(false);
      setCorrForm((f) => ({ ...f, date: correctDate, reason: f.reason || "Forgot to check out" }));
    }
  }, [correctDate]);   // eslint-disable-line react-hooks/exhaustive-deps
  const [siteVisit, setSiteVisit] = useState(false);
  const [projects, setProjects] = useState([]);
  const [siteForm, setSiteForm] = useState({ project_id: "", site_location: "", reason: "", expected_time: "" });

  // Accounts without a linked employee profile (e.g. the company owner) have
  // no personal attendance. Each personal call fails on its own so admin/HR
  // data (meta, policy, projects) still loads, and the page explains why.
  const [noProfile, setNoProfile] = useState(false);
  const noProfileRef = useRef(false);   // once known, stop asking (each ask is a failing 400)
  const personal = (request, empty) => {
    if (noProfileRef.current) return Promise.resolve({ data: empty });
    return request().catch((error) => {
      const detail = String(error?.response?.data?.detail || "");
      if (error?.response?.status === 400 && /employee profile/i.test(detail)) {
        noProfileRef.current = true;
        setNoProfile(true);
      }
      return { data: empty };
    });
  };

  const loadMe = async () => {
    // Ask once whether this login has an employee profile (200 either way) before
    // calling the personal endpoints, which refuse accounts without one.
    const sal = await api.get(`/attendance/my-salary?year=${ym.y}&month=${ym.m}`).catch(() => ({ data: null }));
    if (sal.data && sal.data.has_employee === false) {
      noProfileRef.current = true;
      setNoProfile(true);
    }
    const [t, s, l, m, p, pol, corr] = await Promise.all([
      personal(() => api.get("/attendance/me/today"), null),
      personal(() => api.get(`/attendance/me/summary?year=${ym.y}&month=${ym.m}`), null),
      personal(() => api.get("/leaves?mine=true"), []),
      api.get("/attendance/meta"),
      api.get("/attendance/project-options").catch(() => ({ data: [] })),
      api.get("/attendance/policy").catch(() => ({ data: null })),
      personal(() => api.get("/attendance/corrections?mine=true"), []),
    ]);
    setToday(t.data); setSummary(s.data); setLeaves(l.data); setMeta(m.data);
    setProjects(p.data); setPolicy(pol.data); setMySalary(sal.data);
    setMyCorrections(corr.data || []);
  };
  const loadMonthly = async () => {
    const { data } = await api.get(`/attendance/monthly?year=${ym.y}&month=${ym.m}`);
    setMonthly(data);
  };
  // Personal data reloads with the month, not on every tab switch.
  useEffect(() => { loadMe(); }, [ym]);
  useEffect(() => { if (isHR && tab === "monthly") loadMonthly(); }, [ym, tab]);
  useEffect(() => {
    if (siteVisit && projects.length === 1 && !siteForm.project_id) {
      setSiteForm((current) => ({ ...current, project_id: projects[0].id }));
    }
  }, [siteVisit, projects, siteForm.project_id]);

  const [attType, setAttType] = useState("office");
  const [checkInBusy, setCheckInBusy] = useState(false);
  const [outsideBlock, setOutsideBlock] = useState(null);
  const [accuracyBlock, setAccuracyBlock] = useState(null);
  const [lateReasonNeeded, setLateReasonNeeded] = useState(null);
  const [lateReason, setLateReason] = useState("");
  const [lateCategory, setLateCategory] = useState("");

  const deviceId = useMemo(() => {
    let id = localStorage.getItem("ds_device_id");
    if (!id) {
      id = "dev_" + Math.random().toString(36).slice(2, 12) + Date.now().toString(36);
      localStorage.setItem("ds_device_id", id);
    }
    return id;
  }, []);
  const deviceLabel = useMemo(() => {
    const ua = navigator.userAgent || "";
    const platform = navigator.platform || "";
    const browser = /Edg/.test(ua) ? "Edge"
      : /Chrome/.test(ua) ? "Chrome"
      : /Firefox/.test(ua) ? "Firefox"
      : /Safari/.test(ua) ? "Safari" : "Browser";
    return `${browser} / ${platform || "Unknown"}`;
  }, []);

  const _getGPS = () => new Promise((resolve, reject) => {
    if (!navigator.geolocation) return reject(new Error("Geolocation not supported by this browser."));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy_m: p.coords.accuracy }),
      (err) => reject(new Error(err.message || "Unable to fetch GPS location. Please allow location permission.")),
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 0 },
    );
  });

  const doCheckIn = async (opts = {}) => {
    if (attType === "site_visit" && projects.length > 0 && !siteForm.project_id) {
      toast.error("Please select the project for this site visit.");
      return;
    }
    setCheckInBusy(true);
    if (!opts.force && !opts.retryLate) setOutsideBlock(null);
    setAccuracyBlock(null);
    try {
      let gps = {};
      if (policy?.geo_fencing_enabled) {
        try { gps = await _getGPS(); }
        catch (ge) {
          setCheckInBusy(false);
          toast.error(ge.message || "GPS required for check-in");
          return;
        }
      } else {
        // Location is useful evidence when available, but must not block a
        // tenant that has explicitly disabled geo-fencing.
        try { gps = await _getGPS(); } catch (_) { /* optional */ }
      }
      const base = {
        attendance_type: attType, ...gps,
        force_outside: !!opts.force,
        device_id: deviceId, device_label: deviceLabel,
        user_agent: navigator.userAgent,
      };
      if (opts.lateReason) base.late_reason = opts.lateReason;
      if (opts.lateCategory) base.late_category = opts.lateCategory;
      // Blank optional fields are left out rather than sent as "" (a blank
      // expected time used to fail the whole check-in).
      const extra = attType === "office"
        ? { location: "Office" }
        : Object.fromEntries(Object.entries(siteForm).filter(([, v]) => String(v ?? "").trim() !== ""));
      await api.post("/attendance/check-in", { ...base, ...extra });
      setSiteVisit(false);
      setSiteForm({ project_id: "", site_location: "", reason: "", expected_time: "" });
      setLateReasonNeeded(null); setLateReason(""); setLateCategory("");
      loadMe();
    } catch (e) {
      const detail = e?.response?.data?.detail;
      if (detail && typeof detail === "object" && detail.code === "outside_geofence") {
        setOutsideBlock(detail);
      } else if (detail && typeof detail === "object" && detail.code === "gps_accuracy_low") {
        setAccuracyBlock(detail);
      } else if (detail && typeof detail === "object" && detail.code === "late_reason_required") {
        setLateReasonNeeded(detail);
      } else {
        toast.error(errText(e, "Check-in failed. Please try again."));
      }
    } finally { setCheckInBusy(false); }
  };

  const checkIn = () => doCheckIn();
  const requestApproval = () => doCheckIn({ force: true });
  const submitLateReason = () => {
    if (!lateReason.trim() && !lateCategory) { toast.error("Please pick a category or share a brief reason"); return; }
    doCheckIn({ lateReason: lateReason.trim(), lateCategory, retryLate: true });
  };
  const checkOut = async () => {
    await api.post("/attendance/check-out", {});
    loadMe();
  };

  const submitLeave = async (e) => {
    e.preventDefault();
    await api.post("/leaves", leaveForm);
    setLeaveForm({ leave_type: "casual", from_date: "", to_date: "", reason: "" });
    setShowLeaveForm(false);
    loadMe();
  };
  const submitCorrection = async (e) => {
    e.preventDefault();
    if (!corrForm.date || !corrForm.reason.trim()) { toast.error("Date and reason are required"); return; }
    const payload = { date: corrForm.date, reason: corrForm.reason };
    if (corrForm.in_time) payload.requested_check_in = `${corrForm.date}T${corrForm.in_time}:00+05:30`;
    if (corrForm.out_time) payload.requested_check_out = `${corrForm.date}T${corrForm.out_time}:00+05:30`;
    await api.post("/attendance/corrections", payload);
    setCorrForm({ date: "", in_time: "", out_time: "", reason: "" });
    setShowCorrForm(false);
    loadMe();
  };

  const rec = today?.record;
  const retryableRejected = rec?.approval_status === "rejected" && rec?.status === "absent";
  const checkedIn = !!rec?.check_in && !retryableRejected;
  const checkedOut = !!rec?.check_out && !retryableRejected;

  // Live late detection vs policy shift (shown before check-in) — Jewellers UX
  const lateInfo = useMemo(() => {
    if (!policy?.office_start || checkedIn) return null;
    const [hh, mm] = String(policy.office_start).split(":").map(Number);
    if (Number.isNaN(hh)) return null;
    const n = new Date();
    const lateMinutes = (n.getHours() * 60 + n.getMinutes()) - (hh * 60 + (mm || 0));
    if (lateMinutes <= 0) return null;
    const grace = Number(policy.grace_minutes ?? 0);
    return { lateMinutes, grace, fineApplies: lateMinutes > grace && !!policy.late_fine_enabled };
  }, [policy, checkedIn]);

  const visibleTabs = [
    { id: "today", label: "Today" },
    isHR && { id: "monthly", label: "Monthly sheet" },
    (isHR || !noProfile) && { id: "leaves", label: "Leaves" },
    isHR && { id: "requests", label: "Requests" },
    (isHRWrite || isAdmin) && { id: "settings", label: "Settings" },
  ].filter(Boolean);
  const activeTab = visibleTabs.some((t) => t.id === tab) ? tab : "today";
  // Someone with no employee profile has no "My day"; HR then sees the team.
  const todayMode = isHR && (noProfile || todayView === "team") ? "team" : "me";
  const activeSection = isHRWrite && isAdmin ? settingsSection : isHRWrite ? "setup" : "policy";

  return (
    <div className="space-y-6" data-testid="attendance-page">
      <PageHero
        title="Attendance"
        kicker="Check-ins, leave and approvals. Payroll reads this attendance for every month."
      >
        {canPayroll && (
          <Link to="/payroll" className="btn-ghost" data-testid="attendance-open-payroll">
            <CurrencyInr size={14} /> Payroll
          </Link>
        )}
      </PageHero>

      {/* Tabs */}
      <div className="flex flex-wrap items-center gap-x-1 border-b border-[var(--line)]" role="tablist" aria-label="Attendance">
        {visibleTabs.map((t) => <TabBtn key={t.id} id={t.id} tab={activeTab} setTab={setTab} label={t.label} />)}
      </div>

      {activeTab === "today" && isHR && !noProfile && (
        <Segmented label="Today view" value={todayView} onChange={setTodayView} testid="today-view"
                   options={[["me", "My day"], ["team", "Team"]]} />
      )}

      {activeTab === "today" && noProfile && (
        <div data-testid="attendance-no-profile">
          <CreateMyProfile canCreate={hasPerm("employees.create")}
            onCreated={() => { noProfileRef.current = false; setNoProfile(false); loadMe(); }} />
        </div>
      )}

      {activeTab === "today" && todayMode === "me" && !noProfile && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 space-y-6">
            <div className="card-flat">
              <div className="overline mb-3">TODAY · {formatDate(new Date())}</div>

              {!checkedIn && (
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  {[
                    ["office", "Office"],
                    ["site_visit", "Site Visit"],
                    ["client_meeting", "Client Meeting"],
                    ["warehouse", "Warehouse"],
                    ["vendor_visit", "Vendor Visit"],
                  ].map(([k, l]) => (
                    <button key={k} type="button" onClick={() => { setAttType(k); setSiteVisit(k !== "office"); }}
                      className={`px-3 py-1.5 text-xs font-mono uppercase tracking-wider border ${attType === k
                        ? "bg-[var(--ink)] text-white border-[var(--ink)]" : "border-[var(--line)] text-[var(--ink-2)]"}`}
                      data-testid={`type-${k}`}>{l}</button>
                  ))}
                </div>
              )}

              {!checkedIn && lateInfo && attType === "office" && (
                <div className={`border p-3 mb-3 ${lateInfo.fineApplies ? "border-[var(--warning)] bg-[var(--warning-soft)]" : "border-[var(--info)] bg-[var(--hover)]"}`}
                  data-testid="late-banner">
                  <div className={`flex items-center gap-2 font-semibold text-sm ${lateInfo.fineApplies ? "text-[var(--warning)]" : "text-[var(--accent-strong)]"}`}
                    data-testid="late-banner-text">
                    <Warning size={14} /> You are {lateInfo.lateMinutes} minute{lateInfo.lateMinutes === 1 ? "" : "s"} late.
                  </div>
                  {lateInfo.fineApplies ? (
                    <div className="text-xs text-[var(--warning)] mt-1">
                      Late fine of <b>{inr(policy.late_fine_amount)}</b> per occurrence may apply
                      (grace {lateInfo.grace} min · cap <b>{inr(policy.late_fine_daily_cap)}/day</b>).
                      Late is never auto half-day — your manager can approve to waive the fine.
                    </div>
                  ) : (
                    <div className="text-xs text-[var(--accent-strong)] mt-1">
                      {lateInfo.lateMinutes <= lateInfo.grace
                        ? `Within the ${lateInfo.grace}-minute grace period — no penalty.`
                        : "The late fine system is off — a reason may still be required."}
                    </div>
                  )}
                </div>
              )}

              {!checkedIn && siteVisit && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2 mb-3" data-testid="site-visit-form">
                  <SearchSelect className="input-flat" value={siteForm.project_id}
                    disabled={projects.length === 0}
                    onChange={(e) => setSiteForm({ ...siteForm, project_id: e.target.value })}>
                    <option value="">{projects.length ? "Select project…" : "No authorized projects available"}</option>
                    {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </SearchSelect>
                  <input className="input-flat" placeholder="Location / address" value={siteForm.site_location}
                    onChange={(e) => setSiteForm({ ...siteForm, site_location: e.target.value })} data-testid="site-location" />
                  <input type="time" className="input-flat" placeholder="Expected time" value={siteForm.expected_time}
                    onChange={(e) => setSiteForm({ ...siteForm, expected_time: e.target.value })} />
                  <input className="input-flat" placeholder="Reason / purpose" value={siteForm.reason}
                    onChange={(e) => setSiteForm({ ...siteForm, reason: e.target.value })} data-testid="site-reason" />
                  <div className="md:col-span-2 text-[11px] text-[var(--warning)] font-mono flex items-center gap-1">
                    <Warning size={12} /> Authorized site check-ins count immediately. Out-of-zone visits require HR / Admin approval.
                  </div>
                </div>
              )}

              {outsideBlock && (
                <div className="border border-[var(--danger)] bg-[var(--danger-soft)] p-3 mb-3" data-testid="outside-fence-banner">
                  <div className="flex items-center gap-2 text-[var(--danger)] font-semibold mb-1">
                    <Warning size={14}/> You are outside the authorized location.
                  </div>
                  <div className="text-xs text-[var(--danger)] mb-2">{outsideBlock.message}</div>
                  <div className="flex flex-wrap gap-2">
                    <button onClick={requestApproval} className="btn-primary text-xs bg-[var(--warning)]" data-testid="request-approval-btn">
                      Request Approval
                    </button>
                    <button onClick={checkIn} className="btn-ghost text-xs" data-testid="retry-checkin-btn">Retry</button>
                    <button onClick={() => window.open("mailto:admin@" + (window.location.hostname||""))} className="btn-ghost text-xs">
                      Contact Admin
                    </button>
                  </div>
                </div>
              )}

              {accuracyBlock && (
                <div className="border border-[var(--warning)] bg-[var(--warning-soft)] p-3 mb-3" data-testid="accuracy-block">
                  <div className="flex items-center gap-2 text-[var(--warning)] font-semibold mb-1">
                    <Warning size={14}/> GPS accuracy too low
                  </div>
                  <div className="text-xs text-[var(--ink-2)] mb-2">{accuracyBlock.message}</div>
                  <button onClick={checkIn} className="btn-ghost text-xs" data-testid="accuracy-retry-btn">
                    Retry with better GPS
                  </button>
                </div>
              )}

              {lateReasonNeeded && (
                <div className="border border-[var(--warning)] bg-[var(--warning-soft)] p-3 mb-3" data-testid="late-reason-block">
                  <div className="flex items-center gap-2 text-[var(--warning)] font-semibold mb-1">
                    <Warning size={14}/> Late arrival — pick a category / share a reason
                  </div>
                  <div className="text-xs text-[var(--ink-2)] mb-2">{lateReasonNeeded.message}</div>
                  <div className="flex flex-col sm:flex-row gap-2 mb-2">
                    <select aria-label="Late category" className="input-flat sm:w-56" value={lateCategory}
                      onChange={(e) => setLateCategory(e.target.value)} data-testid="late-category-select">
                      <option value="">Category…</option>
                      {((lateReasonNeeded.categories?.length ? lateReasonNeeded.categories : policy?.late_reason_categories) || [])
                        .map((c) => <option key={c} value={c}>{capWords(c)}</option>)}
                    </select>
                    <input
                      className="input-flat flex-1 text-sm"
                      placeholder="Brief note — traffic, personal work, medical…"
                      value={lateReason}
                      onChange={(e) => setLateReason(e.target.value)}
                      data-testid="late-reason-input"
                    />
                  </div>
                  <button
                    onClick={submitLateReason}
                    disabled={checkInBusy}
                    className="btn-primary text-xs"
                    data-testid="late-reason-submit-btn"
                  >
                    Submit & Check In
                  </button>
                </div>
              )}

              {retryableRejected && (
                <div className="border border-[var(--danger)] bg-[var(--danger-soft)] p-3 mb-3 text-sm text-[#7A0013]" data-testid="rejected-retry-notice">
                  <div className="flex items-center gap-2 font-semibold"><Warning size={14} /> Previous attendance was rejected</div>
                  <div className="text-xs mt-1">You can check in again after reaching an authorized location.</div>
                </div>
              )}

              <div className="flex items-center gap-4">
                {!checkedIn && (
                  <button onClick={checkIn} disabled={checkInBusy} className="btn-primary" data-testid="check-in-btn">
                    <SignIn size={16} /> {checkInBusy ? "Checking GPS…" : `Check in${attType !== "office" ? ` – ${attType.replace("_"," ")}` : ""}`}
                  </button>
                )}
                {checkedIn && !checkedOut && (
                  <button onClick={checkOut} className="btn-primary bg-[var(--success)]" data-testid="check-out-btn">
                    <SignOut size={16} /> Check out
                  </button>
                )}
                {checkedOut && (
                  <div className="flex items-center gap-2 text-[var(--success)]"><CheckCircle size={18} weight="fill" /> Day complete</div>
                )}
                {checkedIn && (
                  <div className="text-xs font-mono text-[var(--ink-2)]">
                    IN · {fmtT(rec.check_in)}
                    {checkedOut && <> · OUT · {fmtT(rec.check_out)} · {rec.worked_hours}h</>}
                    {rec.status === "late" && (
                      <> · <span className="text-[var(--warning)] font-semibold">LATE {rec.late_minutes}m</span>
                        {rec.late_approval_status === "pending" && <span className="text-[var(--warning)]"> · APPROVAL PENDING</span>}
                        {rec.late_approval_status === "approved" && <span className="text-[var(--success)]"> · APPROVED (FINE WAIVED)</span>}
                        {rec.late_approval_status === "rejected" && <span className="text-[var(--danger)]"> · REJECTED (FINE {inr(rec.late_fine_amount)})</span>}
                      </>
                    )}
                    {rec.attendance_type !== "office" && (
                      <> · <span className="text-[#8A6DFF] font-semibold uppercase">{rec.attendance_type?.replace("_"," ")}</span>
                         {rec.approval_status === "pending" && <span className="text-[var(--warning)]"> · PENDING APPROVAL</span>}
                      </>
                    )}
                    {rec.geo_location_matched && (
                      <> · 📍 {rec.geo_location_matched}{rec.geo_distance_m ? ` (${rec.geo_distance_m}m)` : ""}</>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Daily calendar grid (Jewellers UX) */}
            {mySalary?.has_employee && mySalary.daily && (
              <div className="card-flat" data-testid="daily-grid-card">
                <div className="flex items-center justify-between mb-3">
                  <div className="overline">DAILY GRID · {mySalary.month_label?.toUpperCase()}</div>
                  <div className="flex flex-wrap gap-3 text-[11px] font-mono text-[var(--ink-2)]">
                    <span>P <b className="text-[var(--success)]">{mySalary.summary.present}</b></span>
                    <span>L <b className="text-[var(--warning)]">{mySalary.summary.late}</b></span>
                    <span>H <b className="text-[var(--warning)]">{mySalary.summary.half_day}</b></span>
                    <span>A <b className="text-[var(--danger)]">{mySalary.summary.absent}</b></span>
                    <span>PAYABLE <b>{mySalary.payable_days}</b></span>
                  </div>
                </div>
                <div className="grid grid-cols-7 gap-1.5">
                  {mySalary.daily.map((d) => {
                    const dSt = d.auto_paid_leave ? "auto_paid_leave" : d.status;
                    const dLabel = d.auto_paid_leave ? "auto paid leave" : d.status;
                    return (
                    <div key={d.date} className="border border-[var(--line-soft)] p-1.5 text-center"
                      style={{ background: `${STATUS_COLORS[dSt] || "#EEE"}12` }}
                      title={`${formatDate(d.date)} · ${dLabel}${d.check_in ? ` · in ${d.check_in}` : ""}${d.check_out ? ` · out ${d.check_out}` : ""}`}>
                      <div className="text-[10px] font-mono">{Number(d.date.slice(8, 10))}</div>
                      <div className="text-[9px] capitalize truncate" style={{ color: dSt === "upcoming" ? "#6E6A63" : (STATUS_COLORS[dSt] || "#6E6A63") }}>
                        {dLabel.replace(/_/g, " ")}
                      </div>
                    </div>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="card-flat">
              <div className="flex items-center justify-between mb-3">
                <div className="overline">MONTH SUMMARY · {ym.y}-{String(ym.m).padStart(2,'0')}</div>
                <MonthPicker ym={ym} setYm={setYm} />
              </div>
              {summary && (
                <div className="grid grid-cols-3 md:grid-cols-6 gap-3">
                  {(mySalary?.summary ? [
                    ["present", (mySalary.summary.present || 0) + (mySalary.summary.site_visit || 0)],
                    ["late", mySalary.summary.late || 0],
                    ["half_day", mySalary.summary.half_day || 0],
                    ["paid_leave", mySalary.summary.paid_leave || 0],
                    ["unpaid_leave", mySalary.summary.unpaid_leave || 0],
                    ["absent", mySalary.summary.absent || 0],
                  ] : Object.entries(summary.counts)).map(([k, v]) => (
                    <div key={k} className="border border-[var(--line)] rounded-lg p-3" data-testid={`count-${k}`}>
                      <div className="text-[10px] font-mono uppercase tracking-wider" style={{ color: STATUS_COLORS[k] }}>{k.replace(/_/g, " ")}</div>
                      <div className="font-display font-bold text-2xl">{v}</div>
                      {k === "paid_leave" && Number(mySalary?.summary?.auto_paid_leave) > 0 && (
                        <div className="text-[9px]" style={{ color: "#1a7f5a" }}>incl. {mySalary.summary.auto_paid_leave} auto</div>
                      )}
                    </div>
                  ))}
                </div>
              )}
              {summary?.records?.length > 0 && (
                <div className="mt-4 max-h-64 overflow-y-auto">
                  <table className="w-full text-xs">
                    <thead className="text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">
                      <tr><th className="p-1 text-left">Date</th><th className="p-1 text-left">Status</th><th className="p-1">In</th><th className="p-1">Out</th><th className="p-1">Hrs</th></tr>
                    </thead>
                    <tbody>
                      {summary.records.slice().reverse().map((r) => (
                        <tr key={r.id} className="border-t border-[var(--line-soft)]">
                          <td className="p-1 font-mono">{formatDate(r.date)}</td>
                          <td className="p-1"><span className="status-chip" style={{ background: `${STATUS_COLORS[r.status]}15`, color: STATUS_COLORS[r.status] }}>{r.status}</span></td>
                          <td className="p-1 text-center font-mono">{fmtT(r.check_in) || "—"}</td>
                          <td className="p-1 text-center font-mono">{fmtT(r.check_out) || "—"}</td>
                          <td className="p-1 text-center font-mono">{r.worked_hours || "—"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>

          <div className="space-y-6">
            {/* Salary impact (Jewellers "My Salary") */}
            <div className="card-flat" data-testid="my-salary-card">
              <div className="overline mb-3">MY SALARY · {mySalary?.month_label?.toUpperCase() || ""}</div>
              {!mySalary?.has_employee ? (
                <div className="text-sm text-[var(--ink-3)]">
                  Your login isn't linked to an employee record yet — ask your admin
                  to link it to see your live salary impact.
                </div>
              ) : (
                <>
                  <div className="font-display font-bold text-3xl mb-1" data-testid="my-net-payable">
                    {inr(mySalary.net_payable)}
                  </div>
                  <div className="text-[11px] font-mono text-[var(--ink-2)] mb-3">
                    Estimated net payable {mySalary.salary_configured ? "" : "· salary not configured"}
                  </div>
                  <div className="space-y-1.5 text-sm">
                    <SalRow k="Monthly salary" v={inr(mySalary.employee?.monthly_salary)} />
                    <SalRow k={`Payable days (${mySalary.payable_days})`} v={inr(mySalary.per_day_rate)} sub="per day" />
                    <SalRow k={`LOP days (${mySalary.lop_days})`} v={`− ${inr(mySalary.lop_deduction)}`} red />
                    <SalRow k="Late fine" v={`− ${inr(mySalary.late_fine)}`} red={mySalary.late_fine > 0} />
                    <SalRow k={`Short leave (${mySalary.short_leave_hours}h)`} v={`− ${inr(mySalary.short_leave_deduction)}`} red={mySalary.short_leave_deduction > 0} />
                  </div>
                  <button onClick={() => downloadPayslip(mySalary.employee.id, ym.y, ym.m)}
                    className="btn-ghost text-xs mt-3" data-testid="my-payslip-btn">
                    <DownloadSimple size={13} /> Download payslip (PDF)
                  </button>
                </>
              )}
            </div>

            <MyLeaveMonth summary={mySalary} ym={ym} />
          </div>
        </div>
      )}

      {activeTab === "leaves" && !noProfile && (
        <div className="space-y-4" data-testid="my-leaves">
          <div className="flex items-center justify-end gap-2">
            {isHR && <div className="overline mr-auto">MY LEAVES</div>}
            <button onClick={() => { setShowCorrForm(!showCorrForm); setShowLeaveForm(false); }} className="btn-ghost" data-testid="new-correction-btn">
              <Clock size={14} /> {showCorrForm ? "Cancel" : "Request correction"}
            </button>
            <button onClick={() => { setShowLeaveForm(!showLeaveForm); setShowCorrForm(false); }} className="btn-primary" data-testid="new-leave-btn">
              {showLeaveForm ? <><X size={14} /> Cancel</> : <><Plus size={14} /> {"Apply leave"}</>}
            </button>
          </div>
          {showLeaveForm && (
            <form onSubmit={submitLeave} className="card-flat grid grid-cols-1 md:grid-cols-4 gap-3" data-testid="leave-form">
              <label className="text-xs text-[var(--ink-2)]">From
                <input type="date" required className="input-flat w-full mt-1" value={leaveForm.from_date} onChange={(e) => setLeaveForm({ ...leaveForm, from_date: e.target.value })} data-testid="leave-from" />
              </label>
              <label className="text-xs text-[var(--ink-2)]">To
                <input type="date" required className="input-flat w-full mt-1" value={leaveForm.to_date} onChange={(e) => setLeaveForm({ ...leaveForm, to_date: e.target.value })} data-testid="leave-to" />
              </label>
              <label className="text-xs text-[var(--ink-2)] md:col-span-2">Reason
                <input required className="input-flat w-full mt-1" placeholder="e.g. family function, unwell" value={leaveForm.reason}
                  onChange={(e) => setLeaveForm({ ...leaveForm, reason: e.target.value })} data-testid="leave-reason" />
              </label>
              <button className="btn-primary md:col-span-4" data-testid="leave-submit"><PaperPlaneRight size={14} /> Submit</button>
              <p className="md:col-span-4 text-xs text-[var(--ink-3)]">
                One leave a month is free. Each extra leave day that month is deducted from salary.
              </p>
            </form>
          )}
          {showCorrForm && (
            <form onSubmit={submitCorrection} className="card-flat grid grid-cols-1 md:grid-cols-4 gap-3" data-testid="correction-form">
              <label className="text-xs text-[var(--ink-2)]">Date<input type="date" required className="input-flat w-full mt-1" value={corrForm.date} onChange={(e) => setCorrForm({ ...corrForm, date: e.target.value })} data-testid="corr-date" /></label>
              <label className="text-xs text-[var(--ink-2)]">Requested check-in<input type="time" className="input-flat w-full mt-1" value={corrForm.in_time} onChange={(e) => setCorrForm({ ...corrForm, in_time: e.target.value })} data-testid="corr-in" /></label>
              <label className="text-xs text-[var(--ink-2)]">Requested check-out<input type="time" className="input-flat w-full mt-1" value={corrForm.out_time} onChange={(e) => setCorrForm({ ...corrForm, out_time: e.target.value })} data-testid="corr-out" /></label>
              <input required className="input-flat" placeholder="Reason — forgot to punch…" value={corrForm.reason} onChange={(e) => setCorrForm({ ...corrForm, reason: e.target.value })} data-testid="corr-reason" />
              <button className="btn-primary md:col-span-4" data-testid="corr-submit"><PaperPlaneRight size={14} /> Submit correction</button>
            </form>
          )}
          <div className="border border-[var(--line)] overflow-x-auto rounded-md">
            <table className="w-full text-sm">
              <thead className="bg-[var(--surface-2)] text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">
                <tr><th className="p-2 text-left">Employee</th><th className="p-2 text-left">From</th><th className="p-2 text-left">To</th><th className="p-2 text-left">Days</th><th className="p-2 text-left">Reason</th><th className="p-2 text-left">Status</th></tr>
              </thead>
              <tbody>
                {leaves.map((l) => (
                  <tr key={l.id} className="border-t border-[var(--line-soft)]" data-testid={`leave-${l.id}`}>
                    <td className="p-2 font-semibold" data-testid={`leave-emp-${l.id}`}>{l.employee_name || "—"}</td>
                    <td className="p-2 font-mono text-xs">{formatDate(l.from_date)}</td>
                    <td className="p-2 font-mono text-xs">{formatDate(l.to_date)}</td>
                    <td className="p-2 font-mono">{l.days}</td>
                    <td className="p-2 text-xs text-[var(--ink-2)] truncate max-w-[300px]">{l.reason}</td>
                    <td className="p-2"><LeaveStatus s={l.status} /></td>
                  </tr>
                ))}
                {leaves.length === 0 && <tr><td colSpan={6} className="p-8 text-center text-[var(--ink-3)] text-sm">No leave requests yet. Use Apply leave above to ask for time off; each request and its status shows here.</td></tr>}
              </tbody>
            </table>
          </div>
          {myCorrections.length > 0 && (
            <div className="card-flat" data-testid="my-corrections">
              <div className="overline mb-2">MY CORRECTION REQUESTS</div>
              {myCorrections.map((c) => (
                <div key={c.id} className="flex items-center justify-between border-b border-[var(--line-soft)] py-2 text-sm">
                  <div>
                    <span className="font-mono text-xs">{formatDate(c.date)}</span>
                    <span className="text-[var(--ink-2)] text-xs ml-2">{c.reason}</span>
                  </div>
                  <LeaveStatus s={c.status} />
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {activeTab === "leaves" && isHR && <TeamLeavesCard />}

      {activeTab === "today" && todayMode === "team" && <TeamTodayTab />}

      {activeTab === "monthly" && isHR && monthly && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <MonthPicker ym={ym} setYm={setYm} />
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center border border-[var(--line)] rounded-md overflow-hidden" data-testid="monthly-view-toggle">
                {[["grid", "Day-by-day"], ["summary", "Summary"]].map(([v, l]) => (
                  <button key={v} onClick={() => setMonthlyView(v)}
                    className={`px-3 py-1.5 text-xs font-mono uppercase tracking-wider ${monthlyView === v ? "bg-[var(--ink)] text-white" : "text-[var(--ink-2)] hover:text-[var(--ink)]"}`}
                    data-testid={`monthly-view-${v}`}>{l}</button>
                ))}
              </div>
              {canPayroll
                ? <Link to={`/payroll?month=${ym.y}-${String(ym.m).padStart(2, "0")}`} className="btn-ghost text-xs" data-testid="monthly-open-payroll">
                    <CurrencyInr size={13} /> Open payroll for this month
                  </Link>
                : <div className="text-xs font-mono text-[var(--ink-2)]">Ready for payroll</div>}
            </div>
          </div>

          {monthlyView === "grid" ? (
            <MonthlyGrid monthly={monthly} ym={ym} />
          ) : (
            <div className="border border-[var(--line)] overflow-x-auto table-scroll rounded-md">
              <table className="w-full text-sm">
                <thead className="bg-[var(--surface-2)] text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">
                  <tr>
                    <th className="p-2 text-left">Employee</th>
                    <th className="p-2 text-left">Designation</th>
                    <th className="p-2">Present</th><th className="p-2">Late</th><th className="p-2">Absent</th>
                    <th className="p-2">Half</th><th className="p-2">Leave</th>
                    <th className="p-2">Holiday</th><th className="p-2">Week-off</th><th className="p-2">Hours</th>
                  </tr>
                </thead>
                <tbody>
                  {monthly.rows.map((r) => (
                    <tr key={r.employee.id} className="border-t border-[var(--line-soft)]" data-testid={`monthly-${r.employee.id}`}>
                      <td className="p-2 font-semibold">{r.employee.name}</td>
                      <td className="p-2 text-xs text-[var(--ink-2)]">{r.employee.designation || "—"}</td>
                      <td className="p-2 text-center font-mono text-[var(--success)]">{r.counts.present}</td>
                      <td className="p-2 text-center font-mono text-[var(--warning)]">{r.counts.late || 0}</td>
                      <td className="p-2 text-center font-mono text-[var(--danger)]">{r.counts.absent}</td>
                      <td className="p-2 text-center font-mono text-[var(--warning)]">{r.counts.half_day}</td>
                      <td className="p-2 text-center font-mono text-[#8A6DFF]">{r.counts.leave}</td>
                      <td className="p-2 text-center font-mono text-[var(--info)]">{r.counts.holiday || 0}</td>
                      <td className="p-2 text-center font-mono text-[var(--ink-2)]">{r.counts.week_off}</td>
                      <td className="p-2 text-center font-mono">{r.worked_hours}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {activeTab === "requests" && isHR && <RequestsTab canWrite={isHRWrite} />}

      {activeTab === "settings" && (
        <div className="space-y-5" data-testid="attendance-settings">
          {isHRWrite && isAdmin && (
            <Segmented label="Settings section" value={activeSection} onChange={setSettingsSection} testid="settings-section"
                       options={[["setup", "Shifts & salary"], ["policy", "Office, geofence & leave policy"]]} />
          )}
          {activeSection === "setup" && isHRWrite && <SetupTab policy={policy} onPolicySaved={loadMe} />}
          {activeSection === "policy" && isAdmin && <GeoPolicyTab projects={projects} />}
        </div>
      )}
    </div>
  );
}

function SalRow({ k, v, sub, red }) {
  return (
    <div className="flex items-center justify-between border-b border-[var(--line-soft)] py-1.5">
      <span className="text-[var(--ink-2)] text-xs">{k}{sub ? <span className="text-[var(--ink-3)]"> · {sub}</span> : null}</span>
      <span className={`font-mono text-xs ${red ? "text-[var(--danger)]" : ""}`}>{v}</span>
    </div>
  );
}

const STATUS_LETTER = {
  present: "P", late: "L", absent: "A", half_day: "½",
  leave: "LV", paid_leave: "LV", auto_paid_leave: "AP", unpaid_leave: "UL",
  holiday: "H", week_off: "W", pending_approval: "?", site_visit: "SV",
};

/* Day-by-day monthly attendance grid (employees × days) */
function MonthlyGrid({ monthly, ym }) {
  const daysInMonth = new Date(ym.y, ym.m, 0).getDate();
  const days = Array.from({ length: daysInMonth }, (_, i) => i + 1);
  const pad = (n) => String(n).padStart(2, "0");
  const dow = (d) => new Date(ym.y, ym.m - 1, d).getDay(); // 0=Sun … 6=Sat
  const now = new Date();
  const todayKey = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono" data-testid="monthly-grid-legend">
        {[["present", "Present"], ["late", "Late"], ["absent", "Absent"], ["half_day", "Half"], ["leave", "Leave"], ["auto_paid_leave", "Auto PL"], ["unpaid_leave", "Unpaid"], ["holiday", "Holiday"], ["week_off", "Week-off"]].map(([k, l]) => (
          <span key={k} className="flex items-center gap-1">
            <span className="inline-flex items-center justify-center w-4 h-4 text-[9px] font-bold"
              style={{ background: STATUS_COLORS[k] + "22", color: STATUS_COLORS[k], border: `1px solid ${STATUS_COLORS[k]}` }}>
              {STATUS_LETTER[k]}
            </span> {l}
          </span>
        ))}
      </div>
      <div className="border border-[var(--line)] overflow-x-auto table-scroll rounded-md" data-testid="monthly-grid">
        <table className="text-xs border-collapse">
          <thead>
            <tr className="bg-[var(--surface-2)]">
              <th className="sticky left-0 z-10 bg-[var(--surface-2)] p-2 text-left min-w-[180px] border-r border-[var(--line)]">Employee</th>
              {days.map((d) => {
                const wd = dow(d);
                const weekend = wd === 0 || wd === 6;
                return (
                  <th key={d} className={`p-1 text-center font-mono text-[10px] ${weekend ? "text-[var(--danger)]" : "text-[var(--ink-2)]"}`} style={{ minWidth: 24 }}>
                    {pad(d)}
                  </th>
                );
              })}
              <th className="p-2 text-center border-l border-[var(--line)]">Tot</th>
            </tr>
          </thead>
          <tbody>
            {monthly.rows.map((r) => {
              const byDate = {};
              (r.records || []).forEach((rec) => { byDate[(rec.date || "").slice(0, 10)] = rec; });
              return (
                <tr key={r.employee.id} className="border-t border-[var(--line-soft)]" data-testid={`monthly-grid-${r.employee.id}`}>
                  <td className="sticky left-0 z-10 bg-white p-2 border-r border-[var(--line)]">
                    <div className="font-semibold truncate max-w-[170px]">{r.employee.name}</div>
                    <div className="text-[10px] text-[var(--ink-3)]">
                      {[r.employee.designation, `Shift ${r.employee.shift_start || "09:00"}`].filter(Boolean).join(" · ")}
                    </div>
                  </td>
                  {days.map((d) => {
                    const dateStr = `${ym.y}-${pad(ym.m)}-${pad(d)}`;
                    const rec = byDate[dateStr];
                    const st = rec?.auto_paid_leave ? "auto_paid_leave" : rec?.status;
                    const color = st ? STATUS_COLORS[st] : null;
                    const letter = st ? (STATUS_LETTER[st] || "•") : "·";
                    const lateM = rec?.late_minutes;
                    const displaySt = rec?.auto_paid_leave ? "auto paid leave" : st;
                    const title = rec ? `${dateStr}: ${displaySt}${lateM ? ` · ${lateM} min late` : ""}` : `${dateStr}: no record`;
                    if (st === "upcoming" || (!rec && dateStr > todayKey)) return <td key={d} className="p-0.5" aria-label={`${dateStr}: upcoming`} />;
                    return (
                      <td key={d} className="p-0.5 text-center" title={title}>
                        <span className="inline-flex items-center justify-center font-mono text-[9px] font-bold"
                          style={{
                            width: 20, height: 20,
                            background: color ? color + "22" : "transparent",
                            color: color || "#D0D0D0",
                            border: color ? `1px solid ${color}` : "1px solid #F0F0F0",
                          }}>
                          {letter}
                        </span>
                      </td>
                    );
                  })}
                  <td className="p-2 text-center font-mono border-l border-[var(--line)] whitespace-nowrap">
                    <span className="text-[var(--success)]">{r.counts.present}P</span>
                    {(r.counts.late || 0) > 0 && <span className="text-[var(--warning)]"> {r.counts.late}L</span>}
                    {(r.counts.absent || 0) > 0 && <span className="text-[var(--danger)]"> {r.counts.absent}A</span>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/* ==================================================
   Today · Team — HR stats, live board, today's check-ins
   ================================================== */
const LIVE_LABEL = {
  checked_in: ["Checked In", "#1D633E"], late: ["Late", "#7A4E1A"],
  checked_out: ["Checked Out", "#5C5C5C"], absent: ["Absent", "#B22B22"],
  on_leave: ["On Leave", "#2B5299"], weekly_off: ["Weekly Off", "#6E6A63"],
  holiday: ["Holiday", "#2B5299"],
};
function TeamTodayTab() {
  const [dash, setDash] = useState(null);
  const [live, setLive] = useState(null);
  const [recs, setRecs] = useState([]);
  const [mode, setMode] = useState("board");   // board | list
  const todayStr = dateForInput(new Date());

  const loadLive = useCallback(() => {
    api.get("/attendance/live").then((r) => setLive(r.data)).catch(() => {});
  }, []);
  const load = useCallback(async () => {
    const [d, r] = await Promise.all([
      api.get("/attendance/dashboard").catch(() => ({ data: null })),
      api.get(`/attendance/records?start=${todayStr}&end=${todayStr}`).catch(() => ({ data: [] })),
    ]);
    if (d.data) setDash(d.data);
    setRecs(Array.isArray(r.data) ? r.data : []);
    loadLive();
  }, [todayStr, loadLive]);
  useEffect(() => { load(); }, [load]);
  // The board refreshes itself every 15 seconds while it is open.
  useEffect(() => {
    if (mode !== "board") return undefined;
    const t = setInterval(loadLive, 15000);
    return () => clearInterval(t);
  }, [mode, loadLive]);

  if (!dash) return <div className="skeleton h-64 w-full" />;
  const cards = [
    ["Present Today", dash.present_today, "#1D633E"],
    ["Late Today", dash.late_today, "#7A4E1A"],
    ["Absent Today", dash.absent_today, "#B22B22"],
    ["On Leave", dash.on_leave, "#2B5299"],
    ["Checked In Now", dash.currently_checked_in, "#8B7F6A"],
    ["Checked Out", dash.checked_out, "#5C5C5C"],
    ["Pending Late Approvals", dash.pending_late_approvals, "#B87500"],
    ["Pending Leaves", dash.pending_leaves, "#0E7490"],
  ];
  return (
    <div className="space-y-6" data-testid="team-dashboard">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {cards.map(([l, v, c]) => (
          <div key={l} className="card-flat" data-testid={`dash-${l.toLowerCase().replace(/ /g, "-")}`}>
            <div className="text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">{l}</div>
            <div className="font-display font-bold text-3xl mt-1" style={{ color: c }}>{v}</div>
          </div>
        ))}
      </div>

      <div className="card-flat" data-testid="team-today">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2 text-xs font-mono text-[var(--ink-2)]">
            {mode === "board" && (
              <span className="relative flex h-2.5 w-2.5" aria-hidden="true">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--success)] opacity-50" />
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-[var(--success)]" />
              </span>
            )}
            {mode === "board"
              ? <>LIVE{live?.generated_at ? ` · updated ${formatDateTime(live.generated_at)} IST` : ""} · auto-refresh 15s</>
              : <>TODAY&apos;S CHECK-IN / CHECK-OUT</>}
          </div>
          <div className="flex items-center gap-2">
            <Segmented label="Team view" value={mode} onChange={setMode} testid="team-view"
                       options={[["board", "Live board"], ["list", "Check-in list"]]} />
            <button onClick={load} className="btn-ghost text-xs" data-testid="dash-refresh">
              <ArrowsClockwise size={13} /> Refresh
            </button>
          </div>
        </div>

        {mode === "board" && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3" data-testid="live-board">
            {!live && <div className="skeleton h-24 w-full col-span-full" />}
            {(live?.people || []).map((p) => {
              const [label, col] = LIVE_LABEL[p.status] || LIVE_LABEL.checked_out;
              return (
                <div key={p.employee_id} className="border border-[var(--line)] rounded-lg p-3 flex items-center justify-between" data-testid={`live-${p.employee_id}`}>
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-9 h-9 rounded-full border border-[var(--line)] flex items-center justify-center font-display font-bold text-sm shrink-0">
                      {(p.name || "?").charAt(0)}
                    </div>
                    <div className="min-w-0">
                      <div className="font-semibold text-sm truncate">{p.name}</div>
                      <div className="text-[11px] text-[var(--ink-3)] truncate">{p.department || "Staff"}{p.shift_start ? ` · ${p.shift_start}` : ""}</div>
                    </div>
                  </div>
                  <div className="text-right shrink-0 ml-2">
                    <span className="status-chip" style={{ background: `${col}15`, color: col }}>{label}</span>
                    {p.check_in && <div className="text-[10px] font-mono text-[var(--ink-3)] mt-0.5">in {p.check_in}{p.check_out ? ` · out ${p.check_out}` : ""}</div>}
                  </div>
                </div>
              );
            })}
            {live && live.people.length === 0 && <div className="col-span-full text-center text-[var(--ink-3)] py-10">No employees to show yet. Add people on the Employees page and they appear here with their check-in status.</div>}
          </div>
        )}

        {mode === "list" && (
          <div data-testid="today-punches">
            {recs.length === 0 ? (
              <div className="text-sm text-[var(--ink-3)] py-6 text-center">Nobody has checked in today yet. Check-ins appear here as people punch in. Use Refresh to pull the latest.</div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">
                    <tr><th className="p-2 text-left">Employee</th><th className="p-2">In</th><th className="p-2">Out</th><th className="p-2">Status</th><th className="p-2">Fence</th></tr>
                  </thead>
                  <tbody>
                    {recs.map((r) => (
                      <tr key={r.id} className="border-t border-[var(--line-soft)]" data-testid={`punch-${r.employee_id}`}>
                        <td className="p-2 font-semibold">{r.employee_name}</td>
                        <td className="p-2 text-center font-mono text-xs">{fmtT(r.check_in) || "—"}</td>
                        <td className="p-2 text-center font-mono text-xs">{fmtT(r.check_out) || "—"}</td>
                        <td className="p-2 text-center">
                          <span className="status-chip" style={{ background: `${STATUS_COLORS[r.status]}15`, color: STATUS_COLORS[r.status] }}>
                            {r.status?.replace(/_/g, " ")}
                          </span>
                        </td>
                        <td className="p-2 text-center text-xs">
                          {r.check_in == null ? "—"
                            : r.geo_inside === false
                              ? <span className="text-[var(--warning)] font-semibold"><MapPin size={11} className="inline" /> Outside</span>
                              : <span className="text-[var(--success)] font-semibold"><MapPin size={11} className="inline" /> In fence</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/* ==================================================
   Leaves · Team — everyone's leave, newest first
   ================================================== */
const LEAVE_FILTERS = [["", "All"], ["pending", "Pending"], ["approved", "Approved"], ["rejected", "Rejected"]];
function TeamLeavesCard() {
  const [rows, setRows] = useState(null);
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => {
    let alive = true;
    setRows(null);
    api.get(`/leaves${status ? `?status=${status}` : ""}`)
      .then((r) => { if (alive) setRows(Array.isArray(r.data) ? r.data : []); })
      .catch(() => { if (alive) setRows([]); });
    return () => { alive = false; };
  }, [status]);
  const s = q.trim().toLowerCase();
  const shown = (rows || []).filter((l) => !s || [l.employee_name, l.reason, l.leave_type]
    .filter(Boolean).some((v) => String(v).toLowerCase().includes(s)));
  return (
    <div className="card-flat" data-testid="team-leaves">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
        <div className="overline">TEAM LEAVE{rows ? ` · ${shown.length}` : ""}</div>
        <div className="flex flex-wrap items-center gap-2">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or reason"
                 aria-label="Search team leave" className="input-flat !w-56 !h-8 text-xs" data-testid="team-leaves-search" />
          <Segmented label="Leave status" value={status} onChange={setStatus} testid="team-leaves-status" options={LEAVE_FILTERS} />
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-[var(--surface-2)] text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">
            <tr><th className="p-2 text-left">Employee</th><th className="p-2 text-left">From</th><th className="p-2 text-left">To</th><th className="p-2 text-left">Days</th><th className="p-2 text-left">Reason</th><th className="p-2 text-left">Status</th></tr>
          </thead>
          <tbody>
            {rows === null && <tr><td colSpan={6} className="p-4"><div className="skeleton h-10 w-full" /></td></tr>}
            {shown.map((l) => (
              <tr key={l.id} className="border-t border-[var(--line-soft)]" data-testid={`team-leave-${l.id}`}>
                <td className="p-2 font-semibold">{l.employee_name || "—"}</td>
                <td className="p-2 font-mono text-xs">{formatDate(l.from_date)}</td>
                <td className="p-2 font-mono text-xs">{formatDate(l.to_date)}</td>
                <td className="p-2 font-mono">{l.days}</td>
                <td className="p-2 text-xs text-[var(--ink-2)] truncate max-w-[300px]">{l.reason}</td>
                <td className="p-2"><LeaveStatus s={l.status} /></td>
              </tr>
            ))}
            {rows !== null && shown.length === 0 && (
              <tr><td colSpan={6} className="p-8 text-center text-[var(--ink-3)] text-sm">No leave {status ? `marked ${status}` : "recorded"}{s ? " matches the search" : ""}.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="text-[11px] text-[var(--ink-3)] mt-2">Approve or reject pending leave in Requests.</p>
    </div>
  );
}

/** Small two-to-four-way switch used inside a tab (views, sections, filters). */
function Segmented({ label, value, onChange, options, testid }) {
  return (
    <div className="inline-flex flex-wrap rounded-lg border border-[var(--line)] bg-[var(--surface-2)] p-0.5" role="group" aria-label={label} data-testid={testid}>
      {options.map(([id, text]) => (
        <button key={id || "all"} type="button" aria-pressed={value === id} onClick={() => onChange(id)}
                className={`px-3 h-8 rounded-md text-xs font-semibold transition-colors ${value === id
                  ? "bg-white text-[var(--ink)] shadow-[0_1px_2px_rgba(17,17,17,0.06)]" : "text-[var(--ink-2)] hover:text-[var(--ink)]"}`}
                data-testid={`${testid}-${id || "all"}`}>
          {text}
        </button>
      ))}
    </div>
  );
}

/* ==================================================
   Requests — late approvals + leaves + corrections + site visits
   ================================================== */
function RequestsTab({ canWrite }) {
  const [lates, setLates] = useState([]);
  const [pendingLeaves, setPendingLeaves] = useState([]);
  const [corrections, setCorrections] = useState([]);
  const [pendingSite, setPendingSite] = useState([]);

  const load = useCallback(async () => {
    const [l, lv, c, s] = await Promise.all([
      api.get("/attendance/late-approvals?status=pending").catch(() => ({ data: [] })),
      api.get("/leaves?status=pending").catch(() => ({ data: [] })),
      api.get("/attendance/corrections?status=pending").catch(() => ({ data: [] })),
      api.get("/attendance/pending-approvals").catch(() => ({ data: [] })),
    ]);
    setLates(l.data); setPendingLeaves(lv.data); setCorrections(c.data); setPendingSite(s.data);
  }, []);
  useEffect(() => { load(); }, [load]);

  const reviewLate = async (id, status) => {
    await api.put(`/attendance/${id}/late-review`, { status });
    load();
  };
  const actLeave = async (id, action) => {
    await api.post(`/leaves/${id}/action`, { action });
    load();
  };
  const reviewCorr = async (id, status) => {
    await api.put(`/attendance/corrections/${id}/review`, { status });
    load();
  };
  const actSite = async (id, action) => {
    await api.post(`/attendance/${id}/approve`, { action });
    load();
  };

  return (
    <div className="space-y-6" data-testid="requests-tab">
      {/* Late arrival approvals */}
      <div className="card-flat" data-testid="late-approvals-card">
        <div className="overline mb-3">LATE ARRIVAL APPROVALS · {lates.length} PENDING</div>
        {lates.length === 0 && <div className="text-sm text-[var(--ink-3)] py-4 text-center">No late arrivals waiting for a decision. A late check-in appears here, and approving it waives its fine.</div>}
        <div className="space-y-2">
          {lates.map((l) => (
            <div key={l.id} className="flex flex-wrap items-center gap-3 border border-[var(--line-soft)] p-3" data-testid={`late-row-${l.id}`}>
              <div className="flex-1 min-w-[220px]">
                <div className="font-semibold" data-testid={`late-emp-${l.id}`}>{l.employee_name}</div>
                <div className="text-xs font-mono text-[var(--ink-2)]">
                  {formatDate(l.date)} · {l.late_minutes}m late
                  {l.late_fine_amount > 0 && <span className="text-[var(--warning)]"> · Fine {inr(l.late_fine_amount)} — approve to waive</span>}
                </div>
                <div className="text-xs text-[var(--ink-2)] mt-0.5">
                  {l.late_category ? capWords(l.late_category) : "No category"}
                  {l.late_reason ? ` — “${l.late_reason}”` : ""}
                </div>
              </div>
              {canWrite && (
                <>
                  <button onClick={() => reviewLate(l.id, "approved")} className="btn-primary bg-[var(--success)] text-xs" data-testid={`late-approve-${l.id}`}>
                    <CheckCircle size={13} /> Approve (waive fine)
                  </button>
                  <button onClick={() => reviewLate(l.id, "rejected")} className="btn-ghost text-[var(--danger)] text-xs" data-testid={`late-reject-${l.id}`}>
                    <X size={13} /> Reject (keep fine)
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Leave permissions — employee name MUST be prominent */}
        <div className="card-flat" data-testid="pending-leaves-card">
          <div className="overline mb-3">LEAVE PERMISSIONS · {pendingLeaves.length} PENDING</div>
          {pendingLeaves.length === 0 && <div className="text-sm text-[var(--ink-3)] py-4 text-center">No leave requests waiting for a decision. Requests appear here until someone approves or rejects them.</div>}
          <div className="space-y-2">
            {pendingLeaves.map((l) => (
              <div key={l.id} className="border border-[var(--line-soft)] p-3" data-testid={`pending-${l.id}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-display font-bold text-base" data-testid={`leave-employee-name-${l.id}`}>
                      {l.employee_name || "Unknown employee"}
                    </div>
                    <div className="text-xs font-mono text-[var(--ink-2)] mt-0.5">
                      <span className="text-[#8A6DFF] font-semibold">Leave</span>
                      {" · "}{formatDate(l.from_date)} → {formatDate(l.to_date)} · {l.days} day{l.days !== 1 ? "s" : ""}
                    </div>
                    {l.reason && <div className="text-xs text-[var(--ink-2)] mt-1">“{l.reason}”</div>}
                  </div>
                </div>
                {canWrite && (
                  <div className="flex gap-2 mt-2">
                    <button onClick={() => actLeave(l.id, "approve")} className="btn-primary bg-[var(--success)] text-xs" data-testid={`approve-${l.id}`}>
                      <CheckCircle size={13} /> Approve
                    </button>
                    <button onClick={() => actLeave(l.id, "reject")} className="btn-ghost text-[var(--danger)] text-xs" data-testid={`reject-${l.id}`}>
                      <X size={13} /> Reject
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Corrections */}
        <div className="card-flat" data-testid="corrections-card">
          <div className="overline mb-3">ATTENDANCE CORRECTIONS · {corrections.length} PENDING</div>
          {corrections.length === 0 && <div className="text-sm text-[var(--ink-3)] py-4 text-center">No correction requests waiting for a decision. When someone asks to change a check-in or check-out time, the request appears here.</div>}
          <div className="space-y-2">
            {corrections.map((c) => (
              <div key={c.id} className="border border-[var(--line-soft)] p-3" data-testid={`corr-${c.id}`}>
                <div className="font-semibold">{c.employee_name}</div>
                <div className="text-xs font-mono text-[var(--ink-2)]">{formatDate(c.date)}
                  {c.requested_check_in ? ` · in ${fmtT(c.requested_check_in)}` : ""}
                  {c.requested_check_out ? ` · out ${fmtT(c.requested_check_out)}` : ""}
                </div>
                <div className="text-xs text-[var(--ink-2)] mt-1">“{c.reason}”</div>
                {canWrite && (
                  <div className="flex gap-2 mt-2">
                    <button onClick={() => reviewCorr(c.id, "approved")} className="btn-primary bg-[var(--success)] text-xs" data-testid={`corr-approve-${c.id}`}>
                      <CheckCircle size={13} /> Approve
                    </button>
                    <button onClick={() => reviewCorr(c.id, "rejected")} className="btn-ghost text-[var(--danger)] text-xs" data-testid={`corr-reject-${c.id}`}>
                      <X size={13} /> Reject
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Site visit approvals (existing flow, preserved) */}
      <div className="card-flat" data-testid="site-approvals-card">
        <div className="overline mb-3">SITE VISIT / OUT-OF-FENCE APPROVALS · {pendingSite.length} PENDING</div>
        {pendingSite.length === 0 && <div className="text-sm text-[var(--ink-3)] py-4 text-center">Nothing waiting. Site visits and check-ins made outside the site geofence appear here for approval.</div>}
        <div className="space-y-2">
          {pendingSite.map((r) => (
            <div key={r.id} className="flex flex-wrap items-center gap-3 border border-[var(--line-soft)] p-3" data-testid={`site-req-${r.id}`}>
              <div className="flex-1 min-w-[240px]">
                <div className="font-semibold">{r.employee_name}</div>
                <div className="text-xs font-mono text-[var(--ink-2)]">
                  {formatDate(r.date)} · {fmtT(r.check_in)}
                  {r.geo_distance_m && r.geo_inside === false ? ` · ${Math.round(r.geo_distance_m)}m outside fence` : ""}
                </div>
                <div className="text-xs text-[var(--ink-2)] mt-1">
                  {r.site_location && <>📍 {r.site_location} · </>}
                  {r.site_reason && <>“{r.site_reason}”</>}
                </div>
              </div>
              {canWrite && (
                <>
                  <button onClick={() => actSite(r.id, "approve")} className="btn-primary bg-[var(--success)] text-xs" data-testid={`site-approve-${r.id}`}>
                    <CheckCircle size={13} /> Approve
                  </button>
                  <button onClick={() => actSite(r.id, "reject")} className="btn-ghost text-[var(--danger)] text-xs" data-testid={`site-reject-${r.id}`}>
                    <X size={13} /> Reject
                  </button>
                </>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ==================================================
   Setup — per-employee shift/salary + short leave + late fine config
   ================================================== */
function SetupTab({ policy, onPolicySaved }) {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-6" data-testid="setup-tab">
      <div className="space-y-6">
        <EmployeeSetupCard />
        <ShortLeaveCard />
      </div>
      <div className="space-y-6">
        <LateConfigCard policy={policy} onSaved={onPolicySaved} />
        <ManualAttendanceCard />
      </div>
    </div>
  );
}

function EmployeeSetupCard() {
  const { hasPerm } = useAuth();
  const canPayroll = hasPerm("payroll.read") || hasPerm("payroll.create");
  const [emps, setEmps] = useState([]);
  const [sel, setSel] = useState("");
  const [cfg, setCfg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [savedAt, setSavedAt] = useState(null);

  useEffect(() => {
    api.get("/employees").then((r) => setEmps((r.data || []).filter((e) => e.employment_status !== "terminated"))).catch((e) => toast.error(e?.response?.data?.detail || "Could not load employees"));
  }, []);
  useEffect(() => {
    if (!sel) { setCfg(null); return; }
    api.get(`/attendance/employees/${sel}/config`).then((r) => setCfg({
      shift_start: r.data.shift_start || "10:00",
      shift_end: r.data.shift_end || "19:00",
      grace_minutes: r.data.grace_minutes ?? "",
      weekly_offs: r.data.weekly_offs,
      ...(canPayroll ? {
        monthly_salary: r.data.monthly_salary || 0,
        payroll_basis_days: r.data.payroll_basis_days || 30,
      } : {}),
      net_monthly_structure: r.data.net_monthly_structure,
      effective_monthly_salary: r.data.effective_monthly_salary,
      name: r.data.name,
    })).catch((e) => toast.error(e?.response?.data?.detail || "Could not load salary details"));
  }, [sel, canPayroll]);

  const toggleOff = (v) => setCfg((c) => {
    const cur = c.weekly_offs == null ? [] : c.weekly_offs;
    return { ...c, weekly_offs: cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v] };
  });

  const save = async () => {
    if (!sel) { toast.error("Select an employee"); return; }
    setBusy(true);
    try {
      const payload = {
        shift_start: cfg.shift_start, shift_end: cfg.shift_end,
        grace_minutes: cfg.grace_minutes === "" ? null : Number(cfg.grace_minutes),
        weekly_offs: cfg.weekly_offs,
      };
      if (canPayroll) {
        payload.monthly_salary = Number(cfg.monthly_salary) || 0;
        payload.payroll_basis_days = Number(cfg.payroll_basis_days) || 30;
      }
      await api.put(`/attendance/employees/${sel}/config`, payload);
      setSavedAt(Date.now());
      setTimeout(() => setSavedAt(null), 2500);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Failed to save");
    } finally { setBusy(false); }
  };

  const empLabel = (e) => `${e.first_name || ""} ${e.last_name || ""}`.trim() || e.employee_id || e.id;

  return (
    <div className="card-flat space-y-3" data-testid="employee-setup-card">
      <div className="flex items-center justify-between">
        <div className="overline">EMPLOYEE SHIFT, WEEKLY-OFF{canPayroll ? " & SALARY" : ""}</div>
        {savedAt && <span className="text-xs text-[var(--success)] font-mono">SAVED</span>}
      </div>
      <select aria-label="Sel" className="input-flat w-full" value={sel} onChange={(e) => setSel(e.target.value)} data-testid="setup-employee-select">
        <option value="">Select employee…</option>
        {emps.map((e) => <option key={e.id} value={e.id}>{empLabel(e)} — {e.department || "Staff"}</option>)}
      </select>
      {cfg && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Shift start"><input type="time" className="input-flat w-full" value={cfg.shift_start} onChange={(e) => setCfg({ ...cfg, shift_start: e.target.value })} aria-label="Shift start" data-testid="setup-shift-start" /></Field>
            <Field label="Shift end"><input type="time" aria-label="Shift end" className="input-flat w-full" value={cfg.shift_end} onChange={(e) => setCfg({ ...cfg, shift_end: e.target.value })} /></Field>
            <Field label="Grace (min · blank = policy)"><input placeholder="0" type="number" min="0" className="input-flat w-full" value={cfg.grace_minutes} onChange={(e) => setCfg({ ...cfg, grace_minutes: e.target.value })} data-testid="setup-grace" /></Field>
            {canPayroll && <Field label="Payroll basis days"><input placeholder="0" type="number" min="0" className="input-flat w-full" value={cfg.payroll_basis_days} onChange={(e) => setCfg({ ...cfg, payroll_basis_days: e.target.value })} data-testid="setup-basis" /></Field>}
            {canPayroll && <Field label="Flat monthly salary (₹)"><input placeholder="0.00" type="number" min="0" className="input-flat w-full" value={cfg.monthly_salary} onChange={(e) => setCfg({ ...cfg, monthly_salary: e.target.value })} data-testid="setup-monthly-salary" /></Field>}
            {canPayroll && <Field label="Effective salary used">
              <div className="input-flat w-full bg-[var(--surface-2)] font-mono text-sm">{inr(cfg.net_monthly_structure > 0 ? cfg.net_monthly_structure : cfg.monthly_salary)}</div>
            </Field>}
          </div>
          {canPayroll && <div className="text-[11px] text-[var(--ink-3)]">
            If a detailed salary structure exists on the employee profile, its net monthly is used;
            otherwise the flat monthly salary above applies.
          </div>}
          <div>
            <div className="text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">
              Weekly offs <span className="text-[var(--ink-3)] normal-case">(per-employee override · blank = org policy)</span>
            </div>
            <div className="flex gap-1.5 flex-wrap" data-testid="setup-weekly-offs">
              {WEEKDAYS.map((d) => (
                <button key={d.v} type="button" onClick={() => toggleOff(d.v)}
                  className={`px-3 py-1.5 text-xs font-mono border ${cfg.weekly_offs != null && cfg.weekly_offs.includes(d.v)
                    ? "bg-[var(--ink)] text-white border-[var(--ink)]" : "border-[var(--line)] text-[var(--ink-2)]"}`}
                  data-testid={`weekly-off-${d.v}`}>{d.l}</button>
              ))}
              <button type="button" onClick={() => setCfg({ ...cfg, weekly_offs: null })}
                className="px-3 py-1.5 text-xs font-mono border border-[var(--line)] text-[var(--ink-3)] rounded-md">
                Use policy
              </button>
            </div>
          </div>
          <button onClick={save} disabled={busy} className="btn-primary text-xs" data-testid="setup-save">
            {busy ? "Saving…" : "Save configuration"}
          </button>
        </>
      )}
    </div>
  );
}

function ShortLeaveCard() {
  const [emps, setEmps] = useState([]);
  const [form, setForm] = useState({ employee_id: "", date: "", hours: 1, reason: "" });
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState(false);
  useEffect(() => { api.get("/employees").then((r) => setEmps((r.data || []).filter((e) => e.employment_status !== "terminated"))).catch(() => {}); }, []);
  const save = async () => {
    if (!form.employee_id) { toast.error("Select an employee"); return; }
    if (!form.date) { toast.error("Pick a date"); return; }
    if (!form.hours || form.hours <= 0) { toast.error("Hours must be > 0"); return; }
    setBusy(true);
    try {
      await api.post("/attendance/short-leave", { ...form, hours: Number(form.hours) });
      setOk(true); setTimeout(() => setOk(false), 2500);
      setForm((f) => ({ ...f, reason: "", hours: 1 }));
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not record the short leave");
    } finally { setBusy(false); }
  };
  const empLabel = (e) => `${e.first_name || ""} ${e.last_name || ""}`.trim() || e.employee_id || e.id;
  return (
    <div className="card-flat space-y-3" data-testid="short-leave-card">
      <div className="flex items-center justify-between">
        <div className="overline">SHORT / HOURLY LEAVE</div>
        {ok && <span className="text-xs text-[var(--success)] font-mono">RECORDED</span>}
      </div>
      <div className="text-[11px] text-[var(--ink-3)]">
        Record a few hours off on a day. Salary deducts <b>hourly-rate × hours</b> (hourly rate = per-day ÷ full-day hours).
      </div>
      <SearchSelect className="input-flat w-full" value={form.employee_id} onChange={(e) => setForm({ ...form, employee_id: e.target.value })} data-testid="sl-employee">
        <option value="">Select employee…</option>
        {emps.map((e) => <option key={e.id} value={e.id}>{empLabel(e)} — {e.department || "Staff"}</option>)}
      </SearchSelect>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Date"><input type="date" className="input-flat w-full" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} aria-label="Date" data-testid="sl-date" /></Field>
        <Field label="Hours"><input placeholder="0" type="number" min="0.5" step="0.5" className="input-flat w-full" value={form.hours} onChange={(e) => setForm({ ...form, hours: e.target.value })} data-testid="sl-hours" /></Field>
      </div>
      <input className="input-flat w-full" placeholder="Reason (optional) — e.g. doctor visit" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} data-testid="sl-reason" />
      <button onClick={save} disabled={busy} className="btn-primary text-xs" data-testid="sl-save">
        <Plus size={13} /> {busy ? "Saving…" : "Record short leave"}
      </button>
    </div>
  );
}

function LateConfigCard({ policy, onSaved }) {
  const [p, setP] = useState(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [savedAt, setSavedAt] = useState(null);
  useEffect(() => {
    if (policy) setP({ ...policy });
    else api.get("/attendance/policy").then((r) => setP(r.data)).catch((e) => toast.error(e?.response?.data?.detail || "Could not load attendance policy"));
  }, [policy]);
  if (!p) return <div className="skeleton h-48 w-full" />;
  const cats = p.late_reason_categories || [];
  const addCat = () => {
    const key = input.trim().toLowerCase().replace(/\s+/g, "_");
    if (key && !cats.includes(key)) setP({ ...p, late_reason_categories: [...cats, key] });
    setInput("");
  };
  const save = async () => {
    setBusy(true);
    try {
      await api.put("/attendance/policy", {
        ...p,
        grace_minutes: Number(p.grace_minutes) || 0,
        late_fine_amount: Number(p.late_fine_amount) || 0,
        late_fine_daily_cap: Number(p.late_fine_daily_cap) || 0,
      });
      setSavedAt(Date.now()); setTimeout(() => setSavedAt(null), 2500);
      onSaved && onSaved();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Failed to save");
    } finally { setBusy(false); }
  };
  return (
    <div className="card-flat space-y-3" data-testid="late-config-card">
      <div className="flex items-center justify-between">
        <div className="overline">LATE FINE, GRACE & CATEGORIES</div>
        {savedAt && <span className="text-xs text-[var(--success)] font-mono">SAVED</span>}
      </div>
      <div className="border border-[var(--warning)] bg-[var(--warning-soft)] p-3 space-y-3">
        <label className="flex items-center gap-2 text-sm cursor-pointer select-none">
          <input type="checkbox" checked={!!p.late_fine_enabled}
            onChange={(e) => setP({ ...p, late_fine_enabled: e.target.checked })}
            className="accent-[var(--accent)] w-4 h-4" data-testid="late-fine-toggle" />
          <span className="font-semibold">Enable ₹ late fine per occurrence</span>
        </label>
        <div className="text-[11px] text-[var(--warning)]">
          A late arrival is <b>never</b> auto-converted to half-day. Approving a late arrival waives its fine; rejecting keeps it.
        </div>
        {p.late_fine_enabled && (
          <div className="grid grid-cols-3 gap-2">
            <Field label="Fine / occurrence (₹)"><input placeholder="0.00" type="number" min="0" className="input-flat w-full" value={p.late_fine_amount ?? 100} onChange={(e) => setP({ ...p, late_fine_amount: e.target.value })} data-testid="late-fine-amount" /></Field>
            <Field label="Max / day (₹, 0=∞)"><input placeholder="0" type="number" min="0" className="input-flat w-full" value={p.late_fine_daily_cap ?? 500} onChange={(e) => setP({ ...p, late_fine_daily_cap: e.target.value })} data-testid="late-fine-cap" /></Field>
            <Field label="Grace (min)"><input placeholder="0" type="number" min="0" className="input-flat w-full" value={p.grace_minutes ?? 15} onChange={(e) => setP({ ...p, grace_minutes: e.target.value })} data-testid="late-grace" /></Field>
          </div>
        )}
      </div>
      <div>
        <div className="text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">Late reason categories</div>
        <div className="flex flex-wrap gap-1.5 mb-2" data-testid="late-cats">
          {cats.map((c) => (
            <span key={c} className="inline-flex items-center gap-1 px-2 py-1 text-xs bg-[var(--hover)] text-[#5F5A4B] font-mono">
              {capWords(c)}
              <button onClick={() => setP({ ...p, late_reason_categories: cats.filter((x) => x !== c) })}
                className="-my-2 -mr-1.5 p-2 sm:m-0 sm:p-0 text-[var(--ink-3)] hover:text-[var(--danger)]" aria-label={`Remove ${capWords(c)}`}><X size={11} /></button>
            </span>
          ))}
        </div>
        <div className="flex gap-2">
          <input className="input-flat flex-1" placeholder="Add category — e.g. Public Transport" value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addCat(); } }}
            data-testid="late-cat-input" />
          <button onClick={addCat} className="btn-ghost text-xs" data-testid="late-cat-add"><Plus size={13} /> Add</button>
        </div>
      </div>
      <Field label="If fine system is OFF and a late arrival is REJECTED, deduct">
        <select aria-label="Late rejection penalty" className="input-flat w-full" value={p.late_rejection_penalty || "half_day"}
          onChange={(e) => setP({ ...p, late_rejection_penalty: e.target.value })} data-testid="late-penalty-select">
          <option value="half_day">Half day (0.5 day)</option>
          <option value="full_day">Full day (1 day)</option>
          <option value="none">No deduction (warning only)</option>
        </select>
      </Field>
      <button onClick={save} disabled={busy} className="btn-primary text-xs" data-testid="late-config-save">
        <Gear size={13} /> {busy ? "Saving…" : "Save late settings"}
      </button>
    </div>
  );
}

function ManualAttendanceCard() {
  const [emps, setEmps] = useState([]);
  const [meta, setMeta] = useState(null);
  const [form, setForm] = useState({ employee_id: "", date: "", status: "present", in_time: "", out_time: "", notes: "" });
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState(false);
  useEffect(() => {
    api.get("/employees").then((r) => setEmps((r.data || []).filter((e) => e.employment_status !== "terminated"))).catch((e) => toast.error(e?.response?.data?.detail || "Could not load employees"));
    api.get("/attendance/meta").then((r) => setMeta(r.data)).catch((e) => toast.error(e?.response?.data?.detail || "Could not load attendance options"));
  }, []);
  const save = async () => {
    if (!form.employee_id || !form.date) { toast.error("Employee and date are required"); return; }
    setBusy(true);
    try {
      const payload = {
        employee_id: form.employee_id, date: form.date, status: form.status,
        notes: form.notes || null,
      };
      if (form.in_time) payload.check_in = `${form.date}T${form.in_time}:00+05:30`;
      if (form.out_time) payload.check_out = `${form.date}T${form.out_time}:00+05:30`;
      await api.post("/attendance/manual", payload);
      setOk(true); setTimeout(() => setOk(false), 2500);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not save the attendance entry");
    } finally { setBusy(false); }
  };
  const empLabel = (e) => `${e.first_name || ""} ${e.last_name || ""}`.trim() || e.employee_id || e.id;
  return (
    <div className="card-flat space-y-3" data-testid="manual-attendance-card">
      <div className="flex items-center justify-between">
        <div className="overline">MANUAL ATTENDANCE ENTRY</div>
        {ok && <span className="text-xs text-[var(--success)] font-mono">SAVED</span>}
      </div>
      <SearchSelect className="input-flat w-full" value={form.employee_id} onChange={(e) => setForm({ ...form, employee_id: e.target.value })} data-testid="manual-employee">
        <option value="">Select employee…</option>
        {emps.map((e) => <option key={e.id} value={e.id}>{empLabel(e)} — {e.department || "Staff"}</option>)}
      </SearchSelect>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Date"><input type="date" className="input-flat w-full" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} aria-label="Date" data-testid="manual-date" /></Field>
        <Field label="Status">
          <select aria-label="Status" className="input-flat w-full" value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value })} data-testid="manual-status">
            {(meta?.statuses || ["present", "absent", "half_day", "leave"]).map((s) => <option key={s} value={s}>{capWords(s)}</option>)}
          </select>
        </Field>
        <Field label="Check-in (optional)"><input type="time" aria-label="Check-in time (optional)" className="input-flat w-full" value={form.in_time} onChange={(e) => setForm({ ...form, in_time: e.target.value })} /></Field>
        <Field label="Check-out (optional)"><input type="time" aria-label="Check-out time (optional)" className="input-flat w-full" value={form.out_time} onChange={(e) => setForm({ ...form, out_time: e.target.value })} /></Field>
      </div>
      <input className="input-flat w-full" placeholder="Notes (optional)" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
      <button onClick={save} disabled={busy} className="btn-primary text-xs" data-testid="manual-save">
        <ClipboardText size={13} /> {busy ? "Saving…" : "Save attendance"}
      </button>
    </div>
  );
}

function Field({ label, children }) {
  return (
    <div>
      <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">{label}</label>
      {children}
    </div>
  );
}

/* ==================================================
   Geo & Policy — Admin configuration (preserved)
   ================================================== */
function GeoPolicyTab({ projects }) {
  const [policy, setPolicy] = useState(null);
  const [locations, setLocations] = useState([]);
  const [saving, setSaving] = useState(false);
  const [savedAt, setSavedAt] = useState(null);
  const [locForm, setLocForm] = useState({
    name: "", kind: "office", lat: "", lng: "", radius_m: 150, project_id: "", address: "",
  });
  const [locBusy, setLocBusy] = useState(false);
  const [gpsBusy, setGpsBusy] = useState(false);

  const load = async () => {
    const [p, l] = await Promise.all([
      api.get("/attendance/policy"),
      api.get("/attendance/locations"),
    ]);
    setPolicy(p.data); setLocations(l.data);
  };
  useEffect(() => { load(); }, []);

  const setP = (patch) => setPolicy((p) => ({ ...p, ...patch }));

  const savePolicy = async () => {
    setSaving(true);
    try {
      const payload = {
        ...policy,
        office_start: policy.office_start, office_end: policy.office_end,
        grace_minutes: Number(policy.grace_minutes) || 0,
        monthly_paid_leave_allowance: policy.monthly_paid_leave_allowance === "" || policy.monthly_paid_leave_allowance == null
          ? 1 : Math.min(31, Math.max(0, Math.round(Number(policy.monthly_paid_leave_allowance)))),
        half_day_min_hours: Number(policy.half_day_min_hours) || 4,
        full_day_min_hours: Number(policy.full_day_min_hours) || 8,
        weekly_off_days: policy.weekly_off_days || [6],
        holidays: policy.holidays || [],
        geo_fencing_enabled: !!policy.geo_fencing_enabled,
        require_geo_for_office: !!policy.require_geo_for_office,
        approval_required_when_outside: !!policy.approval_required_when_outside,
        default_office_lat: policy.default_office_lat === "" ? null : policy.default_office_lat,
        default_office_lng: policy.default_office_lng === "" ? null : policy.default_office_lng,
        default_office_radius_m: Number(policy.default_office_radius_m) || 150,
        max_gps_accuracy_m: Number(policy.max_gps_accuracy_m) || 100,
        require_late_reason: !!policy.require_late_reason,
      };
      await api.put("/attendance/policy", payload);
      setSavedAt(Date.now());
      setTimeout(() => setSavedAt(null), 2500);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Failed to save policy");
    } finally { setSaving(false); }
  };

  const captureMyLocation = (target) => {
    if (!navigator.geolocation) { toast.error("Geolocation not supported"); return; }
    setGpsBusy(true);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        const lat = Number(p.coords.latitude.toFixed(6));
        const lng = Number(p.coords.longitude.toFixed(6));
        if (target === "policy") setP({ default_office_lat: lat, default_office_lng: lng });
        else setLocForm((f) => ({ ...f, lat, lng }));
        setGpsBusy(false);
      },
      (err) => { toast.error(err.message || "Could not fetch GPS"); setGpsBusy(false); },
      { enableHighAccuracy: true, timeout: 8000 },
    );
  };

  const addLocation = async (e) => {
    e.preventDefault();
    if (!locForm.name.trim() || locForm.lat === "" || locForm.lng === "") {
      toast.error("Name, latitude and longitude are required"); return;
    }
    setLocBusy(true);
    try {
      await api.post("/attendance/locations", {
        name: locForm.name.trim(), kind: locForm.kind,
        lat: Number(locForm.lat), lng: Number(locForm.lng),
        radius_m: Number(locForm.radius_m) || 150,
        project_id: locForm.project_id || null,
        address: locForm.address || null, is_active: true,
      });
      setLocForm({ name: "", kind: "office", lat: "", lng: "", radius_m: 150, project_id: "", address: "" });
      load();
    } catch (e2) {
      toast.error(e2?.response?.data?.detail || "Failed to add location");
    } finally { setLocBusy(false); }
  };

  const deleteLocation = async (id) => {
    if (!await confirmAction("Remove this geofence location?")) return;
    await api.delete(`/attendance/locations/${id}`);
    load();
  };

  if (!policy) return <div className="skeleton h-64 w-full" />;

  const KIND_LABELS = { office: "Office", site: "Project Site", warehouse: "Warehouse", client: "Client", vendor: "Vendor" };

  return (
    <div className="space-y-6" data-testid="geo-policy-tab">
      {/* -------- Leave policy (most used setting first) -------- */}
      <div className="space-y-2">
        <LeaveAllowance value={policy.monthly_paid_leave_allowance ?? 1}
                        onChange={(v) => setP({ monthly_paid_leave_allowance: v })} />
        <div className="flex items-center justify-end gap-2">
          {savedAt && <span className="text-xs text-[var(--success)] font-mono">SAVED</span>}
          <button onClick={savePolicy} disabled={saving} className="btn-primary text-xs" data-testid="save-leave-policy-btn">
            {saving ? "Saving…" : "Save leave policy"}
          </button>
        </div>
      </div>

      {/* -------- Interactive geofence map -------- */}
      <div className="card-flat">
        <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
          <div className="overline">GEOFENCE MAP</div>
          <button type="button" onClick={() => captureMyLocation("policy")} disabled={gpsBusy}
                  className="btn-ghost text-xs" data-testid="map-use-my-location">
            <MapPin size={13} /> {gpsBusy ? "Locating…" : "Use my current location"}
          </button>
        </div>
        <GeoFenceMap
          lat={policy.default_office_lat}
          lng={policy.default_office_lng}
          radius={policy.default_office_radius_m}
          locations={locations}
          onPick={(la, ln) => setP({ default_office_lat: la, default_office_lng: ln })}
          height={340}
        />
        <p className="text-[11px] text-[var(--ink-3)] mt-2 leading-relaxed">
          Click anywhere on the map or drag the pin to set the <b>default office fence</b>.
          The green circle is the office fence; dashed blue circles are saved geofence
          locations. Switch between Map and Satellite at the top right. Use <b>current location</b> to drop the pin where you are standing.
        </p>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
      {/* -------- Policy editor -------- */}
      <div className="card-flat space-y-4">
        <div className="flex items-center justify-between">
          <div className="overline">ATTENDANCE POLICY</div>
          <div className="flex items-center gap-2">
            {savedAt && <span className="text-xs text-[var(--success)] font-mono">SAVED</span>}
            <button onClick={savePolicy} disabled={saving} className="btn-primary text-xs" data-testid="save-policy-btn">
              {saving ? "Saving…" : "Save policy"}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">Office start</label>
            <input type="time" aria-label="Office start" className="input-flat w-full" value={policy.office_start || "10:00"}
                   onChange={(e) => setP({ office_start: e.target.value })} data-testid="policy-office-start" />
          </div>
          <div>
            <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">Office end</label>
            <input type="time" aria-label="Office end" className="input-flat w-full" value={policy.office_end || "19:00"}
                   onChange={(e) => setP({ office_end: e.target.value })} />
          </div>
          <div>
            <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">Grace (minutes)</label>
            <input placeholder="0" type="number" min="0" className="input-flat w-full" value={policy.grace_minutes ?? 15}
                   onChange={(e) => setP({ grace_minutes: e.target.value })} data-testid="policy-grace" />
          </div>
          <div>
            <label className="block text-[10px] font-mono uppercase text-[var(--ink-2)] mb-1">Max GPS accuracy (m)</label>
            <input placeholder="0" type="number" min="0" className="input-flat w-full" value={policy.max_gps_accuracy_m ?? 100}
                   onChange={(e) => setP({ max_gps_accuracy_m: e.target.value })} data-testid="policy-accuracy" />
          </div>
        </div>

        <div className="space-y-2 pt-1">
          {[
            ["geo_fencing_enabled", "Enable geo-fencing for check-ins"],
            ["require_geo_for_office", "Require GPS for office check-in"],
            ["approval_required_when_outside", "Allow \u201cRequest approval\u201d when outside a fence"],
            ["require_late_reason", "Require a reason for late check-ins"],
          ].map(([key, label]) => (
            <label key={key} className="flex items-center gap-2 text-sm cursor-pointer select-none">
              <input type="checkbox" checked={!!policy[key]}
                     onChange={(e) => setP({ [key]: e.target.checked })}
                     data-testid={`policy-${key}`} className="accent-[var(--accent)] w-4 h-4" />
              {label}
            </label>
          ))}
        </div>

        <div className="border-t border-[var(--line-soft)] pt-3">
          <div className="overline mb-2">DEFAULT OFFICE FENCE (fallback)</div>
          <div className="grid grid-cols-3 gap-2">
            <input type="number" min="0" step="any" className="input-flat" placeholder="Latitude"
                   value={policy.default_office_lat ?? ""}
                   onChange={(e) => setP({ default_office_lat: e.target.value === "" ? "" : Number(e.target.value) })}
                   data-testid="policy-office-lat" />
            <input type="number" min="0" step="any" className="input-flat" placeholder="Longitude"
                   value={policy.default_office_lng ?? ""}
                   onChange={(e) => setP({ default_office_lng: e.target.value === "" ? "" : Number(e.target.value) })}
                   data-testid="policy-office-lng" />
            <input type="number" min="0" className="input-flat" placeholder="Radius m"
                   value={policy.default_office_radius_m ?? 150}
                   onChange={(e) => setP({ default_office_radius_m: e.target.value })} />
          </div>
          <button type="button" onClick={() => captureMyLocation("policy")} disabled={gpsBusy}
                  className="btn-ghost text-xs mt-2" data-testid="policy-use-my-location">
            📍 {gpsBusy ? "Locating…" : "Use my current location"}
          </button>
        </div>
      </div>

      {/* -------- Locations manager -------- */}
      <div className="space-y-4">
        <form onSubmit={addLocation} className="card-flat space-y-3" data-testid="add-location-form">
          <div className="overline">ADD GEOFENCE LOCATION</div>
          <div className="grid grid-cols-2 gap-2">
            <input className="input-flat" placeholder="Name — e.g. Head Office" value={locForm.name}
                   onChange={(e) => setLocForm({ ...locForm, name: e.target.value })} data-testid="loc-name" />
            <select aria-label="Location type" className="input-flat" value={locForm.kind}
                    onChange={(e) => setLocForm({ ...locForm, kind: e.target.value })} data-testid="loc-kind">
              {Object.entries(KIND_LABELS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
            <input type="number" min="0" step="any" className="input-flat" placeholder="Latitude" value={locForm.lat}
                   onChange={(e) => setLocForm({ ...locForm, lat: e.target.value })} data-testid="loc-lat" />
            <input type="number" min="0" step="any" className="input-flat" placeholder="Longitude" value={locForm.lng}
                   onChange={(e) => setLocForm({ ...locForm, lng: e.target.value })} data-testid="loc-lng" />
            <input type="number" min="0" className="input-flat" placeholder="Radius (m)" value={locForm.radius_m}
                   onChange={(e) => setLocForm({ ...locForm, radius_m: e.target.value })} data-testid="loc-radius" />
            {locForm.kind === "site" && (
              <SearchSelect className="input-flat" value={locForm.project_id}
                      onChange={(e) => setLocForm({ ...locForm, project_id: e.target.value })} data-testid="loc-project">
                <option value="">Link project (optional)…</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </SearchSelect>
            )}
          </div>
          <input className="input-flat w-full" placeholder="Address (optional)" value={locForm.address}
                 onChange={(e) => setLocForm({ ...locForm, address: e.target.value })} />
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => captureMyLocation("form")} disabled={gpsBusy}
                    className="btn-ghost text-xs" data-testid="loc-use-my-location">
              📍 {gpsBusy ? "Locating…" : "Use my location"}
            </button>
            <button type="submit" disabled={locBusy} className="btn-primary text-xs ml-auto" data-testid="loc-add-btn">
              <Plus size={12} /> Add location
            </button>
          </div>
        </form>

        <div className="card-flat" data-testid="locations-list">
          <div className="overline mb-3">GEOFENCED LOCATIONS · {locations.length}</div>
          {locations.length === 0 && (
            <div className="text-sm text-[var(--ink-3)] py-6 text-center">
              No geofences yet. While geo-fencing is enabled, out-of-fence check-ins
              go for approval — add a location here or set the default office fence,
              or disable geo-fencing in the policy.
            </div>
          )}
          <div className="space-y-2">
            {locations.map((l) => (
              <div key={l.id} className="flex items-center gap-3 border border-[var(--line-soft)] p-2.5" data-testid={`loc-${l.id}`}>
                <span className="text-[10px] font-mono uppercase tracking-wider px-2 py-0.5 bg-[var(--hover)] text-[#5F5A4B]">
                  {KIND_LABELS[l.kind] || l.kind}
                </span>
                <div className="flex-1 min-w-0">
                  <div className="text-sm font-semibold truncate">{l.name}</div>
                  <div className="text-[11px] font-mono text-[var(--ink-2)]">
                    {Number(l.lat).toFixed(4)}, {Number(l.lng).toFixed(4)} · {l.radius_m}m radius
                  </div>
                </div>
                <button onClick={() => deleteLocation(l.id)} aria-label={`Delete ${l.name}`} className="btn-ghost text-[var(--danger)] px-2"
                        data-testid={`loc-delete-${l.id}`}>
                  <X size={14} />
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
    </div>
  );
}

function TabBtn({ id, tab, setTab, label }) {
  return (
    <button type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)} data-testid={`tab-${id}`}
      className={`px-4 py-2.5 text-sm border-b-2 -mb-px transition whitespace-nowrap ${tab === id
        ? "border-[var(--accent)] text-[var(--accent-strong)] font-semibold"
        : "border-transparent text-[var(--ink-2)] hover:text-[var(--ink)]"}`}>
      {label}
    </button>
  );
}

function MonthPicker({ ym, setYm }) {
  const months = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
  return (
    <div className="flex items-center gap-2">
      <select aria-label="Month" className="input-flat" value={ym.m} onChange={(e) => setYm({ ...ym, m: Number(e.target.value) })}>
        {months.map((mn, i) => <option key={mn} value={i+1}>{mn}</option>)}
      </select>
      <input placeholder="YYYY" type="number" aria-label="Year" min="2000" max="2100" className="input-flat w-24" value={ym.y} onChange={(e) => setYm({ ...ym, y: Number(e.target.value) })} />
    </div>
  );
}

function LeaveStatus({ s }) {
  const col = { pending: "#B87500", approved: "#1D633E", rejected: "#B22B22", cancelled: "#5C5C5C" }[s] || "#5C5C5C";
  return <span className="status-chip" style={{ background: `${col}15`, color: col }}>{s}</span>;
}


/** This month's leave: one free leave, the rest deducted (no yearly quotas). */
function MyLeaveMonth({ summary, ym }) {
  const month = new Date(ym.y, ym.m - 1, 1).toLocaleString("en-IN", { month: "long", year: "numeric" });
  const free = Number(summary?.monthly_paid_leave_allowance ?? 1);
  const used = Number(summary?.paid_leave_allowance_used || 0) + Number(summary?.excess_ordinary_leave_days || 0);
  const extra = Number(summary?.excess_ordinary_leave_days || 0);
  const autoPL = Number(summary?.summary?.auto_paid_leave || 0);
  const perDay = Number(summary?.per_day_rate || 0);
  return (
    <div className="card-flat" data-testid="my-leave-balance">
      <div className="overline mb-3">MY LEAVE · {month}</div>
      <div className="flex items-center justify-between border-b border-[var(--line-soft)] py-2 text-sm">
        <span>Free leave this month</span><span className="font-semibold tabular-nums">{free}</span>
      </div>
      <div className="flex items-center justify-between border-b border-[var(--line-soft)] py-2 text-sm">
        <span>Leave taken</span><span className="font-semibold tabular-nums">{used}</span>
      </div>
      {autoPL > 0 && (
        <div className="flex items-center justify-between border-b border-[var(--line-soft)] py-2 text-sm">
          <span className="text-[var(--ink-2)]">Auto-counted as paid leave</span>
          <span className="font-semibold tabular-nums" style={{ color: "#1a7f5a" }}>
            {autoPL} day{autoPL === 1 ? "" : "s"}
          </span>
        </div>
      )}
      <div className="flex items-center justify-between py-2 text-sm">
        <span>Deducted from salary</span>
        <span className={`font-semibold tabular-nums ${extra > 0 ? "text-[var(--danger)]" : ""}`}>
          {extra} day{extra === 1 ? "" : "s"}{extra > 0 && perDay ? ` · ₹${Math.round(extra * perDay).toLocaleString("en-IN")}` : ""}
        </span>
      </div>
    </div>
  );
}

/** Company-wide monthly paid leave, with a worked salary example. */
function LeaveAllowance({ value, onChange }) {
  const n = value === "" ? "" : Number(value);
  const allowance = n === "" ? 1 : Math.max(0, n);
  const perDay = 24000 / 30;
  const money = (x) => `₹${x.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  return (
    <section className="rounded-xl border border-[var(--line)] bg-[var(--surface-2)] p-4 space-y-3" data-testid="leave-policy">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h3 className="font-display font-bold text-lg mr-auto">Leave policy</h3>
        <label className="flex items-center gap-2 text-sm">
          Every employee gets
          <input placeholder="0" type="number" min="0" max="31" step="1" className="input-flat !w-16 text-center font-semibold"
                 value={value} onChange={(e) => onChange(e.target.value)} aria-label="Paid leaves per month"
                 data-testid="policy-paid-leave-allowance" />
          paid leave{allowance === 1 ? "" : "s"} per month
        </label>
      </div>
      <ul className="text-xs text-[var(--ink-2)] space-y-1 list-disc ml-4">
        <li>Counts every approved leave day. One leave a month is free; it resets every month and does not carry forward.</li>
        <li>Leave beyond {allowance} in the same month is unpaid and deducted at the employee&apos;s per-day rate.</li>
        <li>Leave marked &quot;unpaid&quot; is always deducted. Maternity, paternity and comp-off are not counted against this allowance.</li>
      </ul>
      <div className="text-xs bg-white border border-[var(--line)] rounded-lg p-3" data-testid="leave-policy-example">
        <div className="font-semibold text-[var(--ink)] mb-1">Example: ₹24,000 monthly salary, 30-day basis ({money(perDay)} per day)</div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-1 text-[var(--ink-2)]">
          {[1, 2, 3].map((k) => {
            const unpaid = Math.max(0, k - allowance);
            return (
              <div key={k}>
                {k} leave{k > 1 ? "s" : ""}: {unpaid === 0
                  ? <span className="text-[var(--success)] font-semibold">no deduction</span>
                  : <span className="text-[var(--danger)] font-semibold">{money(perDay * unpaid)} deducted</span>}
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}
