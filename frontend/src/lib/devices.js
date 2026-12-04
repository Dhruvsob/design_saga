// Wording for the signed-in devices list (pure, unit-tested).
// The server notes a session's use at most every 5 minutes, so anything within
// 10 minutes reads as "Active now".

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function dayStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function lastActiveText(iso, now = new Date()) {
  const at = iso ? new Date(iso) : null;
  if (!at || Number.isNaN(at.getTime())) return "Last use not known";
  const ago = now.getTime() - at.getTime();
  if (ago < 10 * MINUTE) return "Active now";
  if (ago < HOUR) return `Active ${Math.round(ago / MINUTE)} minutes ago`;
  const days = Math.round((dayStart(now) - dayStart(at)) / DAY);
  if (days <= 0) {
    const hours = Math.max(1, Math.round(ago / HOUR));
    return `Active ${hours} hour${hours === 1 ? "" : "s"} ago`;
  }
  if (days === 1) return "Active yesterday";
  if (days < 7) return `Active ${days} days ago`;
  const dd = String(at.getDate()).padStart(2, "0");
  const mm = String(at.getMonth() + 1).padStart(2, "0");
  return `Last active ${dd}/${mm}/${at.getFullYear()}`;
}

export function otherDevicesCount(sessions) {
  return (sessions || []).filter((s) => !s.current).length;
}
