import { formatINR, roundPaise } from "./format";

export const FEE_LABELS = {
  lump_sum: "Lump Sum",
  percentage_consultancy: "Consultancy %",
  turnkey: "Turnkey",
  per_sqft: "Per Sq Ft",
};

/** A typed value counts as entered, zero included. Only a blank input is missing. */
export const entered = (v) => v !== undefined && v !== null && v !== "";

/**
 * Calculated fee from a form/project object, or null when inputs are incomplete.
 * Zero is a real fee (a lump sum of 0 is a valid entry), so callers must test
 * for null, never for falsiness. Rounded to paise, as the server rounds it.
 */
export function feeCalc(f) {
  const fst = f.fee_structure_type;
  if (fst === "lump_sum") return entered(f.fee_lump_sum_amount) ? Number(f.fee_lump_sum_amount) : null;
  if (fst === "percentage_consultancy") {
    if (!entered(f.fee_project_value) || !entered(f.fee_percentage)) return null;
    return roundPaise(Number(f.fee_project_value) * Number(f.fee_percentage) / 100);
  }
  if (fst === "turnkey") return entered(f.fee_contract_value) ? Number(f.fee_contract_value) : null;
  if (fst === "per_sqft") {
    if (!entered(f.site_area_sqft) || !entered(f.fee_rate_per_sqft)) return null;
    return roundPaise(Number(f.site_area_sqft) * Number(f.fee_rate_per_sqft));
  }
  return null;
}

/**
 * What "still to receive" is counted against (mirrors backend core/fees.py):
 * the agreed fee for lump sum / consultancy % / per sq ft, the contract value
 * for turnkey, the project value when no fee type is set.
 */
export function collectionBasis(money = {}) {
  const kind = money.basis_kind || "project_value";
  const label = kind === "agreed_fee" ? "Agreed fee" : kind === "contract_value" ? "Contract value" : "Project value";
  const amount = money.basis ?? money.project_value ?? 0;
  return { kind, label, amount };
}

/**
 * One-line fee summary for a project, or null when no fee type is set.
 * Zero shows as ₹0. An incomplete fee says so, rather than showing some
 * other figure in its place.
 */
export function projectFeeDisplay(p) {
  const fst = p.fee_structure_type;
  if (!fst) return null;
  const label = FEE_LABELS[fst] || fst;
  const calc = feeCalc(p);
  if (calc === null) return `${label} · amount not set`;
  if (fst === "percentage_consultancy") return `${label} · ${p.fee_percentage}% = ${formatINR(calc)}`;
  if (fst === "per_sqft") return `${label} · ₹${p.fee_rate_per_sqft}/sq ft = ${formatINR(calc)}`;
  return `${label} · ${formatINR(calc)}`;
}
