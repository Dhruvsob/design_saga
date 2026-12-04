import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { useAuth } from "../context/AuthContext";
import api from "../lib/api";
import { forgetWorkspace, isWorkspaceSlug, rememberedWorkspace, rememberWorkspace } from "../lib/workspace";
import { cleanAppCode, cleanRecoveryCode, recoveryCodeReady, twoStepFailure } from "../lib/twoStep";
import { ArrowLeft, DeviceMobile, Eye, EyeSlash, GoogleLogo, LockKey, User, Warning } from "@phosphor-icons/react";

/** The studio this device last signed in to (or `?workspace=<short-name>`),
 *  shown so staff recognise their own workspace on the shared Gamaa sign-in. */
function useWorkspaceBrand() {
  const [params] = useSearchParams();
  const [ws, setWs] = useState(null);
  const asked = params.get("workspace");
  useEffect(() => {
    const slug = isWorkspaceSlug(asked) ? asked : rememberedWorkspace();
    if (!slug) return undefined;
    let alive = true;
    api.get(`/org/public/${slug}`)
      .then(({ data }) => {
        if (!alive) return;
        setWs(data);
        if (asked) rememberWorkspace(slug);
      })
      .catch((e) => { if (e?.response?.status === 404) forgetWorkspace(); });
    return () => { alive = false; };
  }, [asked]);
  const clear = () => { forgetWorkspace(); setWs(null); };
  return [ws, clear];
}

function initialsOf(name) {
  return String(name || "").split(/\s+/).filter(Boolean).slice(0, 2)
    .map((w) => w[0]).join("").toUpperCase() || "G";
}

function extractError(detail, fallback = "Something went wrong.") {
  if (!detail) return fallback;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) {
    return detail.map((e) => (e?.msg ? e.msg : String(e))).join(" · ");
  }
  return typeof detail === "object" ? (detail.msg || fallback) : String(detail);
}

// Only the email or Employee ID is remembered on this device, never the password.
// Storage can be blocked (private mode), so every access is guarded.
const LAST_ID_KEY = "gamaa.login.identifier";
function rememberedIdentifier() {
  try { return window.localStorage.getItem(LAST_ID_KEY) || ""; } catch { return ""; }
}
function storeIdentifier(value) {
  try {
    if (value) window.localStorage.setItem(LAST_ID_KEY, value);
    else window.localStorage.removeItem(LAST_ID_KEY);
  } catch { /* storage unavailable: the field just starts empty next time */ }
}

// Turn a failed sign-in into a sentence the person can act on.
function loginFailure(ex) {
  if (!ex?.response) return "Can't reach the server. Check your internet connection and try again.";
  const status = ex.response.status;
  const detail = ex.response.data?.detail;
  if (status === 401) return "Those details don't match. Check the email or ID and the password, then try again.";
  if (status === 429 || status === 409) return extractError(detail, "Too many attempts. Wait a few minutes and try again.");
  if (status >= 500) return "The server had a problem. Please try again in a moment.";
  return extractError(detail, "Sign-in failed. Please try again.");
}

// Second step of sign-in when two-step sign-in is on (2026-12-04): a code from
// the person's authenticator app, or one of their recovery codes. Six digits
// sign in on their own; a timed-out sign-in goes back to the password.
function TwoStepCode({ twoFactor, onRestart }) {
  const { verifyTwoFactor } = useAuth();
  const [code, setCode] = useState("");
  const [recovery, setRecovery] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const inputRef = useRef(null);
  // After a wrong code, put the cursor back once the box is enabled again.
  useEffect(() => { if (!busy && err) inputRef.current?.focus(); }, [busy, err]);

  const submit = async (value) => {
    if (busy) return;
    setErr("");
    setBusy(true);
    try {
      await verifyTwoFactor(twoFactor.challenge, value);
      window.location.href = "/dashboard";
    } catch (ex) {
      const failure = twoStepFailure(ex);
      if (failure.restart) { onRestart(failure.message); return; }
      setErr(failure.message);
      setCode("");
      setBusy(false);
    }
  };

  const onType = (raw) => {
    setErr("");
    const value = recovery ? cleanRecoveryCode(raw) : cleanAppCode(raw);
    setCode(value);
    if (!recovery && value.length === 6) submit(value);
  };

  const onSubmit = (e) => {
    e.preventDefault();
    if (recovery ? recoveryCodeReady(code) : code.length === 6) submit(code);
    else setErr(recovery ? "Type the whole recovery code, like abcd-efgh." : "Type the 6-digit code from your app.");
  };

  return (
    <div data-testid="two-step-login">
      <div className="overline mb-4 text-[var(--accent-strong)]">Two-step sign-in</div>
      <h1 className="font-display font-bold tracking-tighter text-[2.5rem] leading-[1.1] mb-3 text-[var(--ink)]">
        {recovery ? "Use a recovery code" : "Enter your code"}
      </h1>
      <p className="text-sm text-[var(--ink-2)] leading-relaxed mb-8 max-w-[340px]">
        {twoFactor.method === "google" ? "Google confirmed your account. " : "Your password is right. "}
        {recovery
          ? "Type one of the recovery codes you saved when you set up two-step sign-in. Each works once."
          : "Open the authenticator app on your phone and type the 6-digit code for Gamaa ERP."}
      </p>
      <form onSubmit={onSubmit} className="space-y-3">
        <label className="block">
          <span className="sr-only">{recovery ? "Recovery code" : "6-digit code"}</span>
          <div className="relative">
            <DeviceMobile size={14} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--ink-3)] pointer-events-none" />
            <input
              ref={inputRef}
              className="input-flat w-full pl-9 font-mono tracking-[0.3em] text-lg"
              value={code}
              onChange={(e) => onType(e.target.value)}
              inputMode={recovery ? "text" : "numeric"}
              autoComplete="one-time-code"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              autoFocus
              enterKeyHint="go"
              maxLength={recovery ? 9 : 6}
              placeholder={recovery ? "abcd-efgh" : "123456"}
              disabled={busy}
              data-testid="two-step-login-code"
            />
          </div>
        </label>
        {err && (
          <div className="border border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)] text-xs px-3 py-2 rounded-lg flex items-start gap-2"
               role="alert" data-testid="two-step-login-error">
            <Warning size={13} className="mt-px shrink-0" />
            <span>{err}</span>
          </div>
        )}
        <button type="submit" disabled={busy} className="btn-primary w-full justify-center py-3" style={{ fontSize: 14 }}
                data-testid="two-step-login-btn">
          {busy ? "Checking…" : "Sign in"}
        </button>
        <div className="flex items-center justify-between gap-3 text-xs text-[var(--ink-3)] pt-1">
          <button type="button" className="inline-flex items-center gap-1 underline underline-offset-4 hover:text-[var(--ink)]"
                  onClick={() => onRestart("")} disabled={busy} data-testid="two-step-login-back">
            <ArrowLeft size={12} /> Back
          </button>
          <button type="button" className="underline underline-offset-4 hover:text-[var(--ink)]" disabled={busy}
                  onClick={() => { setRecovery((v) => !v); setCode(""); setErr(""); inputRef.current?.focus(); }}
                  data-testid="two-step-login-switch">
            {recovery ? "Use my authenticator app" : "Lost your phone? Use a recovery code"}
          </button>
        </div>
        <p className="text-xs text-[var(--ink-3)] pt-2">
          No phone and no recovery codes? Ask your studio administrator to reset two-step sign-in for you.
        </p>
      </form>
    </div>
  );
}

// REMINDER: DO NOT HARDCODE THE URL, OR ADD ANY FALLBACKS OR REDIRECT URLS, THIS BREAKS THE AUTH
export default function Login() {
  const { loading, user, loginWithPassword } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  // Set after the password (or Google, via AuthCallback) when two-step sign-in is on.
  const [twoFactor, setTwoFactor] = useState(() => location.state?.twoFactor || null);
  useEffect(() => {
    // The challenge came in router state: drop it from history so a reload or
    // Back does not show a stale code step.
    if (location.state?.twoFactor) navigate(location.pathname + location.search, { replace: true, state: null });
  }, [location.state, location.pathname, location.search, navigate]);
  const [remembered] = useState(() => rememberedIdentifier());
  const [identifier, setIdentifier] = useState(remembered);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [capsOn, setCapsOn] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [ws, clearWs] = useWorkspaceBrand();
  const [logoFailed, setLogoFailed] = useState(false);
  const wsName = ws?.display_name || ws?.name || "";
  const wsLogo = !logoFailed && ws?.branding?.logo_url;
  // "Not you?" only when the ID on screen came from this device's memory.
  const hasRemembered = Boolean(remembered) && identifier === remembered;

  const handleGoogle = () => {
    // REMINDER: DO NOT HARDCODE THE URL, OR ADD ANY FALLBACKS OR REDIRECT URLS, THIS BREAKS THE AUTH
    const redirectUrl = window.location.origin + "/dashboard";
    window.location.href = `https://auth.emergentagent.com/?redirect=${encodeURIComponent(redirectUrl)}`;
  };

  const handlePasswordLogin = async (e) => {
    e.preventDefault();
    const id = identifier.trim();
    setErr("");
    setBusy(true);
    try {
      const result = await loginWithPassword(id, password, ws?.slug);
      storeIdentifier(id);
      if (result?.twoFactor) {
        setPassword("");
        setTwoFactor(result.twoFactor);
        return;
      }
      window.location.href = "/dashboard";
    } catch (ex) {
      setErr(loginFailure(ex));
    } finally {
      setBusy(false);
    }
  };

  const useAnotherId = () => {
    storeIdentifier("");
    setIdentifier("");
    setErr("");
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center" style={{ background: "var(--app)" }}>
        <div className="overline live-dot">LOADING</div>
      </div>
    );
  }

  if (user) {
    window.location.href = "/dashboard";
    return null;
  }

  return (
    <div className="min-h-screen flex flex-col lg:flex-row">

      {/* ===== LEFT PANEL: cream — form ===== */}
      <div
        className="flex flex-col justify-between w-full lg:max-w-[520px] min-h-screen p-10 lg:p-14 fade-up"
        style={{ background: "var(--app)" }}
      >
        {/* Header */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3 min-w-0" data-testid="login-brand">
            {wsLogo ? (
              <img src={wsLogo} alt="" aria-hidden="true" onError={() => setLogoFailed(true)}
                   className="w-10 h-10 rounded-xl object-contain bg-white border border-[var(--line)] p-1 shrink-0" />
            ) : (
              <div
                className="relative w-10 h-10 flex items-center justify-center rounded-xl shrink-0"
                style={{
                  background: "linear-gradient(145deg, #9A8F7A 0%, #76705E 100%)",
                  boxShadow: "0 4px 14px -4px rgba(91,78,58,0.5), inset 0 1px 0 rgba(255,255,255,0.22)",
                }}
              >
                <span className="text-white font-display font-bold text-sm select-none">{wsName ? initialsOf(wsName) : "G"}</span>
                <span
                  className="absolute -top-1 -right-1 w-2.5 h-2.5 bg-[var(--success)] rounded-full border-2 border-white"
                  style={{ animation: "pulse-dot 2s ease-in-out infinite" }}
                />
              </div>
            )}
            <div className="min-w-0">
              <div className="font-display font-bold tracking-tight text-[18px] leading-tight text-[var(--ink)] truncate" data-testid="login-brand-name">
                {wsName || "Gamaa"}
              </div>
              <div className="text-[9px] font-mono tracking-[0.18em] uppercase text-[var(--ink-3)]">
                {wsName ? "Studio workspace · on Gamaa" : "Architecture & Interior ERP"}
              </div>
            </div>
          </div>
          <div className="hidden sm:flex items-center gap-1.5 text-[10px] font-mono uppercase tracking-widest text-[var(--ink-3)]">
            <span className="w-1.5 h-1.5 rounded-full bg-[var(--success)]" style={{ animation: "pulse-dot 2s ease-in-out infinite" }} />
            System Online
          </div>
        </div>

        {/* Form section */}
        {twoFactor ? (
          <div className="max-w-[400px]">
            <TwoStepCode twoFactor={twoFactor} onRestart={(message) => { setTwoFactor(null); setErr(message); }} />
          </div>
        ) : (
        <div className="max-w-[400px]">
          <div className="overline mb-4 text-[var(--accent-strong)]">{wsName ? "Studio sign-in" : "Studio Login"}</div>
          <h1 className="font-display font-bold tracking-tighter text-[2.5rem] leading-[1.1] mb-3 text-[var(--ink)]">
            {wsName ? (<>Sign in to<br /><span className="break-words">{wsName}</span></>) : (<>Your studio,<br />in one place.</>)}
          </h1>
          <p className="text-sm text-[var(--ink-2)] leading-relaxed mb-8 max-w-[320px]">
            {wsName ? (
              <>Not your studio?{" "}
                <button type="button" onClick={clearWs} className="underline underline-offset-4 hover:text-[var(--ink)]"
                        data-testid="login-other-workspace">Use another workspace</button>
              </>
            ) : "Projects, clients, finances and team — a single calm workspace for architecture & interior design firms."}
          </p>

          {/* ID + Password form: the main way in */}
          <form onSubmit={handlePasswordLogin} className="space-y-3" data-testid="password-login-form">
            <label className="block">
              <span className="sr-only">Email or Employee ID</span>
              <div className="relative">
                <User size={14} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--ink-3)] pointer-events-none" />
                <input
                  required
                  data-testid="login-identifier"
                  className="input-flat w-full pl-9"
                  placeholder="Email or Employee ID"
                  value={identifier}
                  onChange={(e) => { setErr(""); setIdentifier(e.target.value); }}
                  autoComplete="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  inputMode="email"
                  enterKeyHint="next"
                  autoFocus={!identifier}
                  disabled={busy}
                />
              </div>
            </label>

            <label className="block">
              <span className="sr-only">Password</span>
              <div className="relative">
                <LockKey size={14} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--ink-3)] pointer-events-none" />
                <input
                  required
                  type={showPassword ? "text" : "password"}
                  data-testid="login-password"
                  className="input-flat w-full pl-9 pr-10"
                  placeholder="Password"
                  value={password}
                  onChange={(e) => { setErr(""); setPassword(e.target.value); }}
                  onKeyDown={(e) => setCapsOn(e.getModifierState?.("CapsLock") ?? false)}
                  onKeyUp={(e) => setCapsOn(e.getModifierState?.("CapsLock") ?? false)}
                  onBlur={() => setCapsOn(false)}
                  autoComplete="current-password"
                  autoCapitalize="none"
                  autoFocus={Boolean(identifier)}
                  enterKeyHint="go"
                  disabled={busy}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-pressed={showPassword}
                  aria-label={showPassword ? "Hide password" : "Show password"}
                  title={showPassword ? "Hide password" : "Show password"}
                  data-testid="login-toggle-password"
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 text-[var(--ink-3)] hover:text-[var(--ink)]"
                >
                  {showPassword ? <EyeSlash size={15} /> : <Eye size={15} />}
                </button>
              </div>
            </label>

            {capsOn && (
              <div className="text-xs text-[var(--warning)] flex items-center gap-1.5" role="status" data-testid="login-caps-warning">
                <Warning size={12} /> Caps Lock is on. Passwords are case-sensitive.
              </div>
            )}

            {err && (
              <div
                className="border border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)] text-xs px-3 py-2 rounded-lg flex items-start gap-2"
                data-testid="login-error"
                role="alert"
              >
                <Warning size={13} className="mt-px shrink-0" />
                <span>{err}</span>
              </div>
            )}

            <button
              type="submit"
              disabled={busy}
              data-testid="login-password-btn"
              className="btn-primary w-full justify-center py-3"
              style={{ fontSize: 14 }}
            >
              {busy ? "Signing in…" : "Sign in"}
            </button>

            <div className="flex items-center justify-between gap-3 text-xs text-[var(--ink-3)] pt-1">
              <span>
                Forgot your password? Ask your studio administrator for a reset link.
              </span>
              {hasRemembered && (
                <button type="button" onClick={useAnotherId}
                  className="shrink-0 underline underline-offset-4 hover:text-[var(--ink)]"
                  data-testid="login-use-other-id">
                  Not you?
                </button>
              )}
            </div>
          </form>

          {/* Divider */}
          <div className="flex items-center gap-3 my-6">
            <div className="h-px flex-1 bg-[var(--line)]" />
            <span className="text-[10px] font-mono uppercase tracking-widest text-[var(--ink-3)]">or</span>
            <div className="h-px flex-1 bg-[var(--line)]" />
          </div>

          {/* Google SSO: secondary, for accounts that sign in with Google */}
          <button
            data-testid="login-google-btn"
            type="button"
            onClick={handleGoogle}
            disabled={busy}
            className="btn-ghost w-full justify-center gap-2.5 py-3"
            style={{ fontSize: 14 }}
          >
            <GoogleLogo size={17} weight="bold" />
            Continue with Google
          </button>
        </div>
        )}

        {/* Footer */}
        <div className="flex items-center gap-4 text-[10px] font-mono uppercase tracking-widest text-[var(--ink-3)]">
          <span>© {new Date().getFullYear()} Gamaa</span>
          <span className="h-3 w-px bg-[var(--line)]" />
          <Link to="/privacy" className="hover:text-[var(--ink)] transition-colors">Privacy</Link>
          <span className="h-3 w-px bg-[var(--line)]" />
          <span>v0.2</span>
        </div>
      </div>

      {/* ===== RIGHT PANEL: brand brown — marketing ===== */}
      <div
        className="hidden lg:flex flex-1 flex-col justify-between p-14 relative overflow-hidden"
        style={{ background: "linear-gradient(150deg, #76705E 0%, #5F5A4B 45%, #2C2820 100%)" }}
        aria-hidden="true"
      >
        {/* Subtle pattern: faint architectural grid lines */}
        <svg className="absolute inset-0 w-full h-full opacity-[0.07]" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <pattern id="grid" width="48" height="48" patternUnits="userSpaceOnUse">
              <path d="M 48 0 L 0 0 0 48" fill="none" stroke="white" strokeWidth="0.5"/>
            </pattern>
          </defs>
          <rect width="100%" height="100%" fill="url(#grid)" />
        </svg>

        {/* Top: tagline */}
        <div>
          <div className="text-[11px] font-mono uppercase tracking-[0.2em] text-white/50 mb-3">Architecture ERP</div>
          <div className="text-sm text-white/70 font-mono leading-relaxed">
            Manage every project from first brief<br />to final handover — in one system.
          </div>
        </div>

        {/* Middle: feature list */}
        <div className="space-y-3">
          {[
            { label: "Project & Phase Management", desc: "Full lifecycle from concept to delivery" },
            { label: "CRM & Collections", desc: "Clients, quotations, invoices, reminders" },
            { label: "Design Studio", desc: "Drawings, files, site visits & snag lists" },
            { label: "Procurement & Vendors", desc: "POs, bills, vendor incentives, payouts" },
            { label: "Team & Payroll", desc: "Attendance, leaves, payroll & expense claims" },
            { label: "Full Accounting", desc: "Books, reports, period close & GST ready" },
          ].map((f) => (
            <div key={f.label} className="flex items-start gap-3">
              <span className="mt-[3px] w-1.5 h-1.5 rounded-full bg-[var(--accent-soft)] shrink-0" />
              <div>
                <div className="text-sm font-semibold text-white/90">{f.label}</div>
                <div className="text-xs text-white/50">{f.desc}</div>
              </div>
            </div>
          ))}
        </div>

        {/* Bottom: quote */}
        <div>
          <div className="h-px bg-white/20 mb-6 max-w-xs" />
          <p className="font-display tracking-tighter text-2xl xl:text-3xl leading-tight text-white/90 max-w-sm mb-4">
            &ldquo;Good design is obvious.<br />Great design is&nbsp;transparent.&rdquo;
          </p>
          <p className="text-xs text-white/50 font-mono tracking-widest">— Jakob Nielsen</p>
          <p className="mt-6 text-[10px] font-mono uppercase tracking-widest text-white/30">
            Trusted by architecture &amp; interior design studios
          </p>
        </div>
      </div>

    </div>
  );
}
