import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import api from "../lib/api";
import { useAuth } from "../context/AuthContext";
import {
  ALERT_POLL_MS, CHANGED_EVENT, alertSupport, alertsWanted, lastSeen, planAlerts, setLastSeen, setAlertsWanted,
} from "../lib/desktopAlerts";

// Shows desktop alerts for new notifications (2026-12-04) when the person
// turned them on for this computer. Keeps checking while the App PIN lock is
// up, but then only says how many arrived. The check never counts as
// activity, so it does not keep the app unlocked.
const permissionGranted = () => window.Notification?.permission === "granted";

function show(alert, onOpen) {
  try {
    const n = new window.Notification(alert.title, { body: alert.body, tag: alert.tag });
    n.onclick = () => {
      window.focus();
      n.close();
      onOpen(alert.link);
    };
    return true;
  } catch {
    return false;      // e.g. phones that only allow alerts from installed apps
  }
}

export default function DesktopAlerts() {
  const { user, isPending, isRejected } = useAuth();
  const navigate = useNavigate();
  const userId = user?.user_id;
  const [wanted, setWanted] = useState(() => alertsWanted(userId));

  useEffect(() => {
    const sync = () => setWanted(alertsWanted(userId));
    sync();
    window.addEventListener(CHANGED_EVENT, sync);
    window.addEventListener("storage", sync);          // turned on or off in another tab
    return () => {
      window.removeEventListener(CHANGED_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, [userId]);

  const active = Boolean(userId) && !isPending && !isRejected && wanted
    && alertSupport() === "supported" && permissionGranted();

  useEffect(() => {
    if (!active) return undefined;
    let stopped = false;
    const check = async () => {
      try {
        const { data } = await api.get("/notifications/alert-check");
        if (stopped) return;
        const quiet = document.visibilityState === "visible" && document.hasFocus();
        const plan = planAlerts(data, lastSeen(userId), { quiet });
        setLastSeen(userId, plan.seen);
        let failed = false;
        plan.alerts.forEach((alert) => {
          if (!show(alert, (link) => { if (link) navigate(link); })) failed = true;
        });
        if (failed) {
          // This browser cannot show page alerts after all: switch off quietly
          // rather than failing every minute.
          setAlertsWanted(userId, false);
          window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
        }
      } catch {
        /* offline or signed out: try again next minute */
      }
    };
    check();
    const timer = window.setInterval(check, ALERT_POLL_MS);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [active, userId, navigate]);

  return null;
}

const BLOCKED_HELP = "Your browser is blocking alerts from Gamaa. Click the icon to the left of the web address, "
  + "allow Notifications, then turn this on again.";

/** The on/off switch in the bell's settings. Saved on this computer at once. */
export function DesktopAlertSetting() {
  const { user } = useAuth();
  const userId = user?.user_id;
  const [on, setOn] = useState(() => alertsWanted(userId) && permissionGranted());
  const [note, setNote] = useState("");
  const [asking, setAsking] = useState(false);
  const support = alertSupport();

  useEffect(() => {
    const sync = () => setOn(alertsWanted(userId) && permissionGranted());
    window.addEventListener(CHANGED_EVENT, sync);
    return () => window.removeEventListener(CHANGED_EVENT, sync);
  }, [userId]);

  const toggle = async (checked) => {
    setNote("");
    if (!checked) {
      setAlertsWanted(userId, false);
      setOn(false);
      window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
      return;
    }
    setAsking(true);
    try {
      let permission = window.Notification.permission;
      if (permission === "default") permission = await window.Notification.requestPermission();
      if (permission !== "granted") { setNote(BLOCKED_HELP); return; }
      const shown = show({
        title: "Desktop alerts are on",
        body: "New notifications will pop up here while Gamaa is in another tab or minimised.",
        tag: "gamaa-alerts-on",
      }, () => {});
      if (!shown) {
        setNote("This browser can't show alerts from a web page. Use Chrome, Edge or Firefox on a computer.");
        return;
      }
      setAlertsWanted(userId, true);
      setOn(true);
      window.dispatchEvent(new CustomEvent(CHANGED_EVENT));
    } finally {
      setAsking(false);
    }
  };

  return (
    <div className="mt-4 border-t border-[var(--line)] pt-4" data-testid="notif-desktop-section">
      <div className="overline mb-1">DESKTOP ALERTS</div>
      {support === "unsupported" ? (
        <div className="text-xs text-[var(--ink-2)]">
          This browser can't show desktop alerts. On a computer, use Chrome, Edge or Firefox.
        </div>
      ) : (
        <label className="min-h-12 flex items-center justify-between gap-4 py-2 cursor-pointer">
          <span className="text-sm font-semibold">Pop up new notifications on this computer</span>
          <input
            type="checkbox"
            checked={on}
            disabled={asking}
            onChange={(e) => toggle(e.target.checked)}
            className="h-4 w-4 accent-[var(--accent)]"
            data-testid="notif-desktop-alerts"
          />
        </label>
      )}
      <div className="text-xs text-[var(--ink-2)]">
        Shows when Gamaa is in another tab or minimised. While the app is locked, an alert only says how many
        arrived. Saved on this computer straight away.
      </div>
      {support === "blocked" && !on && !note && (
        <div className="text-xs text-[var(--warning)] mt-2" role="status">{BLOCKED_HELP}</div>
      )}
      {note && <div className="text-xs text-[var(--warning)] mt-2" role="status" data-testid="notif-desktop-note">{note}</div>}
    </div>
  );
}
