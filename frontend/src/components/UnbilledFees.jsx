import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import api from "../lib/api";
import { formatINR } from "../lib/format";
import { UNBILLED_STATUS_LABEL, phaseShareWarning, unbilledNote } from "../lib/unbilled";

// A figure from the server, or a dash when the project has none (no fee, or no phase plan).
const figureOrDash = (value) => (value === null || value === undefined ? "—" : formatINR(value));

function Stat({ label, value, testid }) {
  return (
    <div className="border border-[var(--line)] rounded-md px-4 py-3">
      <div className="text-xs text-[var(--ink-2)]">{label}</div>
      <div className="text-lg font-semibold" data-testid={testid}>{value}</div>
    </div>
  );
}

function phaseLine(row) {
  if (!row.phases_total) return "No phases yet";
  return `${row.phases_done} of ${row.phases_total} phases done`;
}

/**
 * Unbilled fees: the fee each project has earned through completed phases and not yet invoiced.
 * Amounts are before GST. A project with no agreed fee shows "Fee not set" and no earned figure.
 */
export default function UnbilledFees() {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    api.get("/accounting/unbilled-fees")
      .then(({ data: body }) => { if (live) setData(body); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, []);

  if (failed) {
    return <p className="text-sm text-[var(--ink-2)]">Could not load unbilled fees. Reload the page to try again.</p>;
  }
  if (!data) {
    return <p className="text-sm text-[var(--ink-2)]">Loading unbilled fees…</p>;
  }

  const { rows, totals } = data;
  const notCounted = totals.fee_not_set + totals.no_phase_plan;

  return (
    <div className="space-y-5" data-testid="unbilled-fees">
      <div>
        <div className="font-semibold">Unbilled fees</div>
        <p className="text-xs text-[var(--ink-2)]">
          Fee earned through completed phases that has not been invoiced yet. Amounts are before GST.
          Totals cover projects with an agreed fee and a phase plan
          {notCounted > 0 && `; ${notCounted} ${notCounted === 1 ? "project is" : "projects are"} not counted yet`}.
        </p>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Stat label="Earned to date" value={formatINR(totals.earned)} testid="unbilled-earned" />
        <Stat label="Invoiced" value={formatINR(totals.invoiced)} testid="unbilled-invoiced" />
        <Stat label="To invoice" value={formatINR(totals.to_invoice)} testid="unbilled-to-invoice" />
        <Stat label="Billed ahead" value={formatINR(totals.billed_ahead)} testid="unbilled-billed-ahead" />
      </div>

      {rows.length === 0 ? (
        <p className="text-sm text-[var(--ink-2)]" data-testid="unbilled-empty">
          No project has an agreed fee, a phase plan or an invoice yet.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-testid="unbilled-table">
            <thead>
              <tr className="text-left text-xs text-[var(--ink-2)] border-b border-[var(--line)]">
                <th className="py-2 pr-3 font-medium">Project</th>
                <th className="py-2 pr-3 font-medium text-right">Agreed fee</th>
                <th className="py-2 pr-3 font-medium text-right">Earned</th>
                <th className="py-2 pr-3 font-medium text-right">Invoiced</th>
                <th className="py-2 pr-3 font-medium text-right">Unbilled</th>
                <th className="py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.project_id} className="border-b border-[var(--line)] align-top" data-testid="unbilled-row">
                  <td className="py-2 pr-3">
                    <Link to={`/projects/${row.project_id}`} className="underline underline-offset-2">
                      {row.project_name}
                    </Link>
                    <div className="text-xs text-[var(--ink-2)]">{phaseLine(row)}</div>
                  </td>
                  <td className="py-2 pr-3 text-right">{row.agreed_fee === null ? "Not set" : formatINR(row.agreed_fee)}</td>
                  <td className="py-2 pr-3 text-right">{figureOrDash(row.earned)}</td>
                  <td className="py-2 pr-3 text-right">{formatINR(row.invoiced)}</td>
                  <td className="py-2 pr-3 text-right">{figureOrDash(row.unbilled)}</td>
                  <td className="py-2">
                    <div className="font-medium">{UNBILLED_STATUS_LABEL[row.status]}</div>
                    <div className="text-xs text-[var(--ink-2)]">{unbilledNote(row, formatINR)}</div>
                    {phaseShareWarning(row) && (
                      <div className="text-xs text-[var(--ink-2)]">{phaseShareWarning(row)}</div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
