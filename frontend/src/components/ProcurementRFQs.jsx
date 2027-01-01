import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Plus, Trash, CheckCircle, X } from "@phosphor-icons/react";
import api from "../lib/api";
import { confirmAction } from "../lib/confirm";
import { formatDate, formatINR } from "../lib/format";

const inr = (n) => formatINR(n, { decimals: 2 });

export default function ProcurementRFQs({ vendors = [], onAwarded }) {
  const [rfqs, setRfqs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showNew, setShowNew] = useState(false);
  const [title, setTitle] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [lines, setLines] = useState([{ item_name: "", quantity: "1", unit: "nos" }]);
  const [quoteFor, setQuoteFor] = useState(null);
  const [qVendor, setQVendor] = useState("");
  const [qLead, setQLead] = useState("");
  const [qRates, setQRates] = useState({});

  const load = async () => {
    setLoading(true);
    try {
      const { data } = await api.get("/rfqs");
      setRfqs(Array.isArray(data) ? data : []);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not load RFQs");
    } finally { setLoading(false); }
  };

  useEffect(() => { load(); }, []);

  const create = async (e) => {
    e.preventDefault();
    try {
      await api.post("/rfqs", {
        title, due_date: dueDate || null,
        lines: lines.map((l) => ({ item_name: l.item_name, quantity: Number(l.quantity), unit: l.unit || "nos" })),
      });
      toast.success("RFQ created");
      setShowNew(false); setTitle(""); setDueDate("");
      setLines([{ item_name: "", quantity: "1", unit: "nos" }]);
      load();
    } catch (err) { toast.error(err?.response?.data?.detail || "Could not create RFQ"); }
  };

  const openQuote = (rfq) => {
    setQuoteFor(rfq);
    setQVendor("");
    setQLead("");
    setQRates(Object.fromEntries(rfq.lines.map((l) => [l.id, { unit_price: "", tax_rate: "18" }])));
  };

  const saveQuote = async (e) => {
    e.preventDefault();
    if (!quoteFor || !qVendor) return;
    try {
      await api.post(`/rfqs/${quoteFor.id}/quotes`, {
        vendor_id: qVendor,
        lead_time_days: qLead === "" ? null : Number(qLead),
        line_rates: quoteFor.lines.map((l) => ({
          rfq_line_id: l.id,
          unit_price: Number(qRates[l.id]?.unit_price || 0),
          tax_rate: Number(qRates[l.id]?.tax_rate || 0),
        })),
      });
      toast.success("Vendor quote recorded");
      setQuoteFor(null);
      load();
    } catch (err) { toast.error(err?.response?.data?.detail || "Could not save vendor quote"); }
  };

  const award = async (rfq, q) => {
    if (!await confirmAction(`Award ${rfq.rfq_number} to ${q.vendor_name} for ${inr(q.grand_total)}? A draft PO will be created.`)) return;
    try {
      const { data } = await api.post(`/rfqs/${rfq.id}/award`, { vendor_id: q.vendor_id });
      toast.success(`Awarded! Draft ${data.purchase_order.po_number} created`);
      load();
      onAwarded && onAwarded();
    } catch (err) { toast.error(err?.response?.data?.detail || "Could not award RFQ"); }
  };

  const remove = async (rfq) => {
    if (!await confirmAction(`Delete ${rfq.rfq_number}?`)) return;
    try { await api.delete(`/rfqs/${rfq.id}`); load(); }
    catch (err) { toast.error(err?.response?.data?.detail || "Could not delete RFQ"); }
  };

  return (
    <div className="space-y-4" data-testid="rfq-section">
      <div className="flex items-center justify-between">
        <div className="text-sm text-[var(--ink-2)]">Compare vendor quotes side by side and convert the winner into a draft PO.</div>
        <button type="button" className="btn-primary text-xs" onClick={() => setShowNew((s) => !s)}>
          {showNew ? <><X size={13} /> Cancel</> : <><Plus size={13} /> New RFQ</>}
        </button>
      </div>

      {showNew && (
        <form onSubmit={create} className="card-flat space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <input required placeholder="RFQ title (e.g. Master Bedroom Veneer)" className="input-flat md:col-span-2" value={title} onChange={(e) => setTitle(e.target.value)} />
            <input type="date" aria-label="Due date" className="input-flat" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </div>
          {lines.map((l, idx) => (
            <div key={idx} className="grid grid-cols-12 gap-2 text-xs">
              <input required placeholder="Item description" className="input-flat col-span-6" value={l.item_name} onChange={(e) => setLines(lines.map((r, i) => i === idx ? { ...r, item_name: e.target.value } : r))} />
              <input required type="number" step="any" min="0.01" placeholder="Qty" className="input-flat col-span-3" value={l.quantity} onChange={(e) => setLines(lines.map((r, i) => i === idx ? { ...r, quantity: e.target.value } : r))} />
              <input placeholder="Unit" className="input-flat col-span-2" value={l.unit} onChange={(e) => setLines(lines.map((r, i) => i === idx ? { ...r, unit: e.target.value } : r))} />
              {lines.length > 1 && <button type="button" className="btn-ghost col-span-1" onClick={() => setLines(lines.filter((_, i) => i !== idx))} aria-label="Remove"><Trash size={12} /></button>}
            </div>
          ))}
          <div className="flex justify-between">
            <button type="button" className="btn-ghost text-xs" onClick={() => setLines([...lines, { item_name: "", quantity: "1", unit: "nos" }])}><Plus size={12} /> Add line</button>
            <button type="submit" className="btn-primary text-xs">Save RFQ</button>
          </div>
        </form>
      )}

      {quoteFor && (
        <form onSubmit={saveQuote} className="card-flat space-y-3 border-[var(--accent)]">
          <div className="flex items-center justify-between">
            <div className="overline">RECORD QUOTE · {quoteFor.rfq_number}</div>
            <button type="button" className="btn-icon" onClick={() => setQuoteFor(null)} aria-label="Close"><X size={14} /></button>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
            <select required className="input-flat md:col-span-2" value={qVendor} onChange={(e) => setQVendor(e.target.value)}>
              <option value="">— Select vendor —</option>
              {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </select>
            <input type="number" min="0" placeholder="Lead time (days)" className="input-flat" value={qLead} onChange={(e) => setQLead(e.target.value)} />
          </div>
          {quoteFor.lines.map((l) => (
            <div key={l.id} className="grid grid-cols-12 gap-2 items-center text-xs">
              <div className="col-span-6">{l.item_name} ({l.quantity} {l.unit})</div>
              <input required type="number" min="0" step="0.01" placeholder="Unit rate (₹)" className="input-flat col-span-3"
                value={qRates[l.id]?.unit_price ?? ""} onChange={(e) => setQRates({ ...qRates, [l.id]: { ...qRates[l.id], unit_price: e.target.value } })} />
              <input required type="number" min="0" max="100" step="0.01" placeholder="GST %" className="input-flat col-span-3"
                value={qRates[l.id]?.tax_rate ?? "18"} onChange={(e) => setQRates({ ...qRates, [l.id]: { ...qRates[l.id], tax_rate: e.target.value } })} />
            </div>
          ))}
          <div className="flex justify-end"><button type="submit" className="btn-primary text-xs">Save vendor quote</button></div>
        </form>
      )}

      {loading ? <div className="overline">LOADING RFQS…</div> : rfqs.length === 0 ? (
        <div className="border border-[var(--line)] p-8 text-center text-sm text-[var(--ink-3)]">No RFQs created yet.</div>
      ) : rfqs.map((rfq) => (
        <div key={rfq.id} className="border border-[var(--line)] bg-white p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-semibold"><span className="font-mono text-xs mr-2 text-[var(--ink-3)]">{rfq.rfq_number}</span>{rfq.title}</div>
              <div className="text-xs text-[var(--ink-3)]">{rfq.lines.length} item(s) · {rfq.quote_count} quote(s){rfq.due_date ? ` · Due ${formatDate(rfq.due_date)}` : ""}</div>
            </div>
            <div className="flex items-center gap-2">
              <span className={`status-chip ${rfq.status === "awarded" ? "chip-paid" : "chip-draft"}`}>{rfq.status}</span>
              {rfq.status === "open" && (
                <>
                  <button type="button" className="btn-ghost text-xs" onClick={() => openQuote(rfq)}><Plus size={12} /> Add quote</button>
                  <button type="button" className="btn-ghost text-[var(--danger)]" onClick={() => remove(rfq)} aria-label="Delete RFQ"><Trash size={13} /></button>
                </>
              )}
            </div>
          </div>
          {(rfq.quotes || []).length > 0 && (
            <div className="overflow-x-auto border border-[var(--line-soft)]">
              <table className="w-full text-xs">
                <thead className="bg-[var(--surface-2)] overline text-left">
                  <tr><th className="p-2">Vendor</th><th className="p-2 text-right">Lead time</th><th className="p-2 text-right">Total (incl. tax)</th><th className="p-2" /></tr>
                </thead>
                <tbody>
                  {[...rfq.quotes].sort((a, b) => a.grand_total - b.grand_total).map((q) => (
                    <tr key={q.vendor_id} className="border-t border-[var(--line-soft)]">
                      <td className="p-2 font-semibold">{q.vendor_name}{q.grand_total === rfq.lowest_total && rfq.quote_count > 1 && <span className="ml-2 text-[10px] text-[var(--success)] font-mono">LOWEST</span>}</td>
                      <td className="p-2 text-right font-mono">{q.lead_time_days != null ? `${q.lead_time_days} d` : "—"}</td>
                      <td className="p-2 text-right font-mono font-semibold">{inr(q.grand_total)}</td>
                      <td className="p-2 text-right">
                        {rfq.status === "open" ? (
                          <button type="button" className="btn-ghost text-[11px] text-[var(--accent-strong)]" onClick={() => award(rfq, q)}>
                            <CheckCircle size={12} /> Award → PO
                          </button>
                        ) : rfq.awarded_vendor_id === q.vendor_id ? (
                          <span className="text-[11px] text-[var(--success)] font-semibold">Awarded</span>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
