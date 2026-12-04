// Desktop alerts (2026-12-04): new notifications pop up on the computer while
// Gamaa is in another tab or minimised. Free: the browser's own Notification
// API, no push service. Pure helpers here; the polling lives in DesktopAlerts.

export const ALERT_POLL_MS = 60_000;
export const MAX_SEPARATE_ALERTS = 3;
export const CHANGED_EVENT = "desktop-alerts-changed";

const prefKey = (userId) => `gamaa.desktopAlerts.${userId || "anon"}`;
const seenKey = (userId) => `gamaa.desktopAlerts.seen.${userId || "anon"}`;

function store(win) {
  try { return win?.localStorage || null; } catch { return null; }
}

/** "supported" | "blocked" | "unsupported" for this browser. Phones without
 *  an installed app usually cannot show page alerts at all. */
export function alertSupport(win = globalThis) {
  const N = win?.Notification;
  if (typeof N !== "function") return "unsupported";
  if (N.permission === "denied") return "blocked";
  return "supported";
}

/** The person's choice on this device (alerts are per computer, per person). */
export function alertsWanted(userId, win = globalThis) {
  try { return store(win)?.getItem(prefKey(userId)) === "on"; } catch { return false; }
}

export function setAlertsWanted(userId, on, win = globalThis) {
  try {
    const s = store(win);
    if (!s) return;
    if (on) s.setItem(prefKey(userId), "on");
    else { s.removeItem(prefKey(userId)); s.removeItem(seenKey(userId)); }
  } catch { /* storage blocked: alerts simply stay off */ }
}

/** Newest notification time already alerted (shared by every tab, so two
 *  open tabs do not both pop the same alert). null = never checked yet. */
export function lastSeen(userId, win = globalThis) {
  try { return store(win)?.getItem(seenKey(userId)) ?? null; } catch { return null; }
}

export function setLastSeen(userId, value, win = globalThis) {
  try { store(win)?.setItem(seenKey(userId), value || ""); } catch { /* ignore */ }
}

export function lockedAlertText(count) {
  const n = Number(count) || 0;
  return n === 1
    ? "1 new notification. Unlock Gamaa to read it."
    : `${n} new notifications. Unlock Gamaa to read them.`;
}

/**
 * What to pop up after one /notifications/alert-check answer.
 *  - The first check on a device only notes where things stand (no burst of old alerts).
 *  - While the person is looking at Gamaa (`quiet`), nothing pops up: the bell shows it.
 *  - While the app is locked, one alert with the count and nothing about the content.
 *  - More than three at once become one summary alert.
 * Returns { alerts: [{ tag, title, body, link }], seen }.
 */
export function planAlerts(check, seen, { quiet = false } = {}) {
  if (!check) return { alerts: [], seen };
  const newest = check.newest_unread_at || "";
  if (seen === null || seen === undefined) return { alerts: [], seen: newest };
  if (!newest || newest <= seen) return { alerts: [], seen };
  if (quiet) return { alerts: [], seen: newest };
  if (check.locked) {
    return {
      alerts: [{ tag: `gamaa-locked-${newest}`, title: "Gamaa", body: lockedAlertText(check.unread_count), link: null }],
      seen: newest,
    };
  }
  const fresh = (check.items || []).filter((n) => (n.created_at || "") > seen);
  if (fresh.length > MAX_SEPARATE_ALERTS) {
    return {
      alerts: [{
        tag: `gamaa-summary-${newest}`,
        title: `${fresh.length} new notifications`,
        body: fresh.slice(0, 3).map((n) => n.title).filter(Boolean).join(" · "),
        link: null,
      }],
      seen: newest,
    };
  }
  return {
    alerts: fresh.map((n) => ({ tag: n.id, title: n.title || "Gamaa", body: n.body || "", link: n.link || null })),
    seen: newest,
  };
}
