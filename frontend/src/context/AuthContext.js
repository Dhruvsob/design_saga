import { createContext, useContext, useEffect, useState, useCallback } from "react";
import api, { setSessionToken } from "../lib/api";
import { serverUnreachable } from "../lib/errors";

const PIN_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const PIN_ACTIVITY_KEY = "ds_app_pin_activity";
const AUTH_STATE_KEY = "ds_auth_state";
// About 30 s in all: longer than a normal restart of the server.
const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 15000];

const AuthContext = createContext(null);

function checkPerm(permissions, perm) {
  if (!permissions || !permissions.length) return false;
  if (permissions.includes("*.*")) return true;
  if (permissions.includes(perm)) return true;
  const resource = perm.split(".")[0];
  return permissions.includes(`${resource}.*`);
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [currentOrg, setCurrentOrg] = useState(null);
  const [loading, setLoading] = useState(true);
  const [pinLocked, setPinLocked] = useState(false);
  const [isSuspended, setIsSuspended] = useState(false);
  const [serverDown, setServerDown] = useState(false);

  const broadcastPinState = useCallback((locked) => {
    try {
      localStorage.setItem("ds_app_pin_state", JSON.stringify({ locked, at: Date.now() }));
    } catch { /* storage unavailable */ }
  }, []);

  const broadcastAuthState = useCallback((authenticated) => {
    try {
      localStorage.setItem(AUTH_STATE_KEY, JSON.stringify({ authenticated, at: Date.now() }));
    } catch { /* storage unavailable */ }
  }, []);

  const fetchOrg = useCallback(async () => {
    try {
      const { data } = await api.get("/org/current");
      setCurrentOrg(data);
      setIsSuspended(false);
      // Apply CSS variables so any component can theme against org colors.
      if (data?.branding?.primary_color) {
        document.documentElement.style.setProperty(
          "--org-primary", data.branding.primary_color
        );
      }
      if (data?.branding?.accent_color) {
        document.documentElement.style.setProperty(
          "--org-accent", data.branding.accent_color
        );
      }
    } catch (err) {
      const detail = (err?.response?.data?.detail || "").toLowerCase();
      if (err?.response?.status === 403 && detail.includes("suspended")) {
        setIsSuspended(true);
      } else {
        setIsSuspended(false);
      }
      setCurrentOrg(null);
    }
  }, []);

  const checkAuth = useCallback(async () => {
    try {
      // A server restart (a deploy) or a dropped connection is not a sign-out:
      // keep the session and try again for about half a minute before saying so.
      for (let attempt = 0; ; attempt += 1) {
        let data;
        try {
          ({ data } = await api.get("/auth/me"));
        } catch (err) {
          if (!serverUnreachable(err)) {
            setUser(null);
            setCurrentOrg(null);
            setPinLocked(false);
            setServerDown(false);
            return;
          }
          if (attempt >= RECONNECT_DELAYS_MS.length) {
            setServerDown(true);
            return;
          }
          await new Promise((resolve) => { window.setTimeout(resolve, RECONNECT_DELAYS_MS[attempt]); });
          continue;
        }
        setServerDown(false);
        setUser(data);
        setPinLocked(Boolean(data?.app_pin_locked));
        // Fetch org branding for every logged-in user. fetchOrg() handles a
        // missing org gracefully (catches + sets null), and the backend resolves
        // a default org even for SuperAdmins without an org_id — so the Company
        // settings page loads instead of being stuck on a skeleton.
        if (!data?.app_pin_locked && !data?.app_pin_setup_required) await fetchOrg();
        return;
      }
    } finally {
      setLoading(false);
    }
  }, [fetchOrg]);

  useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash?.includes("session_id=")) {
      setLoading(false);
      return;
    }
    checkAuth();
  }, [checkAuth]);

  useEffect(() => {
    const lock = () => {
      setPinLocked(true);
      setCurrentOrg(null);
    };
    const invalidateSession = () => {
      setSessionToken(null);
      setUser(null);
      setCurrentOrg(null);
      setPinLocked(false);
    };
    const sync = (event) => {
      if (!event.newValue) return;
      try {
        const value = JSON.parse(event.newValue);
        if (event.key === "ds_app_pin_state") {
          const locked = Boolean(value.locked);
          setPinLocked(locked);
          if (locked) setCurrentOrg(null);
        } else if (event.key === AUTH_STATE_KEY) {
          if (value.authenticated) checkAuth();
          else invalidateSession();
        }
      } catch { /* ignore */ }
    };
    window.addEventListener("app-pin-locked", lock);
    window.addEventListener("session-invalid", invalidateSession);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener("app-pin-locked", lock);
      window.removeEventListener("session-invalid", invalidateSession);
      window.removeEventListener("storage", sync);
    };
  }, [checkAuth]);

  useEffect(() => {
    if (!user?.app_pin_enabled || pinLocked) return undefined;
    let lastActivity = Date.now();
    let lastTouch = 0;
    let lastBroadcast = 0;
    let locking = false;

    const lockLocally = () => {
      if (locking) return;
      locking = true;
      setPinLocked(true);
      setCurrentOrg(null);
      broadcastPinState(true);
      api.post("/auth/pin/lock").catch(() => {});
    };
    const activity = () => {
      const now = Date.now();
      if (now - lastActivity >= PIN_IDLE_TIMEOUT_MS) {
        lockLocally();
        return;
      }
      lastActivity = now;
      if (now - lastBroadcast >= 5000) {
        lastBroadcast = now;
        try { localStorage.setItem(PIN_ACTIVITY_KEY, String(now)); } catch { /* unavailable */ }
      }
      if (now - lastTouch < 25000) return;
      lastTouch = now;
      api.post("/auth/pin/touch").catch((error) => {
        if (error?.response?.status === 423) lockLocally();
      });
    };
    const checkIdle = () => {
      if (Date.now() - lastActivity >= PIN_IDLE_TIMEOUT_MS) lockLocally();
    };
    const syncActivity = (event) => {
      if (event.key !== PIN_ACTIVITY_KEY || !event.newValue) return;
      const at = Number(event.newValue);
      if (Number.isFinite(at) && at > lastActivity) lastActivity = at;
    };
    const events = ["pointerdown", "keydown", "touchstart", "scroll"];
    events.forEach((name) => window.addEventListener(name, activity, { passive: true }));
    window.addEventListener("storage", syncActivity);
    const timer = window.setInterval(checkIdle, 1000);
    document.addEventListener("visibilitychange", checkIdle);
    return () => {
      events.forEach((name) => window.removeEventListener(name, activity));
      window.removeEventListener("storage", syncActivity);
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", checkIdle);
    };
  }, [user?.app_pin_enabled, pinLocked, broadcastPinState]);

  const logout = async () => {
    try { await api.post("/auth/logout"); } catch { /* already invalid */ }
    setSessionToken(null);
    setUser(null);
    setCurrentOrg(null);
    setPinLocked(false);
    setIsSuspended(false);
    broadcastAuthState(false);
    window.location.href = "/";
  };

  const finishSignIn = async (data) => {
    if (data.session_token) setSessionToken(data.session_token);
    setUser(data.user);
    setPinLocked(Boolean(data.user?.app_pin_locked));
    broadcastAuthState(true);
    if (!data.user?.app_pin_locked && !data.user?.app_pin_setup_required) await fetchOrg();
    return data.user;
  };

  // With two-step sign-in on, the password gives a short-lived challenge
  // instead of a session: returns { twoFactor } and the page asks for the code.
  const loginWithPassword = async (identifier, password, workspace = null) => {
    const { data } = await api.post("/auth/login-password", {
      identifier, password, ...(workspace ? { workspace } : {}),
    });
    if (data.two_factor_required) {
      return { twoFactor: { challenge: data.challenge, expiresIn: data.expires_in, method: data.method } };
    }
    return finishSignIn(data);
  };

  const verifyTwoFactor = async (challenge, code) => {
    const { data } = await api.post("/auth/two-factor/verify", { challenge, code });
    await finishSignIn(data);
    return data;
  };

  const setupPin = async (pin, currentPin = null) => {
    const { data } = await api.post("/auth/pin/setup", {
      pin, current_pin: currentPin || null,
    });
    setUser((current) => current ? {
      ...current, app_pin_enabled: true, app_pin_setup_required: false, app_pin_locked: false,
      app_pin_length: data?.app_pin_length ?? pin.length,
    } : current);
    setPinLocked(false);
    broadcastPinState(false);
    return data;
  };

  const unlockPin = async (pin) => {
    const { data } = await api.post("/auth/pin/unlock", { pin });
    setUser((current) => current ? {
      ...current, app_pin_locked: false,
      app_pin_length: data?.app_pin_length ?? current.app_pin_length,
    } : current);
    setPinLocked(false);
    broadcastPinState(false);
    await fetchOrg();
    return data;
  };

  const lockNow = async () => {
    setPinLocked(true);
    setCurrentOrg(null);
    broadcastPinState(true);
    try { await api.post("/auth/pin/lock"); } catch { /* server lease expires independently */ }
  };

  const hasPerm = useCallback((perm) => checkPerm(user?.permissions, perm), [user]);
  const isPending = user?.approval_status === "pending";
  const isRejected =
    user?.approval_status === "rejected" ||
    (user?.is_active === false && user?.approval_status !== "pending");
  const isSuperAdmin = user?.role === "SuperAdmin" || user?.is_super_admin === true;

  return (
    <AuthContext.Provider
      value={{
        user, setUser, loading, logout, refresh: checkAuth, hasPerm,
        loginWithPassword, verifyTwoFactor, isPending, isRejected, isSuperAdmin,
        currentOrg, refreshOrg: fetchOrg,
        pinLocked, setupPin, unlockPin, lockNow,
        isSuspended, serverDown,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
