import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Receipt } from "@phosphor-icons/react";
import api from "../lib/api";
import { errText } from "../lib/errors";
import { formatDate, formatINR } from "../lib/format";
import { confirmAction } from "../lib/confirm";
import { COST_STATE, basisText, chargeFor, cleanMarkup, selectedTotal } from "../lib/recoverableCosts";

/**
 * Costs to bill the client: the project's vendor bills (consultants, purchases).
 * Mark the ones the client pays, with the studio's markup, then put them on a
 * draft invoice. Rules: backend/core/recoverable_costs.py.
 */
export default function RecoverableCosts({ projectId, onChanged }) {
  const [data, setData] = useState(null);
  const [hidden, setHidden] = useState(false);
  const [failed, setFailed] = useState(false);
  const [markups, setMarkups] = useState({});
  const [selected, setSelected] = useState([]);
  const [busy, setBusy] = useState("");

  const load = () => {
    setFailed(false);
    return api.get(`/projects/${projectId}/recoverable-costs`).then(({ data: d }) => {
      setData(d);
      setMarkups(Object.fromEntries(d.rows.map((r) => [r.bill_id, String(r.markup_pct || "")])));
      setSelected(d.rows.filter((r) => r.state === "to_bill").map((r) => r.bill_id));
    }).catch((e) => {
      if (e?.response?.status === 403) setHidden(true);   // no access to vendor costs: nothing to show
      else setFailed(true);
    });
  };
  useEffect(() => { load(); }, [projectId]);   // eslint-disable-line react-hooks/exhaustive-deps

  if (hidden) return null;
  if (failed) {
    return (
      <div className="border border-dashed border-[var(--line)] rounded-md p-4 text-sm" data-testid="recoverable-costs">
        The costs to bill could not be loaded. <button type="button" className="font-semibold underline" onClick={load}>Try again</button>
      </div>
    );
  }
  if (!data) return <div className="overline">LOADING…</div>;

  const save = async (row, recover, markupText) => {
    const markup = cleanMarkup(markupText);
    if (markup === null) { toast.error("Markup must be a number from 0 to 100"); return; }
    setBusy(row.bill_id);
    try {
      await api.patch(`/vendor-bills/${row.bill_id}/recovery`, { recover, markup_pct: recover ? markup : 0 });
      await load();
      onChanged?.();
    } catch (e) {
      toast.error(errText(e, "Could not save this cost"));
    } finally {
      setBusy("");
    }
  };

  // A markup being typed shows in the charge and the total straight away; it is saved when the box is left.
  const previewCharge = (r) => (r.state === "to_bill" ? chargeFor(r.cost, cleanMarkup(markups[r.bill_id] ?? "") ?? r.markup_pct) : r.charge);
  const toBill = data.rows.filter((r) => r.state === "to_bill");
  const chosen = toBill.filter((r) => selected.includes(r.bill_id));
  const total = selectedTotal(data.rows.map((r) => ({ ...r, charge: previewCharge(r) })), selected);

  const invoice = async () => {
    if (!chosen.length) return;
    const ok = await confirmAction({
      title: `Put ${chosen.length === 1 ? "this cost" : `${chosen.length} costs`} on a draft invoice?`,
      body: `A draft invoice for ${formatINR(total)}, one line per cost, for this project's client. `
        + "Nothing is posted to the accounts until you send it. Check GST and the due date on the invoice first.",
      confirmLabel: "Make draft invoice",
    });
    if (!ok) return;
    setBusy("invoice");
    try {
      const { data: out } = await api.post(`/projects/${projectId}/recoverable-costs/invoice`, { bill_ids: chosen.map((r) => r.bill_id) });
      toast.success(`Draft invoice ${out.invoice.number} made for ${formatINR(out.invoice.total)}`);
      await load();
      onChanged?.();
    } catch (e) {
      toast.error(errText(e, "The invoice could not be made"));
      await load();
    } finally {
      setBusy("");
    }
  };

  return (
    <section className="card-flat space-y-3" aria-labelledby="costs-to-bill" data-testid="recoverable-costs">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 id="costs-to-bill" className="overline">COSTS TO BILL THE CLIENT</h3>
          <p className="text-xs text-[var(--ink-2)] mt-1 max-w-2xl">
            Consultant and purchase bills on this project. Mark the ones the client pays, add your markup,
            then put them on a draft invoice. {basisText(data.basis)}
          </p>
        </div>
        {data.summary.to_bill_count > 0 && (
          <div className="text-right text-xs text-[var(--ink-2)]">
            <div className="font-mono font-semibold text-base text-[var(--ink)]">{formatINR(data.summary.to_bill_charge)}</div>
            not billed yet
          </div>
        )}
      </div>

      {data.rows.length === 0 ? (
        <p className="text-sm text-[var(--ink-3)]">No vendor bills on this project yet. A bill recorded under Vendors with this project shows here.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm min-w-[560px]">
            <thead className="text-xs text-[var(--ink-3)]">
              <tr>
                <th className="w-8 p-2"><span className="sr-only">Choose</span></th>
                <th className="text-left p-2 font-semibold">Bill</th>
                <th className="text-right p-2 font-semibold">Cost</th>
                <th className="text-left p-2 font-semibold whitespace-nowrap">Client pays · markup</th>
                <th className="text-right p-2 font-semibold whitespace-nowrap">To charge</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => {
                const [label, chip] = COST_STATE[r.state] || [r.state, "chip-draft"];
                const typed = markups[r.bill_id] ?? "";
                const preview = previewCharge(r);
                const locked = !data.can_edit || r.state === "billed" || busy === r.bill_id;
                return (
                  <tr key={r.bill_id} className="border-t border-[var(--line)] align-top" data-testid={`cost-${r.bill_number || r.bill_id}`}>
                    <td className="p-2">
                      {r.state === "to_bill" && data.can_invoice && (
                        <input type="checkbox" aria-label={`Bill ${r.bill_number || "this cost"} now`}
                               checked={selected.includes(r.bill_id)}
                               onChange={(e) => setSelected((s) => (e.target.checked ? [...s, r.bill_id] : s.filter((id) => id !== r.bill_id)))} />
                      )}
                    </td>
                    <td className="p-2 min-w-0">
                      <div className="font-semibold">{r.vendor_name || "Vendor"} <span className="font-mono text-xs text-[var(--ink-3)]">{r.bill_number}</span></div>
                      {r.description && <div className="text-xs text-[var(--ink-2)] truncate max-w-[260px]" title={r.description}>{r.description}</div>}
                      <div className="text-[11px] text-[var(--ink-3)] mt-0.5">
                        {formatDate(r.bill_date)} · <span className={`status-chip ${chip} !text-[10px]`}>{label}</span>
                        {r.invoice && <> on <Link to="/invoices" className="underline">{r.invoice.number}</Link> ({r.invoice.status})</>}
                      </div>
                    </td>
                    <td className="p-2 text-right font-mono tabular whitespace-nowrap">{formatINR(r.cost)}</td>
                    <td className="p-2">
                      <div className="flex items-center gap-2 text-xs whitespace-nowrap">
                        <label className="inline-flex items-center gap-1.5">
                          <input type="checkbox" checked={r.recover || r.state === "billed"} disabled={locked}
                                 onChange={(e) => save(r, e.target.checked, typed)}
                                 data-testid={`cost-recover-${r.bill_number || r.bill_id}`} />
                          {r.state === "billed" ? "Billed" : r.recover ? "Yes" : "No"}
                        </label>
                        {r.recover && r.state === "to_bill" && (
                          <span className="inline-flex items-center gap-1">
                            +<input type="number" min="0" max="100" step="0.5" inputMode="decimal" className="input-flat !h-8 w-16 text-right"
                                    aria-label={`Markup on ${r.bill_number || "this cost"}, percent`} placeholder="0"
                                    value={typed} disabled={locked}
                                    onChange={(e) => setMarkups((m) => ({ ...m, [r.bill_id]: e.target.value }))}
                                    onBlur={() => { if (cleanMarkup(typed) !== r.markup_pct) save(r, true, typed); }}
                                    onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
                                    data-testid={`cost-markup-${r.bill_number || r.bill_id}`} />%
                          </span>
                        )}
                        {r.state === "billed" && r.markup_pct > 0 && <span className="text-[var(--ink-3)]">+{r.markup_pct}%</span>}
                      </div>
                    </td>
                    <td className="p-2 text-right font-mono tabular font-semibold whitespace-nowrap">{r.state === "studio" ? "—" : formatINR(preview)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {toBill.length > 0 && data.can_invoice && (
        <div className="flex flex-wrap items-center justify-end gap-3 pt-1">
          {!data.has_client && <span className="text-xs text-[var(--warning)]">Add the client to this project to bill these costs.</span>}
          <button type="button" className="btn-primary" disabled={!chosen.length || !data.has_client || busy === "invoice"}
                  onClick={invoice} data-testid="costs-invoice">
            <Receipt size={14} /> {busy === "invoice" ? "Making invoice…" : `Put ${chosen.length} on a draft invoice · ${formatINR(total)}`}
          </button>
        </div>
      )}
    </section>
  );
}
