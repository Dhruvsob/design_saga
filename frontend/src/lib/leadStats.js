// Win rate by lead source (2026-12-04): which sources bring work that is won.
// Pure and unit-tested. Win rate = won ÷ (won + lost); open leads are not
// counted until they close, so a source with only new leads shows no rate yet.

export const NO_SOURCE = "Not recorded";

function outcome(lead, wonStage, lostStage) {
  if (lead.converted_project_id || lead.stage === wonStage) return "won";
  if (lead.stage === lostStage) return "lost";
  return "open";
}

function withRate(row) {
  const closed = row.won + row.lost;
  return { ...row, winRate: closed ? Math.round((row.won / closed) * 100) : null };
}

export function winRateBySource(leads, { wonStage = "Won", lostStage = "Lost" } = {}) {
  const rows = new Map();
  for (const lead of leads || []) {
    const source = String(lead.source || "").trim() || NO_SOURCE;
    const row = rows.get(source) || { source, total: 0, won: 0, lost: 0, open: 0 };
    row.total += 1;
    row[outcome(lead, wonStage, lostStage)] += 1;
    rows.set(source, row);
  }
  return [...rows.values()].map(withRate)
    .sort((a, b) => b.won - a.won || b.total - a.total || a.source.localeCompare(b.source));
}

export function overallWinRate(rows) {
  const total = (rows || []).reduce((acc, r) => ({
    source: "All sources", total: acc.total + r.total, won: acc.won + r.won,
    lost: acc.lost + r.lost, open: acc.open + r.open,
  }), { source: "All sources", total: 0, won: 0, lost: 0, open: 0 });
  return withRate(total);
}
