// Stage gate for a project phase (PRJ-01, RIBA stages): a phase can be marked done only
// when every checklist item is ticked. The server enforces the same rule; this drives the UI.

/** Counts for a phase's stage-gate checklist. An empty checklist has nothing open, so it is complete. */
export function gateSummary(items) {
  const list = Array.isArray(items) ? items : [];
  const open = list.filter((item) => !item.done);
  return {
    total: list.length,
    ticked: list.length - open.length,
    open: open.length,
    labels: open.map((item) => item.label),
    complete: open.length === 0,
  };
}
