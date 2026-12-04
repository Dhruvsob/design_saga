// Vendor costs passed on to the client (pure, unit-tested). The server decides the
// cost, the markup and what is billed (backend/core/recoverable_costs.py); this
// file words it and previews a markup while it is typed.

export const COST_STATE = {
  to_bill: ["To bill", "chip-sent"],
  billed: ["On invoice", "chip-paid"],
  studio: ["Studio's cost", "chip-draft"],
};

export function basisText(basis) {
  return basis === "before_gst"
    ? "Costs are before GST, because the studio claims that GST back."
    : "Costs include the GST paid, because the studio has no GSTIN to claim it back.";
}

/** Cost plus markup, in whole paise, rounded half-up like the server. */
export function chargeFor(cost, markupPct) {
  const paise = Math.round((Number(cost) || 0) * 100);
  const extra = Math.round((paise * (Number(markupPct) || 0)) / 100);
  return (paise + extra) / 100;
}

/** Sum of the chosen rows that can still be billed. */
export function selectedTotal(rows, selected) {
  const chosen = new Set(selected || []);
  const paise = (rows || []).filter((r) => r.state === "to_bill" && chosen.has(r.bill_id))
    .reduce((sum, r) => sum + Math.round((Number(r.charge) || 0) * 100), 0);
  return paise / 100;
}

/** A typed markup the server accepts (0 to 100), or null when it is not a number. */
export function cleanMarkup(value) {
  const text = String(value ?? "").trim();
  if (text === "") return 0;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0 || n > 100) return null;
  return Math.round(n * 100) / 100;
}
