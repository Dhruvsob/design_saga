import { formatINR } from "./format";

export const FEE_LABELS = {
  lump_sum: "Lump Sum",
  percentage_consultancy: "Consultancy %",
  turnkey: "Turnkey",
  per_sqft: "Per Sq Ft",
};

/** Calculated fee from a form/project object, or null when inputs are incomplete. */
const entered = (v) => v !== undefined && v !== null && v !== "";
export function feeCalc(f) {
  const fst = f.fee_structure_type;
  // Zero is a valid entry: only a blank input means "not yet calculated".
  if (fst === "lump_sum") return entered(f.fee_lump_sum_amount) ? Number(f.fee_lump_sum_amount) : null;
  if (fst === "percentage_consultancy") {
    if (!entered(f.fee_project_value) || !entered(f.fee_percentage)) return null;
    return Math.round(Number(f.fee_project_value) * Number(f.fee_percentage) / 100);
  }
  if (fst === "turnkey") return entered(f.fee_contract_value) ? Number(f.fee_contract_value) : null;
  if (fst === "per_sqft") {
    if (!entered(f.site_area_sqft) || !entered(f.fee_rate_per_sqft)) return null;
    return Number(f.site_area_sqft) * Number(f.fee_rate_per_sqft);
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

/** One-line fee summary for a project, or null when no fee type is set. */
export function projectFeeDisplay(p) {
  const fst = p.fee_structure_type;
  if (!fst) return null;
  const label = FEE_LABELS[fst] || fst;
  if (fst === "lump_sum" && p.fee_lump_sum_amount) return `${label} · ${formatINR(p.fee_lump_sum_amount)}`;
  if (fst === "percentage_consultancy" && p.fee_percentage) {
    const calc = p.fee_project_value ? formatINR(p.fee_project_value * p.fee_percentage / 100) : null;
    return `${label} · ${p.fee_percentage}%${calc ? ` = ${calc}` : ""}`;
  }
  if (fst === "turnkey" && p.fee_contract_value) return `${label} · ${formatINR(p.fee_contract_value)}`;
  if (fst === "per_sqft" && p.fee_rate_per_sqft) {
    const calc = p.site_area_sqft ? formatINR(p.site_area_sqft * p.fee_rate_per_sqft) : null;
    return `${label} · ₹${p.fee_rate_per_sqft}/sq ft${calc ? ` = ${calc}` : ""}`;
  }
  return label;
}
