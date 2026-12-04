import { useEffect, useRef, useState } from "react";
import { Backspace, DeviceMobile, Desktop, LockKey, ShieldCheck, SignOut, X } from "@phosphor-icons/react";
import { toast } from "sonner";
import { useAuth } from "../context/AuthContext";
import api from "../lib/api";
import { errText } from "../lib/errors";
import { formatDateTime } from "../lib/format";
import { lastActiveText, otherDevicesCount } from "../lib/devices";
import TwoStepSignIn from "./TwoStepSignIn";

const cleanPin = (value) => value.replace(/\D/g, "").slice(0, 6);
const validPin = (value) => value.length === 4 || value.length === 6;
const knownPinLength = (user) => (user?.app_pin_length === 4 || user?.app_pin_length === 6 ? user.app_pin_length : null);

export function MandatoryPinSetupOverlay() {
  const { user, setupPin, logout } = useAuth();
  const [pin, setPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const accountCanUseErp = user?.approval_status !== "pending" &&
    user?.approval_status !== "rejected" && user?.is_active !== false;
  if (!user?.app_pin_setup_required || !accountCanUseErp) return null;

  const submit = async (event) => {
    event.preventDefault();
    if (!validPin(pin)) return setError("Choose a 4- or 6-digit PIN.");
    if (pin !== confirmPin) return setError("The PINs do not match.");
    setBusy(true); setError("");
    try {
      await setupPin(pin);
    } catch (err) {
      setError(err?.response?.data?.detail || "Could not save your App PIN.");
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-[1001] bg-[var(--surface-2)] flex items-center justify-center p-5" data-testid="app-pin-setup-required">
      <form onSubmit={submit} className="w-full max-w-sm bg-white border border-[var(--line)] shadow-xl p-7 rounded-xl">
        <div className="w-12 h-12 mx-auto mb-5 flex items-center justify-center bg-[var(--ink)] text-white">
          <ShieldCheck size={23} weight="fill" />
        </div>
        <div className="overline text-center text-[var(--accent-strong)]">PERSONAL SECURITY</div>
        <h1 className="font-display font-bold text-3xl text-center mt-2">Create your App PIN</h1>
        <p className="text-sm text-[var(--ink-2)] text-center mt-2 mb-6">
          Choose a personal 4- or 6-digit PIN. It protects only your account and is required after five minutes without activity.
        </p>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">New PIN</span>
          <input type="password" inputMode="numeric" maxLength={6} autoComplete="new-password"
            className="input-flat w-full mt-1 text-center font-mono text-xl" value={pin}
            onChange={(event) => { setError(""); setPin(cleanPin(event.target.value)); }}
            data-testid="mandatory-pin-new" autoFocus placeholder="4 or 6 digits" /></label>
        <label className="block mt-3"><span className="text-xs text-[var(--ink-2)]">Confirm PIN</span>
          <input type="password" inputMode="numeric" maxLength={6} autoComplete="new-password"
            className="input-flat w-full mt-1 text-center font-mono text-xl" value={confirmPin}
            onChange={(event) => { setError(""); setConfirmPin(cleanPin(event.target.value)); }}
            data-testid="mandatory-pin-confirm" placeholder="Type the PIN again" /></label>
        {error && <div className="text-xs text-[var(--danger)] text-center mt-3" role="alert">{error}</div>}
        <button className="btn-primary w-full justify-center mt-4" disabled={busy || !validPin(pin)}>
          <ShieldCheck size={15} /> {busy ? "Saving..." : "Save personal PIN"}
        </button>
        <button type="button" onClick={logout} className="btn-ghost w-full justify-center mt-2 text-xs">
          <SignOut size={14} /> Sign out instead
        </button>
      </form>
    </div>
  );
}

export function PinLockOverlay() {
  const { user, pinLocked, unlockPin, logout } = useAuth();
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inputRef = useRef(null);
  const pinLength = knownPinLength(user);

  useEffect(() => {
    if (pinLocked) {
      setPin("");
      setError("");
      window.setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [pinLocked]);

  const submit = async (event) => {
    event?.preventDefault();
    if (!validPin(pin)) return setError("Enter your 4- or 6-digit PIN.");
    setBusy(true); setError("");
    try {
      await unlockPin(pin);
      setPin("");
    } catch (err) {
      setError(err?.response?.data?.detail || "Could not unlock the ERP.");
      setPin("");
      window.setTimeout(() => inputRef.current?.focus(), 0);
    } finally { setBusy(false); }
  };

  // Like a phone: the last digit of a PIN with a known length unlocks without Enter.
  // A PIN whose length is not known yet keeps the Unlock button.
  useEffect(() => {
    if (pinLocked && pinLength && pin.length === pinLength && !busy) submit();
  }, [pin, pinLength, pinLocked]);

  const accountCanUseErp = user?.approval_status !== "pending" &&
    user?.approval_status !== "rejected" && user?.is_active !== false;
  if (!user || !accountCanUseErp || !user.app_pin_enabled || !pinLocked) return null;

  const addDigit = (digit) => {
    if (busy) return;
    setError("");
    setPin((current) => `${current}${digit}`.slice(0, 6));
    inputRef.current?.focus();
  };

  return (
    <div className="fixed inset-0 z-[1000] bg-[var(--surface-2)] flex items-center justify-center p-5" data-testid="app-pin-lock">
      <form onSubmit={submit} className="w-full max-w-sm bg-white border border-[var(--line)] shadow-xl p-7 rounded-xl">
        <div className="w-12 h-12 mx-auto mb-5 flex items-center justify-center bg-[var(--ink)] text-white">
          <LockKey size={23} weight="fill" />
        </div>
        <div className="overline text-center text-[var(--accent-strong)]">APP LOCKED</div>
        <h1 className="font-display font-bold text-3xl text-center mt-2">Welcome back, {user.name?.split(" ")[0] || "there"}.</h1>
        <p className="text-sm text-[var(--ink-2)] text-center mt-2 mb-6">
          Enter your personal 4- or 6-digit PIN. The ERP locks after five minutes without activity.
        </p>
        <input
          ref={inputRef}
          type="password"
          inputMode="numeric"
          autoComplete="off"
          maxLength={6}
          value={pin}
          onChange={(event) => { setError(""); setPin(cleanPin(event.target.value)); }}
          className="input-flat w-full text-center font-mono text-2xl h-14"
          aria-label="4- or 6-digit App PIN"
          data-testid="app-pin-input"
        />
        <div className="grid grid-cols-3 gap-2 mt-4" aria-label="PIN keypad">
          {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((digit) => (
            <button key={digit} type="button" onClick={() => addDigit(String(digit))}
              className="h-11 border border-[var(--line)] bg-white hover:bg-[var(--surface-2)] font-mono font-semibold rounded-md">
              {digit}
            </button>
          ))}
          <span />
          <button type="button" onClick={() => addDigit("0")}
            className="h-11 border border-[var(--line)] bg-white hover:bg-[var(--surface-2)] font-mono font-semibold rounded-md">0</button>
          <button type="button" onClick={() => setPin((current) => current.slice(0, -1))}
            className="h-11 border border-[var(--line)] bg-white hover:bg-[var(--surface-2)] flex items-center justify-center rounded-md"
            aria-label="Delete last digit"><Backspace size={18} /></button>
        </div>
        {error && <div className="text-xs text-[var(--danger)] text-center mt-3" role="alert">{error}</div>}
        <button className="btn-primary w-full justify-center mt-4" disabled={busy || !validPin(pin)} data-testid="app-pin-unlock">
          <LockKey size={15} /> {busy ? "Unlocking..." : "Unlock"}
        </button>
        <button type="button" onClick={logout} className="btn-ghost w-full justify-center mt-2 text-xs">
          <SignOut size={14} /> Sign out instead
        </button>
      </form>
    </div>
  );
}

// Where this account is signed in (2026-12-04). A phone that was lost or a
// laptop that was handed back can be signed out from here. The confirm step is
// inline because the shared confirm dialog would open behind this one.
function SignedInDevices() {
  const [sessions, setSessions] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [asking, setAsking] = useState("");      // a session id, or "others"
  const [busy, setBusy] = useState(false);

  const load = () => api.get("/auth/sessions")
    .then(({ data }) => { setSessions(data?.sessions || []); setLoadError(""); })
    .catch((e) => setLoadError(errText(e, "Could not load your devices.")));
  useEffect(() => { load(); }, []);

  const signOut = async (session) => {
    setBusy(true);
    try {
      await api.delete(`/auth/sessions/${session.id}`);
      toast.success(`${session.device} is signed out`);
    } catch (e) {
      toast.error(errText(e, "Could not sign that device out"));
    } finally {
      setBusy(false); setAsking(""); load();
    }
  };

  const signOutOthers = async () => {
    setBusy(true);
    try {
      const { data } = await api.post("/auth/sessions/sign-out-others");
      const n = data?.signed_out || 0;
      toast.success(n === 1 ? "1 other device is signed out" : `${n} other devices are signed out`);
    } catch (e) {
      toast.error(errText(e, "Could not sign the other devices out"));
    } finally {
      setBusy(false); setAsking(""); load();
    }
  };

  const others = otherDevicesCount(sessions);
  return (
    <section className="mt-6 pt-4 border-t border-[var(--line)]" aria-labelledby="devices-title" data-testid="signed-in-devices">
      <div id="devices-title" className="overline text-[var(--accent-strong)]">SIGNED-IN DEVICES</div>
      <p className="text-xs text-[var(--ink-2)] mt-1">Where your account is signed in now. Sign out a device you no longer use or do not recognise.</p>
      {loadError && (
        <div className="text-xs text-[var(--danger)] mt-3" role="alert">
          {loadError} <button type="button" className="underline" onClick={load}>Try again</button>
        </div>
      )}
      {!sessions && !loadError && <div className="text-xs text-[var(--ink-3)] mt-3">Loading your devices…</div>}
      {sessions && (
        <ul className="mt-3 space-y-2">
          {sessions.map((s) => {
            const Icon = s.phone ? DeviceMobile : Desktop;
            return (
              <li key={s.id} className="flex items-start gap-3 rounded-lg border border-[var(--line)] p-3" data-testid={`device-${s.current ? "current" : s.id}`}>
                <Icon size={20} className="text-[var(--ink-2)] shrink-0 mt-0.5" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-semibold flex flex-wrap items-center gap-2">
                    {s.device}
                    {s.current && <span className="status-chip chip-approved !text-[10px]">This device</span>}
                  </div>
                  <div className="text-[11px] text-[var(--ink-3)] mt-0.5">
                    Signed in {formatDateTime(s.signed_in_at)} · {s.current ? "Active now" : lastActiveText(s.last_active_at)}
                  </div>
                  {asking === s.id && (
                    <div className="flex flex-wrap items-center gap-2 mt-2 text-xs" role="group" aria-label={`Sign out ${s.device}?`}>
                      <span className="text-[var(--ink-2)]">Sign this device out?</span>
                      <button type="button" className="btn-primary !h-8 !px-3" disabled={busy} onClick={() => signOut(s)} data-testid="device-signout-confirm">
                        {busy ? "Signing out…" : "Sign out"}
                      </button>
                      <button type="button" className="btn-ghost !h-8 !px-3" disabled={busy} onClick={() => setAsking("")}>Keep</button>
                    </div>
                  )}
                </div>
                {!s.current && asking !== s.id && (
                  <button type="button" className="btn-ghost !h-8 !px-3 text-xs shrink-0" onClick={() => setAsking(s.id)}
                          aria-label={`Sign out ${s.device}`} data-testid="device-signout">
                    <SignOut size={13} /> Sign out
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {others > 0 && (
        asking === "others" ? (
          <div className="flex flex-wrap items-center justify-end gap-2 mt-3 text-xs" role="group" aria-label="Sign out all other devices?">
            <span className="text-[var(--ink-2)]">Sign out {others === 1 ? "the other device" : `all ${others} other devices`}?</span>
            <button type="button" className="btn-primary !h-8 !px-3" disabled={busy} onClick={signOutOthers} data-testid="devices-signout-others-confirm">
              {busy ? "Signing out…" : "Sign them out"}
            </button>
            <button type="button" className="btn-ghost !h-8 !px-3" disabled={busy} onClick={() => setAsking("")}>Keep</button>
          </div>
        ) : (
          <div className="flex justify-end mt-3">
            <button type="button" className="btn-ghost text-xs" onClick={() => setAsking("others")} data-testid="devices-signout-others">
              <SignOut size={13} /> Sign out all other devices
            </button>
          </div>
        )
      )}
    </section>
  );
}

export function PinSecurityDialog({ onClose }) {
  const { user, setupPin, lockNow } = useAuth();
  const enabled = Boolean(user?.app_pin_enabled);
  const [mode, setMode] = useState(enabled ? "summary" : "setup");
  const [currentPin, setCurrentPin] = useState("");
  const [pin, setPin] = useState("");
  const [confirmPin, setConfirmPin] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // Escape closes the dialog, like the app's other dialogs.
  useEffect(() => {
    const onKey = (event) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const save = async (event) => {
    event.preventDefault();
    if (enabled && !validPin(currentPin)) return setError("Enter your current 4- or 6-digit PIN.");
    if (!validPin(pin)) return setError("Choose 4 or 6 digits.");
    if (pin !== confirmPin) return setError("The new PINs do not match.");
    setBusy(true); setError("");
    try {
      await setupPin(pin, enabled ? currentPin : null);
      onClose();
    } catch (err) {
      setError(err?.response?.data?.detail || "Could not save the App PIN.");
    } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-[600] flex items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40" />
      <div className="relative w-full max-w-md max-h-[90vh] overflow-y-auto bg-white border border-[var(--line)] shadow-2xl p-6 rounded-xl" onClick={(event) => event.stopPropagation()} data-testid="pin-security-dialog">
        <div className="flex items-start justify-between gap-3 mb-5">
          <div>
            <div className="overline text-[var(--accent-strong)]">PERSONAL SECURITY</div>
            <h2 className="font-display font-bold text-2xl mt-1">Security</h2>
          </div>
          <button className="btn-icon" onClick={onClose} aria-label="Close security settings"><X size={16} /></button>
        </div>

        {mode === "summary" && (
          <div>
            <div className="flex items-start gap-3 py-4 border-y border-[var(--line)]">
              <ShieldCheck size={24} className="text-[var(--success)] shrink-0" weight="fill" />
              <div>
                <div className="font-semibold">App Lock: personal PIN on</div>
                <div className="text-xs text-[var(--ink-2)] mt-1">This account locks after five minutes without activity. Each user has a separate PIN.</div>
              </div>
            </div>
            <div className="flex flex-wrap justify-end gap-2 mt-5">
              <button className="btn-ghost" onClick={() => setMode("change")}>Change PIN</button>
              <button className="btn-primary" onClick={() => { lockNow(); onClose(); }}>
                <LockKey size={14} /> Lock now
              </button>
            </div>
            <TwoStepSignIn />
            <SignedInDevices />
          </div>
        )}

        {(mode === "setup" || mode === "change") && (
          <form onSubmit={save} className="space-y-3">
            <p className="text-sm text-[var(--ink-2)]">Use 4 or 6 digits that employees cannot guess. Do not reuse your phone PIN or birth date.</p>
            {mode === "change" && (
              <label className="block"><span className="text-xs text-[var(--ink-2)]">Current PIN</span>
                <input type="password" inputMode="numeric" maxLength={6} autoComplete="off" className="input-flat w-full mt-1"
                  value={currentPin} onChange={(event) => setCurrentPin(cleanPin(event.target.value))} placeholder="Your current PIN" /></label>
            )}
            <label className="block"><span className="text-xs text-[var(--ink-2)]">New 4- or 6-digit PIN</span>
              <input type="password" inputMode="numeric" maxLength={6} autoComplete="off" className="input-flat w-full mt-1"
                value={pin} onChange={(event) => setPin(cleanPin(event.target.value))} data-testid="pin-setup-new" placeholder="4 or 6 digits" /></label>
            <label className="block"><span className="text-xs text-[var(--ink-2)]">Confirm PIN</span>
              <input type="password" inputMode="numeric" maxLength={6} autoComplete="off" className="input-flat w-full mt-1"
                value={confirmPin} onChange={(event) => setConfirmPin(cleanPin(event.target.value))} data-testid="pin-setup-confirm" placeholder="Type the PIN again" /></label>
            {error && <div className="text-xs text-[var(--danger)]" role="alert">{error}</div>}
            <div className="flex justify-end gap-2 pt-2">
              {enabled && <button type="button" className="btn-ghost" onClick={() => setMode("summary")}>Back</button>}
              <button className="btn-primary" disabled={busy}>{busy ? "Saving..." : (enabled ? "Save new PIN" : "Enable App Lock")}</button>
            </div>
          </form>
        )}

      </div>
    </div>
  );
}
