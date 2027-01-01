import { useEffect, useMemo, useRef, useState } from "react";
import api, { optionalList } from "../lib/api";
import PageHero from "../components/PageHero";
import { formatDate, roundPaise, formatINR, statusLabel } from "../lib/format";
import { useAuth } from "../context/AuthContext";
import {
  Package, Plus, Warning, CheckSquare, PaperPlaneTilt, X, ArrowsClockwise, Truck, ClipboardText,
  PencilSimple, Trash, FilePdf, DownloadSimple,
} from "@phosphor-icons/react";
import { downloadCsv } from "../lib/csv";
import SearchSelect from "../components/SearchSelect";
import { confirmAction } from "../lib/confirm";
import RowActions from "../components/RowActions";
import { toast } from "sonner";
import { ArrowSquareOut, XCircle, Receipt } from "@phosphor-icons/react";
import { useNavigate } from "react-router-dom";
import PdfPreviewModal from "../components/PdfPreview";
import ProcurementRFQs from "../components/ProcurementRFQs";
import { usePaged } from "../components/Pager";
import ErrorSummary from "../components/ErrorSummary";
import { errorItems, formatDetail as fmtErr } from "../lib/errors";

const fmtMoney = (n) => formatINR(n);

const STATUS_TONE = {
  draft: "bg-[var(--line-soft)] text-[var(--ink-2)]",
  sent: "bg-[var(--hover)] text-[#5F5A4B]",
  partial: "bg-[var(--warning-soft)] text-[var(--warning)]",
  received: "bg-[var(--success-soft)] text-[var(--success)]",
  closed: "bg-[var(--success-soft)] text-[var(--success)]",
  cancelled: "bg-[var(--danger-soft)] text-[var(--danger)]",
};

export default function PurchaseOrders() {
  const { hasPerm } = useAuth();
  const [pos, setPos] = useState([]);
  const [vendors, setVendors] = useState([]);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [detail, setDetail] = useState(null);
  const [preview, setPreview] = useState(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [vendorFilter, setVendorFilter] = useState("");
  const [projectFilter, setProjectFilter] = useState("");
  const [view, setView] = useState("orders");
  const canUpdate = hasPerm("purchase_orders.update");
  const canBill = hasPerm("finance.create");
  const navigate = useNavigate();
  // Bills are recorded in one place (the vendor's Bills tab); this opens it with the PO filled in.
  const recordBill = (po) => navigate(`/vendors/${po.vendor_id}?tab=bills&po=${po.id}`);
  // Same server actions as the PO panel; the server refuses a cancel once goods are received.
  const quick = async (po, action) => {
    if (action === "cancel" && !await confirmAction(`Cancel ${po.po_number}?`)) return;
    try {
      await api.post(`/purchase-orders/${po.id}/${action}`);
      toast.success(action === "send" ? `${po.po_number} marked as sent` : `${po.po_number} cancelled`);
      load();
    } catch (e) { toast.error(typeof e?.response?.data?.detail === "string" ? e.response.data.detail : "Could not update the PO"); }
  };

  const load = async () => {
    setLoading(true);
    try {
      const [p, v] = await Promise.all([
        api.get("/purchase-orders"),
        api.get("/vendors"),
      ]);
      setPos(p.data); setVendors(v.data);
    } catch (e) {
      setErr(fmtErr(e?.response?.data?.detail));
    } finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  const poProjects = useMemo(() => {
    const m = new Map();
    for (const po of pos) {
      if (po.project_id && !m.has(po.project_id)) m.set(po.project_id, po.project_name || po.project_id);
    }
    return [...m.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [pos]);

  const filteredPos = useMemo(() => pos.filter((po) => {
    if (statusFilter !== "all" && po.status !== statusFilter) return false;
    if (vendorFilter && po.vendor_id !== vendorFilter) return false;
    if (projectFilter && po.project_id !== projectFilter) return false;
    const q = search.trim().toLowerCase();
    return !q || `${po.po_number} ${po.vendor_name || ""} ${po.project_name || ""}`.toLowerCase().includes(q);
  }), [pos, search, statusFilter, vendorFilter, projectFilter]);
  const { pageRows: pagedPos, pager: poPager } = usePaged(filteredPos, { key: "pos" });

  if (loading) return <div className="skeleton h-96"></div>;

  return (
    <div className="space-y-8" data-testid="po-page">
      <PageHero eyebrow="PROCUREMENT / PURCHASE ORDERS"
        title="Purchase orders"
        kicker="Auto 3-way match against Goods Receipts and vendor bills."
        count={pos.length}>
        {filteredPos.length > 0 && (
          <button type="button" className="btn-ghost" data-testid="po-export-csv" onClick={() => downloadCsv(
            "purchase-orders.csv",
            ["PO #", "Vendor", "Project", "Order Date", "Expected Delivery", "Grand Total", "Status"],
            filteredPos.map((po) => [po.po_number, po.vendor_name || "", po.project_name || "", po.order_date || "", po.expected_delivery || "", po.grand_total ?? 0, po.status || ""]),
          )}>
            <DownloadSimple size={14} /> Export CSV
          </button>
        )}
        {hasPerm("purchase_orders.create") && <button onClick={() => setShowCreate(true)} className="btn-primary" data-testid="create-po-btn">
          <Plus size={13}/> New PO
        </button>}
      </PageHero>

      {err && <div className="border border-[var(--danger)] bg-[var(--danger-soft)] p-3 text-sm text-[var(--danger)]"><Warning size={13} className="inline mr-1"/>{err}</div>}

      <div className="inline-flex border border-[var(--line)] p-0.5" role="tablist" aria-label="Procurement view">
        {[["orders", "Purchase orders"], ["rfqs", "RFQs & quote comparison"]].map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={view === k} onClick={() => setView(k)}
            className={`px-3 py-1.5 text-xs font-semibold ${view === k ? "bg-[var(--ink)] text-white" : "text-[var(--ink-2)] hover:text-[var(--ink)]"}`}>
            {label}
          </button>
        ))}
      </div>

      {view === "rfqs" ? (
        <ProcurementRFQs vendors={vendors} onAwarded={() => { load(); setView("orders"); }} />
      ) : (<>
      <div className="flex flex-wrap items-center gap-2">
        {[["all", "All"], ["draft", "Draft"], ["sent", "Sent"], ["partial", "Partial"], ["received", "Received"], ["cancelled", "Cancelled"]].map(([id, label]) => (
          <button key={id} type="button" onClick={() => setStatusFilter(id)}
            className={`px-3 py-1.5 text-xs rounded-full border transition ${statusFilter === id ? "bg-[var(--ink)] text-white border-[var(--ink)]" : "bg-white text-[var(--ink-2)] border-[var(--line)]"}`}>
            {label}
          </button>
        ))}
        {vendors.length > 0 && (
          <select aria-label="Filter POs by vendor" className="input-flat text-xs bg-white" value={vendorFilter} onChange={(e) => setVendorFilter(e.target.value)} data-testid="po-vendor-filter">
            <option value="">All vendors</option>
            {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
          </select>
        )}
        {poProjects.length > 0 && (
          <select aria-label="Filter POs by project" className="input-flat text-xs bg-white" value={projectFilter} onChange={(e) => setProjectFilter(e.target.value)} data-testid="po-project-filter">
            <option value="">All projects</option>
            {poProjects.map(([pid, name]) => <option key={pid} value={pid}>{name}</option>)}
          </select>
        )}
        <input className="input-flat ml-auto min-w-[220px]" placeholder="Search PO #, vendor or project…"
          value={search} onChange={(e) => setSearch(e.target.value)} data-testid="po-search" />
      </div>

      <div className="card-flat p-0 overflow-hidden">
        <div className="p-6 pb-4"><div className="overline">PO LEDGER · {filteredPos.length}</div></div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[960px]" data-testid="po-table">
            <thead className="bg-[var(--surface-2)] border-y border-[var(--line)]"><tr className="text-left">
              <Th>PO #</Th><Th>Vendor</Th><Th>Project</Th><Th>Order Date</Th><Th>Expected</Th>
              <Th>Grand Total</Th><Th>Status</Th><Th />
            </tr></thead>
            <tbody>
              {pagedPos.map((po) => (
                <tr key={po.id} className="row-hover border-b border-[var(--line-soft)] cursor-pointer"
                    onClick={() => setDetail(po.id)} data-testid={`po-row-${po.id}`}>
                  <Td className="font-mono text-sm accent-blue font-semibold">{po.po_number}</Td>
                  <Td className="text-sm">{po.vendor_name}</Td>
                  <Td className="text-xs text-[var(--ink-2)]">{po.project_name || "—"}</Td>
                  <Td className="font-mono text-xs">{formatDate(po.order_date)}</Td>
                  <Td className="font-mono text-xs">{formatDate(po.expected_delivery)}</Td>
                  <Td className="font-mono text-sm">{fmtMoney(po.grand_total)}</Td>
                  <Td><span className={`text-[10px] font-mono uppercase px-2 py-0.5 ${STATUS_TONE[po.status] || "bg-[var(--line-soft)]"}`}>{statusLabel(po.status)}</span></Td>
                  <td className="px-4 py-3 text-right align-middle" onClick={(e) => e.stopPropagation()}>
                    <RowActions label={po.po_number} testid={`po-actions-${po.id}`} actions={[
                      { label: "Open", icon: ArrowSquareOut, onSelect: () => setDetail(po.id) },
                      { label: "Purchase order PDF", icon: FilePdf, onSelect: () => setPreview(po) },
                      { label: "Record vendor bill", icon: Receipt, hidden: !(canBill && ["partial", "received"].includes(po.status)),
                        onSelect: () => recordBill(po), testid: `po-bill-${po.id}` },
                      { label: "Mark as sent to vendor", icon: PaperPlaneTilt, hidden: !(canUpdate && po.status === "draft"),
                        onSelect: () => quick(po, "send") },
                      { label: "Cancel PO", icon: XCircle, danger: true, divider: true,
                        hidden: !(canUpdate && ["draft", "sent"].includes(po.status)), onSelect: () => quick(po, "cancel") },
                    ]} />
                  </td>
                </tr>
              ))}
              {filteredPos.length === 0 && <tr><td colSpan={8} className="p-12 text-center text-[var(--ink-2)]">{pos.length ? "No purchase orders match this view." : "No purchase orders yet."}</td></tr>}
            </tbody>
          </table>
        </div>
        {poPager}
      </div>
      </>)}

      {showCreate && <CreatePO vendors={vendors} onClose={() => setShowCreate(false)} onCreated={() => { setShowCreate(false); load(); }} />}
      {detail && <PODetail poId={detail} canUpdate={hasPerm("purchase_orders.update")}
        canReceive={hasPerm("purchase_orders.create")}
        canReverseGrn={hasPerm("purchase_orders.update") && hasPerm("finance.update")}
        canBill={canBill}
        onClose={() => setDetail(null)} onChange={load} />}
      {preview && <PdfPreviewModal path={`/purchase-orders/${preview.id}/pdf`}
        title={`Purchase order ${preview.po_number}`} filename={`${preview.po_number}.pdf`}
        onClose={() => setPreview(null)} />}
    </div>
  );
}

function CreatePO({ vendors, onClose, onCreated }) {
  const { hasPerm } = useAuth();
  const [f, setF] = useState({
    vendor_id: vendors[0]?.id || "", project_id: "", expected_delivery: "", payment_terms: "Net 30",
    delivery_address: "", notes: "", lines: [{ item_name: "", description: "", quantity: 1, unit: "nos", unit_price: "", tax_rate: 18 }],
  });
  const [busy, setBusy] = useState(false); const [formErrors, setFormErrors] = useState([]);
  const formRef = useRef(null);
  // The order can belong to a project (the API always allowed it; the form had
  // no field), and the project's client-approved selections can become lines.
  const [projects, setProjects] = useState([]);
  const [selections, setSelections] = useState(null);
  useEffect(() => {
    optionalList(hasPerm("projects.read"), "/projects").then(({ data }) =>
      setProjects((Array.isArray(data) ? data : data?.items || []).filter((p) => !p.archived)));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setSelections(null);
    if (!f.project_id) return;
    api.get(`/projects/${f.project_id}/selections`).then(({ data }) => setSelections(data.selections || []))
      .catch(() => setSelections([]));
  }, [f.project_id]);
  const approved = (selections || []).filter((x) => x.status === "approved");
  const notApproved = (selections || []).filter((x) => x.status !== "approved");
  const addApproved = () => setF((s) => ({
    ...s,
    lines: [...s.lines.filter((l) => l.item_name || l.unit_price !== ""), ...approved.map((x) => ({
      item_name: `${x.room}: ${x.item}`.slice(0, 160), description: x.specification || "",
      quantity: x.quantity || 1, unit: x.unit || "nos", unit_price: "", tax_rate: 18,
      selection_id: x.id,
    }))],
  }));

  const addLine = () => setF((s) => ({ ...s, lines: [...s.lines, { item_name: "", description: "", quantity: 1, unit: "nos", unit_price: "", tax_rate: 18 }] }));
  const upLine = (i, patch) => setF((s) => ({ ...s, lines: s.lines.map((l, j) => j === i ? { ...l, ...patch } : l) }));
  const delLine = (i) => setF((s) => ({ ...s, lines: s.lines.filter((_, j) => j !== i) }));
  // Mirrors backend _po_totals: round each line and its tax to the paisa.
  const lineAmount = (l) => roundPaise(Number(l.quantity || 0) * Number(l.unit_price || 0));
  const subtotal = roundPaise(f.lines.reduce((s, l) => s + lineAmount(l), 0));
  const tax = roundPaise(f.lines.reduce((s, l) => s + roundPaise(lineAmount(l) * Number(l.tax_rate || 0) / 100), 0));

  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setFormErrors([]);
    try {
      await api.post("/purchase-orders", {
        ...f, project_id: f.project_id || undefined,
        lines: f.lines.map((l) => ({ ...l, description: l.description || undefined })),
      });
      onCreated();
    } catch (ex) {
      setFormErrors(errorItems(ex, "Create failed"));
    } finally { setBusy(false); }
  };

  return (
    <Modal onClose={onClose} title="New Purchase Order" eyebrow="PROCUREMENT" wide>
      <form ref={formRef} onSubmit={submit} className="space-y-4" data-testid="po-create-form">
        <ErrorSummary items={formErrors} formRef={formRef} labels={{
          vendor_id: "Vendor", project_id: "Project", expected_delivery: "Expected delivery",
          payment_terms: "Payment terms", delivery_address: "Delivery address", notes: "Notes",
        }} />
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <F label="Vendor *">
            <SearchSelect required data-testid="po-vendor" className="input-flat w-full" value={f.vendor_id} onChange={(e) => setF({...f, vendor_id: e.target.value})}>
              <option value="">— Select —</option>
              {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </SearchSelect>
          </F>
          <F label="Expected delivery"><input name="expected_delivery" type="date" aria-label="Expected delivery" className="input-flat w-full" value={f.expected_delivery} onChange={(e) => setF({...f, expected_delivery: e.target.value})} /></F>
          <F label="Payment terms"><input name="payment_terms" placeholder="Payment terms" className="input-flat w-full" value={f.payment_terms} onChange={(e) => setF({...f, payment_terms: e.target.value})} /></F>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <F label="Project">
            <SearchSelect data-testid="po-project" className="input-flat w-full" value={f.project_id}
                          onChange={(e) => setF({ ...f, project_id: e?.target ? e.target.value : e })}>
              <option value="">Not for a project</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </SearchSelect>
          </F>
          <F label="Delivery address"><input name="delivery_address" placeholder="Delivery address" className="input-flat w-full" value={f.delivery_address} onChange={(e) => setF({...f, delivery_address: e.target.value})} /></F>
        </div>
        {f.project_id && selections && (notApproved.length > 0 || approved.length > 0) && (
          <div className={`border-l-4 pl-3 py-1 text-sm ${notApproved.length ? "border-[var(--warning)]" : "border-[var(--success)]"}`} role="status" data-testid="po-selection-check">
            {notApproved.length > 0 && (
              <p className="text-[var(--warning)]">
                {notApproved.length} selection{notApproved.length === 1 ? " is" : "s are"} not approved by the client yet:{" "}
                {notApproved.slice(0, 4).map((x) => `${x.room}: ${x.item}`).join("; ")}{notApproved.length > 4 ? "; …" : ""}. Check before ordering these.
              </p>
            )}
            {approved.length > 0 && (
              <button type="button" className="btn-ghost text-xs mt-1" onClick={addApproved} data-testid="po-add-approved">
                <Plus size={11} /> Add the {approved.length} approved selection{approved.length === 1 ? "" : "s"} as lines
              </button>
            )}
          </div>
        )}

        <div className="overline">LINE ITEMS</div>
        <div className="space-y-2">
          {f.lines.map((l, i) => (
            <div key={i} className="grid grid-cols-12 gap-2 items-center" data-testid={`po-line-${i}`}>
              <input required placeholder="Item" className="input-flat col-span-4" value={l.item_name} onChange={(e) => upLine(i, {item_name: e.target.value})} />
              <input type="number" min="0" placeholder="Qty" step="0.01" className="input-flat col-span-2 font-mono" value={l.quantity} onChange={(e) => upLine(i, {quantity: e.target.value === "" ? "" : Number(e.target.value)})} />
              <input placeholder="Unit" className="input-flat col-span-1" value={l.unit} onChange={(e) => upLine(i, {unit: e.target.value})} />
              <input type="number" min="0" placeholder="Price" step="0.01" className="input-flat col-span-2 font-mono" value={l.unit_price} onChange={(e) => upLine(i, {unit_price: e.target.value === "" ? "" : Number(e.target.value)})} />
              <input type="number" min="0" placeholder="Tax %" className="input-flat col-span-1 font-mono" value={l.tax_rate} onChange={(e) => upLine(i, {tax_rate: e.target.value === "" ? "" : Number(e.target.value)})} />
              <div className="col-span-1 font-mono text-xs text-right">{fmtMoney((Number(l.quantity) || 0) * (Number(l.unit_price) || 0))}</div>
              <button type="button" onClick={() => delLine(i)} className="btn-ghost col-span-1 text-[var(--danger)]" aria-label={`Remove line ${i + 1}`}><X size={12}/></button>
              <input placeholder="Specification for the supplier (optional)" aria-label={`Line ${i + 1} specification`}
                     className="input-flat col-span-12 text-sm" value={l.description || ""} onChange={(e) => upLine(i, { description: e.target.value })} />
            </div>
          ))}
          <button type="button" onClick={addLine} className="btn-ghost text-xs" data-testid="po-add-line"><Plus size={11}/> Add line</button>
        </div>

        <div className="grid grid-cols-3 gap-3 pt-2 border-t border-[var(--line)]">
          <div className="p-3 bg-[var(--hover)]"><div className="overline text-[10px]">SUBTOTAL</div><div className="font-mono font-bold">{fmtMoney(subtotal)}</div></div>
          <div className="p-3 bg-[var(--hover)]"><div className="overline text-[10px]">TAX</div><div className="font-mono font-bold">{fmtMoney(tax)}</div></div>
          <div className="p-3 bg-[#8B7F6A]/10"><div className="overline text-[10px]">GRAND TOTAL</div><div className="font-mono font-bold text-lg accent-blue">{fmtMoney(subtotal + tax)}</div></div>
        </div>

        <div className="flex gap-2 justify-end">
          <button type="button" onClick={onClose} className="btn-ghost">Cancel</button>
          <button disabled={busy || !f.vendor_id} className="btn-primary" data-testid="po-submit">{busy ? "Creating…" : "Create PO"}</button>
        </div>
      </form>
    </Modal>
  );
}

function PODetail({ poId, canUpdate, canReceive, canReverseGrn, canBill, onClose, onChange }) {
  const navigate = useNavigate();
  const [po, setPo] = useState(null);
  const [grns, setGrns] = useState([]);
  const [match, setMatch] = useState(null);
  const [showGRN, setShowGRN] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState(null);
  const [err, setErr] = useState("");
  const [preview, setPreview] = useState(false);

  const load = async () => {
    try {
      const [p, g, m] = await Promise.all([
        api.get(`/purchase-orders/${poId}`),
        api.get(`/grns?po_id=${poId}`),
        api.get(`/purchase-orders/${poId}/match`),
      ]);
      setPo(p.data); setGrns(g.data); setMatch(m.data);
    } catch (e) { setErr(fmtErr(e?.response?.data?.detail)); }
  };
  useEffect(() => { load(); }, [poId]);

  const sendPO = async () => {
    try { await api.post(`/purchase-orders/${poId}/send`); await load(); onChange && onChange(); }
    catch (e) { setErr(fmtErr(e?.response?.data?.detail)); }
  };
  const cancelPO = async () => {
    if (!await confirmAction("Cancel this PO?")) return;
    try { await api.post(`/purchase-orders/${poId}/cancel`); await load(); onChange && onChange(); }
    catch (e) { setErr(fmtErr(e?.response?.data?.detail)); }
  };
  const reverseGRN = async (grn) => {
    if (!await confirmAction(`Reverse ${grn.grn_number}?\n\nReceived quantities and the linked accounting journal will be corrected with a balanced reversal.`)) return;
    setErr("");
    try { await api.delete(`/grns/${grn.id}`); await load(); onChange && onChange(); }
    catch (e) { setErr(fmtErr(e?.response?.data?.detail, "Could not reverse GRN")); }
  };
  const startEdit = () => {
    setEditForm({ expected_delivery: po.expected_delivery || "", delivery_address: po.delivery_address || "",
      payment_terms: po.payment_terms || "", notes: po.notes || "",
      lines: (po.lines || []).map((line) => ({ item_name: line.item_name, description: line.description || "",
        quantity: Number(line.quantity), unit: line.unit || "nos", unit_price: Number(line.unit_price), tax_rate: Number(line.tax_rate || 0) })) });
    setEditing(true);
  };
  const saveEdit = async (event) => {
    event.preventDefault(); setErr("");
    try {
      const payload = { expected_delivery: editForm.expected_delivery || null,
        delivery_address: editForm.delivery_address, payment_terms: editForm.payment_terms,
        notes: editForm.notes };
      // Boxes may be left blank while typing; blank counts as 0 (the price box is required).
      if (po.status === "draft") payload.lines = editForm.lines.map((line) => ({ ...line,
        quantity: Number(line.quantity) || 0, unit_price: Number(line.unit_price) || 0, tax_rate: Number(line.tax_rate) || 0 }));
      await api.patch(`/purchase-orders/${poId}`, payload);
      setEditing(false); await load(); onChange && onChange();
    } catch (e) { setErr(fmtErr(e?.response?.data?.detail, "Update failed")); }
  };
  const setEditLine = (index, field, value) => setEditForm((current) => ({ ...current,
    lines: current.lines.map((line, i) => i === index ? { ...line, [field]: value } : line) }));

  if (!po) return <Modal onClose={onClose} title="Loading…" wide><div className="skeleton h-64"></div></Modal>;
  return (
    <Modal onClose={onClose} title={po.po_number} eyebrow={`PO · ${po.vendor_name}`} wide>
      {err && <div className="border border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)] text-xs px-3 py-2 mb-3">{err}</div>}

      <div className="flex flex-wrap items-center gap-3 mb-4">
        <span className={`text-[10px] font-mono uppercase px-3 py-1 ${STATUS_TONE[po.status]}`}>{statusLabel(po.status)}</span>
        <span className="text-sm text-[var(--ink-2)]">Order: {formatDate(po.order_date)}</span>
        <span className="text-sm text-[var(--ink-2)]">Expected: {po.expected_delivery || "—"}</span>
        <span className="font-mono font-bold text-lg ml-auto accent-blue">{fmtMoney(po.grand_total)}</span>
      </div>

      <div className="flex flex-wrap gap-2 mb-6">
        <button type="button" onClick={() => setPreview(true)} className="btn-ghost text-xs"><FilePdf size={12}/> PDF</button>
        {canUpdate && !["closed", "cancelled"].includes(po.status) && <button type="button" onClick={startEdit} className="btn-ghost text-xs"><PencilSimple size={12}/> Edit PO</button>}
        {canBill && ["partial", "received"].includes(po.status) && (
          <button type="button" className="btn-ghost text-xs" data-testid="po-detail-bill"
            onClick={() => navigate(`/vendors/${po.vendor_id}?tab=bills&po=${po.id}`)}><Receipt size={12}/> Record vendor bill</button>
        )}
        {canUpdate && po.status === "draft" && (
          <button onClick={sendPO} className="btn-primary text-xs" data-testid="po-send"><PaperPlaneTilt size={12}/> Send to vendor</button>
        )}
        {canReceive && ["sent","partial"].includes(po.status) && (
          <button onClick={() => setShowGRN(true)} className="btn-primary text-xs" data-testid="grn-btn"><Truck size={12}/> Record GRN</button>
        )}
        {canUpdate && ["draft","sent"].includes(po.status) && grns.filter((g) => g.status !== "reversed").length === 0 && (
          <button onClick={cancelPO} className="btn-ghost text-xs text-[var(--danger)]"><X size={12}/> Cancel PO</button>
        )}
      </div>

      {editing && editForm && (
        <form onSubmit={saveEdit} className="border border-[var(--line)] rounded-xl bg-[var(--surface-2)] p-3 mb-6 space-y-3">
          <div className="overline">EDIT PURCHASE ORDER</div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            <input type="date" aria-label="Expected delivery" className="input-flat" value={editForm.expected_delivery} onChange={(e) => setEditForm({...editForm, expected_delivery: e.target.value})}/>
            <input className="input-flat" placeholder="Delivery address" value={editForm.delivery_address} onChange={(e) => setEditForm({...editForm, delivery_address: e.target.value})}/>
            <input className="input-flat" placeholder="Payment terms" value={editForm.payment_terms} onChange={(e) => setEditForm({...editForm, payment_terms: e.target.value})}/>
            <input className="input-flat md:col-span-3" placeholder="Notes" value={editForm.notes} onChange={(e) => setEditForm({...editForm, notes: e.target.value})}/>
          </div>
          {po.status === "draft" && <div className="space-y-2">
            {/* Column names: once the boxes hold numbers, their hints are gone, so say what each box is. */}
            <div className="grid grid-cols-12 gap-2 text-[11px] text-[var(--ink-3)]" aria-hidden="true">
              <span className="col-span-3">Item</span><span className="col-span-2">Unit</span>
              <span className="col-span-2">Quantity</span><span className="col-span-2">Unit price (₹)</span>
              <span className="col-span-2">GST %</span>
            </div>
            {editForm.lines.map((line, index) => <div key={index} className="grid grid-cols-12 gap-2">
              <input placeholder="Item name" aria-label={`Line ${index + 1} item`} required className="input-flat col-span-3" value={line.item_name} onChange={(e) => setEditLine(index, "item_name", e.target.value)}/>
              <input className="input-flat col-span-2" placeholder="nos" aria-label={`Line ${index + 1} unit`} value={line.unit} onChange={(e) => setEditLine(index, "unit", e.target.value)}/>
              <input placeholder="Qty" aria-label={`Line ${index + 1} quantity`} required type="number" min="0.001" step="0.001" className="input-flat col-span-2" value={line.quantity} onChange={(e) => setEditLine(index, "quantity", e.target.value === "" ? "" : Number(e.target.value))}/>
              <input placeholder="Price" aria-label={`Line ${index + 1} unit price`} required type="number" min="0" step="0.01" className="input-flat col-span-2" value={line.unit_price} onChange={(e) => setEditLine(index, "unit_price", e.target.value === "" ? "" : Number(e.target.value))}/>
              <input placeholder="GST %" aria-label={`Line ${index + 1} GST percent`} type="number" min="0" max="100" step="0.01" className="input-flat col-span-2" value={line.tax_rate} onChange={(e) => setEditLine(index, "tax_rate", e.target.value === "" ? "" : Number(e.target.value))}/>
              <button type="button" aria-label={`Remove line ${index + 1}`} className="btn-ghost col-span-1 text-[var(--danger)]" disabled={editForm.lines.length === 1} onClick={() => setEditForm({...editForm, lines: editForm.lines.filter((_, i) => i !== index)})}><Trash size={12}/></button>
            </div>)}
            {/* Same defaults as a new PO: price blank (hint shows), GST 18%. */}
            <button type="button" className="btn-ghost text-xs" onClick={() => setEditForm({...editForm, lines: [...editForm.lines, {item_name:"", description:"", quantity:1, unit:"nos", unit_price:"", tax_rate:18}]})}><Plus size={11}/> Add line</button>
          </div>}
          <div className="text-xs text-[var(--ink-2)]">Line items can only be changed while the PO is a draft. Received quantities and matched bills remain protected.</div>
          <div className="flex gap-2"><button className="btn-primary text-xs">Save changes</button><button type="button" className="btn-ghost text-xs" onClick={() => setEditing(false)}>Cancel</button></div>
        </form>
      )}

      <div className="overline mb-2">LINE ITEMS</div>
      <div className="border border-[var(--line)] mb-6 overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="bg-[var(--surface-2)] border-b border-[var(--line)]"><tr className="text-left">
            <Th>Item</Th><Th>Ordered</Th><Th>Received</Th><Th>Unit Price</Th><Th>Line Total</Th>
          </tr></thead>
          <tbody>
            {po.lines.map((l) => (
              <tr key={l.id} className="border-b border-[var(--line-soft)]">
                <Td>{l.item_name}</Td>
                <Td className="font-mono">{l.quantity} {l.unit}</Td>
                <Td className="font-mono">{l.received_qty_total || 0} / {l.quantity}</Td>
                <Td className="font-mono">{fmtMoney(l.unit_price)}</Td>
                <Td className="font-mono">{fmtMoney(l.quantity * l.unit_price)}</Td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="overline mb-2"><Truck size={11} className="inline mr-1"/> GOODS RECEIPTS · {grns.length}</div>
      {grns.length > 0 ? (
        <div className="space-y-2 mb-6">
          {grns.map((g) => (
            <div key={g.id} className="border border-[var(--line)] p-3 flex items-center gap-3 text-sm">
              <div className="font-mono accent-blue font-semibold">{g.grn_number}</div>
              <div className="text-[var(--ink-2)]">{formatDate(g.received_date)}</div>
              {g.status === "reversed" && <span className="text-[10px] font-mono uppercase text-[var(--ink-3)]">Reversed</span>}
              <div className="font-mono ml-auto">{fmtMoney(g.total_value)}</div>
              {canReverseGrn && g.status !== "reversed" && <button type="button" className="btn-ghost text-xs text-[var(--danger)]" onClick={() => reverseGRN(g)}><ArrowsClockwise size={12}/> Reverse</button>}
            </div>
          ))}
        </div>
      ) : <div className="text-xs text-[var(--ink-2)] mb-6">No goods receipts yet.</div>}

      {match && (
        <div>
          <div className="overline mb-2"><ArrowsClockwise size={11} className="inline mr-1"/> 3-WAY MATCH REPORT</div>
          <div className="border border-[var(--line)] overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-[var(--surface-2)] border-b border-[var(--line)]"><tr className="text-left">
                <Th>Item</Th><Th>PO</Th><Th>GRN</Th><Th>Billed</Th><Th>Variance</Th><Th>Match</Th>
              </tr></thead>
              <tbody>
                {match.lines.map((l) => (
                  <tr key={l.po_line_id} className="border-b border-[var(--line-soft)]">
                    <Td>{l.item}</Td>
                    <Td className="font-mono">{l.ordered_qty}</Td>
                    <Td className="font-mono">{l.received_qty}</Td>
                    <Td className="font-mono">{l.billed_qty}</Td>
                    <Td className={`font-mono ${l.qty_variance ? "text-[var(--danger)]" : "text-[var(--success)]"}`}>{l.qty_variance || "—"}</Td>
                    <Td>{l.matched ? <CheckSquare size={16} className="text-[var(--success)]"/> : <span className="text-[var(--ink-2)]">—</span>}</Td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-2 text-xs text-[var(--ink-2)]">
            PO total: <b>{fmtMoney(match.po_grand_total)}</b> · Billed: <b>{fmtMoney(match.bill_total)}</b>
            {match.all_matched && <span className="ml-2 accent-blue">✓ Fully matched</span>}
          </div>
        </div>
      )}

      {showGRN && <RecordGRN po={po} onClose={() => setShowGRN(false)} onSaved={() => { setShowGRN(false); load(); onChange && onChange(); }} />}
      {preview && <PdfPreviewModal path={`/purchase-orders/${po.id}/pdf`}
        title={`Purchase order ${po.po_number}`} filename={`${po.po_number}.pdf`}
        onClose={() => setPreview(false)} />}
    </Modal>
  );
}

function RecordGRN({ po, onClose, onSaved }) {
  const [lines, setLines] = useState(po.lines.map((l) => ({
    po_line_id: l.id, item_name: l.item_name, ordered: l.quantity,
    already: l.received_qty_total || 0,
    received_qty: Math.max(0, l.quantity - (l.received_qty_total || 0)), rejected_qty: 0, remarks: "",
  })));
  const [challan, setChallan] = useState(""); const [err, setErr] = useState(""); const [busy, setBusy] = useState(false);
  const [requestKey] = useState(() => crypto.randomUUID());
  const submit = async (e) => {
    e.preventDefault(); setBusy(true); setErr("");
    try {
      await api.post("/grns", {
        po_id: po.id, delivery_challan_no: challan,
        lines: lines.filter((l) => l.received_qty > 0).map((l) => ({
          po_line_id: l.po_line_id, received_qty: Number(l.received_qty),
          rejected_qty: Number(l.rejected_qty || 0), remarks: l.remarks,
        })),
      }, { headers: { "Idempotency-Key": requestKey } });
      onSaved();
    } catch (ex) {
      setErr(fmtErr(ex?.response?.data?.detail, "GRN failed"));
    } finally { setBusy(false); }
  };
  return (
    <Modal onClose={onClose} title="Record Goods Receipt" eyebrow={`GRN · ${po.po_number}`} wide>
      <form onSubmit={submit} className="space-y-3" data-testid="grn-form">
        <F label="Delivery Challan No."><input placeholder="Challan" className="input-flat w-full font-mono" value={challan} onChange={(e) => setChallan(e.target.value)} /></F>
        <div className="border border-[var(--line)] overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-[var(--surface-2)] border-b border-[var(--line)]"><tr className="text-left">
              <Th>Item</Th><Th>Ordered</Th><Th>Already</Th><Th>Receive Now</Th><Th>Rejected</Th><Th>Remarks</Th>
            </tr></thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={l.po_line_id} className="border-b border-[var(--line-soft)]">
                  <Td>{l.item_name}</Td>
                  <Td className="font-mono text-xs">{l.ordered}</Td>
                  <Td className="font-mono text-xs">{l.already}</Td>
                  <Td><input placeholder="0" type="number" min="0" step="0.01" className="input-flat w-24 font-mono" value={l.received_qty} onChange={(e) => setLines((s) => s.map((x, j) => j === i ? {...x, received_qty: Number(e.target.value)} : x))} data-testid={`grn-recv-${i}`} /></Td>
                  <Td><input placeholder="0" type="number" min="0" step="0.01" className="input-flat w-20 font-mono" value={l.rejected_qty} onChange={(e) => setLines((s) => s.map((x, j) => j === i ? {...x, rejected_qty: Number(e.target.value)} : x))} /></Td>
                  <Td><input placeholder="Remarks" className="input-flat w-full" value={l.remarks} onChange={(e) => setLines((s) => s.map((x, j) => j === i ? {...x, remarks: e.target.value} : x))} /></Td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {err && <div className="border border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)] text-xs px-3 py-2">{err}</div>}
        <div className="flex gap-2 justify-end">
          <button type="button" onClick={onClose} className="btn-ghost">Cancel</button>
          <button disabled={busy} className="btn-primary" data-testid="grn-submit">{busy ? "Recording…" : "Record GRN"}</button>
        </div>
      </form>
    </Modal>
  );
}

function F({ label, children }) {
  return <label className="block"><div className="text-xs text-[var(--ink-2)] mb-1">{label}</div>{children}</label>;
}
function Modal({ children, onClose, title, eyebrow, wide }) {
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} className={`bg-white p-6 w-full border border-[var(--line)] rounded-xl max-h-[92vh] overflow-y-auto ${wide ? "max-w-6xl" : "max-w-2xl"}`}>
        <div className="flex items-start justify-between mb-4">
          <div>{eyebrow && <div className="overline mb-1">{eyebrow}</div>}<div className="font-display font-bold tracking-tighter text-3xl">{title}</div></div>
          <button onClick={onClose} aria-label="Close" className="btn-ghost"><X size={13}/></button>
        </div>
        {children}
      </div>
    </div>
  );
}
const Th = ({ children, className = "" }) => <th className={`px-4 py-3 overline ${className}`}>{children}</th>;
const Td = ({ children, className = "" }) => <td className={`px-4 py-3 text-sm align-middle ${className}`}>{children}</td>;
