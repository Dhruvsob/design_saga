// Staff document expiry, as the employee page and the dashboard show it.
export const EXPIRY_WARNING_DAYS = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How a dated document should look. Returns null when there is no usable date.
 * `today` is injectable so the rule can be tested without the clock.
 */
export function documentExpiryState(expiresOn, today = new Date()) {
  const iso = String(expiresOn || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [year, month, day] = iso.split("-").map(Number);
  const expires = new Date(year, month - 1, day).getTime();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  const days = Math.round((expires - start) / DAY_MS);
  if (days < 0) return { tone: "danger", days, label: "Expired" };
  if (days === 0) return { tone: "warning", days, label: "Expires today" };
  if (days <= EXPIRY_WARNING_DAYS) {
    return { tone: "warning", days, label: `Expires in ${days} day${days === 1 ? "" : "s"}` };
  }
  return { tone: "ok", days, label: "Valid" };
}
