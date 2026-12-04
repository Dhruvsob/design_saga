import { useEffect, useMemo, useState } from "react";
import { makeQr, qrPath } from "../lib/qrcode";
import { Check, Copy, DeviceMobile, DownloadSimple, ShieldCheck, Warning } from "@phosphor-icons/react";
import { toast } from "sonner";
import api from "../lib/api";
import { useAuth } from "../context/AuthContext";
import { errText } from "../lib/errors";
import { formatDate } from "../lib/format";
import {
  appCodeReady, cleanAppCode, cleanRecoveryCode, recoveryCodeReady, recoveryCodesText,
} from "../lib/twoStep";

// Two-step sign-in with an authenticator app (2026-12-04), inside the Security
// dialog. Confirm steps are inline because the shared confirm dialog would
// open behind this one.

// Black on white whatever the theme, because phone cameras read that best.
function SetupQr({ uri }) {
  const qr = useMemo(() => {
    try { return uri ? makeQr(uri) : null; } catch { return null; }
  }, [uri]);
  if (!qr) return null;
  const side = qr.size + 8;
  return (
    <div className="mt-2 inline-block rounded-lg bg-white p-1 border border-[var(--line)]">
      <svg viewBox={`0 0 ${side} ${side}`} width="176" height="176" shapeRendering="crispEdges"
           role="img" aria-label="QR code to scan with your authenticator app" data-testid="two-step-qr">
        <rect width={side} height={side} fill="#fff" />
        <path d={qrPath(qr)} fill="#000" />
      </svg>
    </div>
  );
}

async function copyText(text, what) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${what} copied`);
  } catch {
    toast.error("Could not copy. Select the text and copy it yourself.");
  }
}

function saveCodes(codes, account) {
  const blob = new Blob([recoveryCodesText(codes, account)], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "gamaa-recovery-codes.txt";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** A 6-digit app code, or a recovery code when `allowRecovery` and chosen. */
function CodeField({ value, onChange, recovery, label, testid }) {
  return (
    <label className="block">
      <span className="text-xs text-[var(--ink-2)]">{label}</span>
      <input
        className="input-flat w-full mt-1 font-mono tracking-[0.2em] text-center text-lg"
        value={value}
        onChange={(e) => onChange(recovery ? cleanRecoveryCode(e.target.value) : cleanAppCode(e.target.value))}
        inputMode={recovery ? "text" : "numeric"}
        autoComplete="one-time-code"
        autoCapitalize="none"
        spellCheck={false}
        placeholder={recovery ? "abcd-efgh" : "123456"}
        maxLength={recovery ? 9 : 6}
        data-testid={testid}
      />
    </label>
  );
}

function RecoveryCodes({ codes, account, onDone }) {
  const [saved, setSaved] = useState(false);
  return (
    <div className="space-y-3" data-testid="two-step-recovery-codes">
      <div className="text-sm font-semibold">Save your recovery codes</div>
      <p className="text-xs text-[var(--ink-2)]">
        If you lose your phone, each of these codes lets you sign in once. They are shown only now.
        Keep them somewhere safe, away from your phone.
      </p>
      <ol className="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-[var(--line)] bg-[var(--surface-2)] p-3 font-mono text-sm">
        {codes.map((c) => <li key={c} className="select-all">{c}</li>)}
      </ol>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-ghost text-xs" onClick={() => { copyText(codes.join("\n"), "Recovery codes"); setSaved(true); }}>
          <Copy size={13} /> Copy
        </button>
        <button type="button" className="btn-ghost text-xs" onClick={() => { saveCodes(codes, account); setSaved(true); }}
                data-testid="two-step-download-codes">
          <DownloadSimple size={13} /> Download
        </button>
      </div>
      <label className="flex items-start gap-2 text-xs text-[var(--ink-2)]">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} className="mt-0.5"
               data-testid="two-step-codes-saved" />
        I have saved these codes somewhere safe
      </label>
      <div className="flex justify-end">
        <button type="button" className="btn-primary" disabled={!saved} onClick={onDone} data-testid="two-step-codes-done">
          <Check size={14} /> Done
        </button>
      </div>
    </div>
  );
}

// Studio rule, for admins: every admin should use two-step sign-in. Nobody is
// locked out; admins without it see a reminder on every page.
function AdminRule({ status, onChanged }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const on = Boolean(status.admins_must_use);
  const change = async () => {
    setBusy(true); setError("");
    try {
      const { data } = await api.put("/auth/two-factor/policy", { admins_must_use: !on });
      onChanged(Boolean(data.admins_must_use));
      toast.success(data.admins_must_use ? "Every admin will be asked to use two-step sign-in" : "Rule turned off");
    } catch (e) {
      setError(errText(e, "Could not change the rule."));
    } finally { setBusy(false); }
  };
  return (
    <div className="mt-4 rounded-lg border border-[var(--line)] p-3" data-testid="two-step-admin-rule">
      <label className="flex items-start gap-3 cursor-pointer">
        <input type="checkbox" className="mt-0.5" checked={on} disabled={busy} onChange={change}
               data-testid="two-step-admin-rule-toggle" />
        <span className="text-sm">
          <span className="font-semibold">Ask every admin to use it</span>
          <span className="block text-[11px] text-[var(--ink-3)] mt-0.5">
            Admins can change anything, so their accounts matter most. Admins without two-step see a reminder on every page until they set it up.
            {!status.enabled && !on && " Turn it on for yourself first."}
          </span>
        </span>
      </label>
      {error && <div className="text-xs text-[var(--danger)] mt-2" role="alert">{error}</div>}
    </div>
  );
}

export default function TwoStepSignIn() {
  const { user } = useAuth();
  const [status, setStatus] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [step, setStep] = useState("summary");   // summary | password | key | codes | off | newcodes
  const [password, setPassword] = useState("");
  const [setup, setSetup] = useState(null);
  const [code, setCode] = useState("");
  const [useRecovery, setUseRecovery] = useState(false);
  const [codes, setCodes] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const load = () => api.get("/auth/two-factor")
    .then(({ data }) => { setStatus(data); setLoadError(""); })
    .catch((e) => setLoadError(errText(e, "Could not load two-step sign-in.")));
  useEffect(() => { load(); }, []);

  const reset = (next = "summary") => {
    setStep(next); setPassword(""); setCode(""); setUseRecovery(false); setError("");
    if (next === "summary") setSetup(null);
  };

  const run = async (fn) => {
    setBusy(true); setError("");
    try { await fn(); } catch (e) { setError(errText(e, "Something went wrong. Please try again.")); } finally { setBusy(false); }
  };

  const startSetup = (e) => {
    e?.preventDefault();
    run(async () => {
      const { data } = await api.post("/auth/two-factor/setup", status?.needs_password ? { password } : {});
      setSetup(data); setPassword(""); setCode(""); setStep("key");
    });
  };

  const turnOn = (e) => {
    e.preventDefault();
    if (!appCodeReady(code)) return setError("Type the 6-digit code your app shows.");
    return run(async () => {
      const { data } = await api.post("/auth/two-factor/enable", { code });
      setCodes(data.recovery_codes || []); setCode(""); setStep("codes");
      toast.success("Two-step sign-in is on");
      load();
    });
  };

  const turnOff = (e) => {
    e.preventDefault();
    if (!(useRecovery ? recoveryCodeReady(code) : appCodeReady(code))) return setError("Type a code from your app or a recovery code.");
    return run(async () => {
      await api.post("/auth/two-factor/disable", { code, ...(status?.needs_password ? { password } : {}) });
      toast.success("Two-step sign-in is off");
      reset(); load();
    });
  };

  const newCodes = (e) => {
    e.preventDefault();
    if (!(useRecovery ? recoveryCodeReady(code) : appCodeReady(code))) return setError("Type a code from your app or a recovery code.");
    return run(async () => {
      const { data } = await api.post("/auth/two-factor/recovery-codes", { code });
      setCodes(data.recovery_codes || []); setCode(""); setStep("codes");
      load();
    });
  };

  const codeOrRecovery = (
    <>
      <CodeField value={code} onChange={setCode} recovery={useRecovery}
                 label={useRecovery ? "A recovery code" : "The 6-digit code from your app"} testid="two-step-code" />
      <button type="button" className="text-xs underline underline-offset-4 text-[var(--ink-2)]"
              onClick={() => { setUseRecovery((v) => !v); setCode(""); setError(""); }}>
        {useRecovery ? "Use a code from my app instead" : "Use a recovery code instead"}
      </button>
    </>
  );
  const errorLine = error && <div className="text-xs text-[var(--danger)]" role="alert">{error}</div>;
  const back = <button type="button" className="btn-ghost" disabled={busy} onClick={() => reset()}>Back</button>;

  return (
    <section className="mt-6 pt-4 border-t border-[var(--line)]" aria-labelledby="two-step-title" data-testid="two-step-section">
      <div id="two-step-title" className="overline text-[var(--accent-strong)]">TWO-STEP SIGN-IN</div>
      <p className="text-xs text-[var(--ink-2)] mt-1">
        After your password, sign-in also asks for a code from an authenticator app on your phone,
        so a stolen password alone is not enough.
      </p>
      {loadError && (
        <div className="text-xs text-[var(--danger)] mt-3" role="alert">
          {loadError} <button type="button" className="underline" onClick={load}>Try again</button>
        </div>
      )}
      {!status && !loadError && <div className="text-xs text-[var(--ink-3)] mt-3">Loading…</div>}

      {status && step === "summary" && (
        status.enabled ? (
          <div className="mt-3">
            <div className="flex items-start gap-3 rounded-lg border border-[var(--line)] p-3">
              <ShieldCheck size={20} weight="fill" className="text-[var(--success)] shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0 text-sm">
                <div className="font-semibold">On{status.enabled_at ? ` since ${formatDate(status.enabled_at)}` : ""}</div>
                <div className={`text-[11px] mt-0.5 ${status.recovery_codes_left <= 3 ? "text-[var(--warning)]" : "text-[var(--ink-3)]"}`}
                     data-testid="two-step-codes-left">
                  {status.recovery_codes_left <= 3 && <Warning size={11} className="inline mr-1 -mt-0.5" />}
                  {status.recovery_codes_left === 1 ? "1 recovery code left" : `${status.recovery_codes_left} recovery codes left`}
                  {status.recovery_codes_left <= 3 && ". Make new ones."}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap justify-end gap-2 mt-3">
              <button type="button" className="btn-ghost text-xs" onClick={() => reset("newcodes")} data-testid="two-step-new-codes">New recovery codes</button>
              <button type="button" className="btn-ghost text-xs text-[var(--danger)]" onClick={() => reset("off")} data-testid="two-step-turn-off">Turn off</button>
            </div>
          </div>
        ) : status.available ? (
          <div className="mt-3">
          {status.required_for_you && (
            <div className="mb-3 rounded-lg border border-[var(--warning)] p-3 text-xs text-[var(--ink)]" role="note" data-testid="two-step-required">
              Your studio asks every admin to use two-step sign-in. It takes about two minutes.
            </div>
          )}
          <div className="flex justify-end">
            <button type="button" className="btn-primary" data-testid="two-step-set-up"
                    onClick={() => (status.needs_password ? reset("password") : startSetup())} disabled={busy}>
              <DeviceMobile size={14} /> Set up two-step sign-in
            </button>
          </div>
          </div>
        ) : (
          <div className="text-xs text-[var(--ink-3)] mt-3">Not available on this server yet. Ask your administrator.</div>
        )
      )}
      {status && step === "summary" && !status.needs_password && error && <div className="mt-2">{errorLine}</div>}
      {status && step === "summary" && status.is_admin && (
        <AdminRule status={status} onChanged={(next) => setStatus((s) => ({ ...s, admins_must_use: next }))} />
      )}

      {step === "password" && (
        <form onSubmit={startSetup} className="space-y-3 mt-3">
          <label className="block"><span className="text-xs text-[var(--ink-2)]">To start, type your password again</span>
            <input type="password" className="input-flat w-full mt-1" autoComplete="current-password" autoFocus
                   value={password} onChange={(e) => setPassword(e.target.value)} data-testid="two-step-password" /></label>
          {errorLine}
          <div className="flex justify-end gap-2">{back}
            <button className="btn-primary" disabled={busy || !password}>{busy ? "Checking…" : "Continue"}</button>
          </div>
        </form>
      )}

      {step === "key" && setup && (
        <form onSubmit={turnOn} className="space-y-3 mt-3" data-testid="two-step-key-step">
          <ol className="list-decimal pl-5 space-y-2 text-sm text-[var(--ink-2)]">
            <li>On your phone, open an authenticator app: Google Authenticator, Microsoft Authenticator or similar (free).</li>
            <li>
              Add an account and scan this code with the app.
              <SetupQr uri={setup.uri} />
              <div className="mt-1 text-xs">
                Can't scan? Choose <b>Enter a setup key</b> instead and type this key. Name it {setup.issuer}; choose time-based if asked.
              </div>
              <div className="mt-2 flex items-center gap-2">
                <code className="flex-1 min-w-0 break-all rounded-lg border border-[var(--line)] bg-[var(--surface-2)] px-3 py-2 font-mono text-sm text-[var(--ink)] select-all"
                      data-testid="two-step-key">{setup.key}</code>
                <button type="button" className="btn-ghost !h-9 !px-3 text-xs shrink-0" onClick={() => copyText(setup.key.replace(/\s/g, ""), "Key")}
                        aria-label="Copy the setup key"><Copy size={13} /> Copy</button>
              </div>
              <div className="mt-1 text-xs">
                Already on the phone with the app? <a className="underline underline-offset-4" href={setup.uri}>Add it to the app in one tap</a>.
              </div>
            </li>
            <li>Type the 6-digit code the app now shows.</li>
          </ol>
          <CodeField value={code} onChange={setCode} label="Code from the app" testid="two-step-enable-code" />
          {errorLine}
          <p className="text-[11px] text-[var(--ink-3)]">This key works for 10 minutes. Nothing changes until the code is right.</p>
          <div className="flex justify-end gap-2">{back}
            <button className="btn-primary" disabled={busy || !appCodeReady(code)} data-testid="two-step-enable">
              {busy ? "Checking…" : "Turn on"}
            </button>
          </div>
        </form>
      )}

      {step === "codes" && (
        <div className="mt-3">
          <RecoveryCodes codes={codes} account={setup?.account || user?.email || user?.employee_id} onDone={() => { setCodes([]); reset(); }} />
        </div>
      )}

      {step === "off" && (
        <form onSubmit={turnOff} className="space-y-3 mt-3" data-testid="two-step-off-step">
          <p className="text-sm text-[var(--ink-2)]">Turning it off means your password alone signs you in.</p>
          {status?.needs_password && (
            <label className="block"><span className="text-xs text-[var(--ink-2)]">Your password</span>
              <input type="password" className="input-flat w-full mt-1" autoComplete="current-password"
                     value={password} onChange={(e) => setPassword(e.target.value)} data-testid="two-step-off-password" /></label>
          )}
          {codeOrRecovery}
          {errorLine}
          <div className="flex justify-end gap-2">{back}
            <button className="btn-primary" disabled={busy || (status?.needs_password && !password)} data-testid="two-step-off-confirm">
              {busy ? "Turning off…" : "Turn off"}
            </button>
          </div>
        </form>
      )}

      {step === "newcodes" && (
        <form onSubmit={newCodes} className="space-y-3 mt-3">
          <p className="text-sm text-[var(--ink-2)]">You get 10 new codes. The old ones stop working.</p>
          {codeOrRecovery}
          {errorLine}
          <div className="flex justify-end gap-2">{back}
            <button className="btn-primary" disabled={busy}>{busy ? "Making…" : "Make new codes"}</button>
          </div>
        </form>
      )}
    </section>
  );
}
