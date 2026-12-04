// Daily site reports (pure, unit-tested). The rules live on the server
// (backend/routes/site_reports.py); this file words and arranges them.

export const WEATHER = [
  ["clear", "Clear"], ["cloudy", "Cloudy"], ["rain", "Rain"],
  ["heavy_rain", "Heavy rain"], ["very_hot", "Very hot"], ["cold", "Cold"],
];

export const COMMON_TRADES = [
  "Carpenter", "Mason", "Electrician", "Plumber", "Painter", "Tiler", "False ceiling",
  "Fabricator", "Polish", "Helper", "Supervisor",
];

export function weatherLabel(key) {
  return (WEATHER.find(([k]) => k === key) || [null, ""])[1];
}

export function crewTotal(crew) {
  return (crew || []).reduce((sum, row) => sum + (Number(row?.count) || 0), 0);
}

/** "Carpenter 6 · Electrician 2" */
export function crewSummary(crew) {
  return (crew || []).filter((r) => r?.trade && Number(r.count) > 0)
    .map((r) => `${r.trade} ${Number(r.count)}`).join(" · ");
}

function dmy(iso) {
  const [y, m, d] = String(iso || "").slice(0, 10).split("-");
  return y && m && d ? `${d}/${m}/${y}` : "";
}

/** A short update for the client. Hold-ups, visitors and head counts stay inside the studio. */
export function clientUpdateText(report, projectName) {
  const lines = [`Site update · ${projectName || report.project_name || "your project"} · ${dmy(report.report_date)}`,
    "", "Work done:", String(report.work_done || "").trim()];
  if (report.materials) lines.push("", `Materials received: ${report.materials}`);
  if (report.progress_pct !== null && report.progress_pct !== undefined) lines.push("", `Overall progress: ${report.progress_pct}%`);
  if (report.next_day_plan) lines.push("", `Next on site: ${report.next_day_plan}`);
  return lines.join("\n");
}

export function whatsappHref(number, text) {
  const body = encodeURIComponent(text);
  return number ? `https://wa.me/${number}?text=${body}` : `https://wa.me/?text=${body}`;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** The last `days` days up to `today` (YYYY-MM-DD), newest first, each with its report or null. */
export function recentDays(reports, today, days = 7) {
  const byDay = new Map((reports || []).map((r) => [r.report_date, r]));
  const base = Date.parse(`${today}T00:00:00Z`);
  if (Number.isNaN(base)) return [];
  return Array.from({ length: days }, (_, i) => {
    const at = new Date(base - i * 86400000);
    const day = at.toISOString().slice(0, 10);
    return { day, label: `${DAY_NAMES[at.getUTCDay()]} ${at.getUTCDate()}`, report: byDay.get(day) || null };
  });
}

/** Blank form, or the report's own values for editing. */
export function reportForm(report, today) {
  return {
    report_date: report?.report_date || today,
    weather: report?.weather || "",
    crew: report?.crew?.length ? report.crew.map((r) => ({ trade: r.trade, count: String(r.count ?? ""), contractor: r.contractor || "" }))
      : [{ trade: "", count: "", contractor: "" }],
    work_done: report?.work_done || "",
    materials: report?.materials || "",
    issues: report?.issues || "",
    work_stopped: Boolean(report?.work_stopped),
    visitors: report?.visitors || "",
    next_day_plan: report?.next_day_plan || "",
    progress_pct: report?.progress_pct ?? "",
  };
}

/** What the server takes: blank crew rows dropped, numbers as numbers, blanks as null. */
export function reportPayload(form) {
  const text = (v) => (String(v || "").trim() || null);
  const progress = String(form.progress_pct ?? "").trim();
  return {
    weather: form.weather || null,
    crew: (form.crew || []).filter((r) => String(r.trade || "").trim())
      .map((r) => ({ trade: String(r.trade).trim(), count: Math.max(0, Math.round(Number(r.count) || 0)), contractor: text(r.contractor) })),
    work_done: String(form.work_done || "").trim(),
    materials: text(form.materials),
    issues: text(form.issues),
    work_stopped: Boolean(form.work_stopped),
    visitors: text(form.visitors),
    next_day_plan: text(form.next_day_plan),
    progress_pct: progress === "" ? null : Math.min(100, Math.max(0, Math.round(Number(progress) || 0))),
  };
}
