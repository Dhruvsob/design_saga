// Wording for the Connections page (pure, unit-tested). The server decides
// each state (backend/routes/connections.py); this only names it.

export const CARD_STATE = {
  ok: { label: "Working", chip: "chip-approved" },
  attention: { label: "Needs a look", chip: "chip-medium" },
  off: { label: "Not set up", chip: "chip-low" },
};

export const JOB_STATE = {
  ok: { label: "On time", chip: "chip-approved" },
  late: { label: "Late", chip: "chip-medium" },
  failing: { label: "Failing", chip: "chip-high" },
  not_run: { label: "Not run yet", chip: "chip-low" },
};

export function cardState(state) {
  return CARD_STATE[state] || CARD_STATE.off;
}

export function jobState(state) {
  return JOB_STATE[state] || JOB_STATE.not_run;
}

export function everyText(minutes) {
  const m = Number(minutes) || 0;
  if (m <= 1) return "Every minute";
  if (m < 60) return `Every ${m} minutes`;
  const hours = Math.round(m / 60);
  return hours === 1 ? "Every hour" : `Every ${hours} hours`;
}

/** "3 working · 2 need a look · 1 not set up" for the top of the page. */
export function connectionsSummary(cards) {
  const count = (s) => (cards || []).filter((c) => c.state === s).length;
  const parts = [];
  if (count("ok")) parts.push(`${count("ok")} working`);
  if (count("attention")) parts.push(`${count("attention")} ${count("attention") === 1 ? "needs" : "need"} a look`);
  if (count("off")) parts.push(`${count("off")} not set up`);
  return parts.join(" · ");
}
