// Unbilled fees: wording for the server's per-project fee position (GET /accounting/unbilled-fees).
// The server decides each status and every amount. These helpers only word them.

export const UNBILLED_STATUS_LABEL = {
  unbilled: "To invoice",
  billed_ahead: "Billed ahead",
  up_to_date: "Up to date",
  no_phase_plan: "No phase plan",
  fee_not_set: "Fee not set",
};

// The line under a project's status, in plain words. `money` formats an amount, for example formatINR.
export function unbilledNote(row, money = String) {
  switch (row.status) {
    case "unbilled":
      return `${money(row.unbilled)} earned on completed phases, not invoiced yet`;
    case "billed_ahead":
      return `${money(-row.unbilled)} invoiced ahead of completed phases`;
    case "up_to_date":
      return "Everything earned so far has been invoiced";
    case "no_phase_plan":
      return "Add a phase plan to see the fee earned";
    case "fee_not_set":
      return "Set the fee on the project to see the fee earned";
    default:
      return "";
  }
}

// A warning when the phase fee shares do not add up to the whole fee.
export function phaseShareWarning(row) {
  if (!row.phases_total || Math.abs(row.phase_share_total_pct - 100) < 0.005) return "";
  return `Phase shares add to ${row.phase_share_total_pct}%, not 100%`;
}
