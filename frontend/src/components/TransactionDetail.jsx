import { useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import api from "../lib/api";
import { formatDate, formatINR, plainEntryText } from "../lib/format";
import { useAuth } from "../context/AuthContext";
import {
  X, ArrowSquareOut, PencilSimple, ArrowUUpLeft, FloppyDisk, Warning, Trash,
} from "@phosphor-icons/react";

const CURRENCY = (n) =>
  formatINR(n);

// Shared transaction detail — used by the Daybook and every Account Ledger.
// "Simple outside, professional underneath": shows the full double-entry, and
// (for permitted entries) lets the user edit metadata or post a reversal.
export const TransactionDetail = ({ entry, onClose, onChanged }) => {
  const navigate = useNavigate();
  const { hasPerm } = useAuth();
  const [mode, setMode] = useState("view");
  const [busy, setBusy] = useState(false);
  const [confirmReverse, setConfirmReverse] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState(false);
  const [form, setForm] = useState({
    date: entry.date || "",
    narration: entry.narration || "",
    reference: entry.reference || "",
    amount: entry.total ?? "",
  });

  const lines = entry.lines || [];
  const totalDr = lines.reduce((s, l) => s + (Number(l.debit) || 0), 0);
  const totalCr = lines.reduce((s, l) => s + (Number(l.credit) || 0), 0);

  const source = entry.source || "";
  const isReversal = source.endsWith("_reversal");
  const isReinstatement = source.endsWith("_reinstatement");
  const isReversed = !!entry.reversed;
  const canUpdate = hasPerm("finance.update");
  const canDeletePermission = hasPerm("finance.delete");
  const canReversePayroll = hasPerm("payroll.create") && canUpdate;
  const canUndoReversal = canUpdate && isReversal && !entry.undone &&
    ["manual_reversal", "income_reversal", "expense_reversal", "non_operating_reversal"].includes(source);
  const isActive = !isReversal && !isReinstatement && !isReversed;
  const sourceMetadataEdit = !!entry.source_id && ["commission_income", "vendor_payment"].includes(source);
  const canModify = canUpdate && isActive && (!entry.source_id || sourceMetadataEdit);
  const canReverse = canUpdate && isActive && !entry.source_id &&
    ["", "manual", "income", "expense", "non_operating"].includes(source);
  const canCorrect = canModify && !entry.source_id && lines.length === 2 &&
    ["", "manual", "income", "expense", "non_operating"].includes(source);
  const canEditAmount = canCorrect;
  const sourceDeleteSupported = !!entry.source_id && [
    "commission_income", "vendor_bill", "vendor_payment",
  ].includes(source);
  const canDelete = !isReversal && !isReinstatement && !isReversed && (
    (canDeletePermission && (
      (!entry.source_id && ["", "manual", "income", "expense", "non_operating", "transfer"].includes(source)) ||
      ["invoice_payment", "milestone_payment", "other_receivable_income"].includes(source) || sourceDeleteSupported
    )) || (source === "payroll" && !!entry.source_id && canReversePayroll)
  );
  // Drill-through: open the most relevant source record.
  const drillTarget = (() => {
    if (source.startsWith("loan_")) return { label: "Open loan", path: `/loans/${entry.source_id || ""}` };
    if (["invoice_payment", "invoice"].includes(source)) return { label: "Open invoice", path: `/invoices` };
    if (["milestone_payment"].includes(source) && entry.project_id) return { label: "Open project", path: `/projects/${entry.project_id}` };
    if (source === "other_receivable_income") return { label: "Open Collections Due", path: "/accounting?tab=receivables" };
    if (["commission_income", "commission_reversal"].includes(source) && entry.vendor_id) return { label: "Open vendor", path: `/vendors/${entry.vendor_id}` };
    if (source === "vendor_bill" || source === "vendor_payment") {
      if (entry.vendor_id) return { label: "Open vendor", path: `/vendors/${entry.vendor_id}` };
    }
    if (source === "expense" && entry.employee_id) return { label: "Open employee", path: `/employees/${entry.employee_id}` };
    if (source === "payroll" && entry.employee_id) return { label: "Open employee", path: `/employees/${entry.employee_id}` };
    if (entry.project_id) return { label: "Open project", path: `/projects/${entry.project_id}` };
    if (entry.vendor_id) return { label: "Open vendor", path: `/vendors/${entry.vendor_id}` };
    if (entry.employee_id) return { label: "Open employee", path: `/employees/${entry.employee_id}` };
    if (entry.client_id) return { label: "Open client", path: `/clients/${entry.client_id}` };
    return null;
  })();
  const canOpen = !!drillTarget;

  const openSource = () => {
    onClose();
    if (drillTarget) navigate(drillTarget.path);
  };

  const saveEdit = async () => {
    setBusy(true);
    try {
      if (sourceMetadataEdit) {
        const route = source === "commission_income"
          ? `/commission-settlements/${entry.source_id}`
          : `/vendor-payments/${entry.source_id}`;
        await api.patch(route, { reference: form.reference || null });
        toast.success("Reference updated in the source record and journal");
        onChanged && onChanged();
        onClose();
        return;
      }
      const payload = { date: form.date, narration: form.narration, reference: form.reference };
      const protectedFieldsChanged = canCorrect && (
        form.date !== entry.date || Number(form.amount) !== Number(entry.total)
      );
      if (protectedFieldsChanged) {
        payload.amount = Number(form.amount);
        await api.post(`/journal-entries/${entry.id}/correct`, payload);
        toast.success("Transaction corrected with a complete audit trail");
      } else {
        await api.patch(`/journal-entries/${entry.id}`, payload);
        toast.success("Transaction updated");
      }
      onChanged && onChanged();
      onClose();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not update transaction");
    } finally {
      setBusy(false);
    }
  };

  const doDelete = async () => {
    setBusy(true);
    try {
      if (source === "commission_income" && entry.source_id) {
        await api.delete(`/commission-settlements/${entry.source_id}`);
      } else if (source === "vendor_bill" && entry.source_id) {
        await api.delete(`/vendor-bills/${entry.source_id}`);
      } else if (source === "vendor_payment" && entry.source_id) {
        await api.delete(`/vendor-payments/${entry.source_id}`);
      } else if (source === "payroll" && entry.source_id) {
        await api.post(`/payroll/runs/${entry.source_id}/reverse`);
      } else {
        await api.delete(`/journal-entries/${entry.id}`);
      }
      toast.success("Transaction deleted from the books; audit history retained");
      onChanged && onChanged();
      onClose();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not delete transaction");
    } finally {
      setBusy(false);
    }
  };

  const doReverse = async () => {
    setBusy(true);
    try {
      await api.post(`/journal-entries/${entry.id}/reverse`);
      toast.success("Transaction reversed — a balancing entry was posted");
      onChanged && onChanged();
      onClose();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not reverse transaction");
    } finally {
      setBusy(false);
    }
  };

  const doUndoReversal = async () => {
    setBusy(true);
    try {
      await api.post(`/journal-entries/${entry.id}/undo-reversal`);
      toast.success("Reversal undone — the original balance was reinstated");
      onChanged && onChanged();
      onClose();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not undo reversal");
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div className="fixed inset-0 z-[300] flex items-center justify-center p-4" data-testid="txn-detail-modal" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[2px]" />
      <div onClick={(e) => e.stopPropagation()} className="relative z-[301] w-full max-w-xl bg-white shadow-2xl max-h-[90vh] overflow-auto">
        {/* Header */}
        <div className="flex items-start justify-between p-5 border-b border-[var(--line)]">
          <div className="min-w-0">
            <div className="overline text-[var(--accent-strong)]">TRANSACTION DETAIL</div>
            <div className="font-display font-bold text-xl truncate" data-testid="txn-detail-narration">
              {plainEntryText(entry.narration) || "Journal entry"}
            </div>
            <div className="text-xs text-[var(--ink-2)] mt-0.5 font-mono">
              {formatDate(entry.date)}{entry.reference ? ` · Ref ${entry.reference}` : ""}{entry.created_by_name ? ` · by ${entry.created_by_name}` : ""}
            </div>
            {isReversed && (
              <span className="inline-block mt-2 text-[10px] font-semibold text-[var(--danger)] border border-[var(--danger)] px-2 py-0.5" data-testid="txn-reversed-badge">
                REVERSED
              </span>
            )}
            {isReversal && (
              <span className="inline-block mt-2 text-[10px] font-semibold text-[var(--accent-strong)] border border-[var(--accent)] px-2 py-0.5">
                {entry.undone ? "REVERSAL UNDONE" : "REVERSAL ENTRY"}
              </span>
            )}
            {isReinstatement && (
              <span className="inline-block mt-2 text-[10px] font-semibold text-[var(--success)] border border-[var(--success)] px-2 py-0.5">
                REINSTATED
              </span>
            )}
          </div>
          <button onClick={onClose} aria-label="Close" className="btn-ghost" data-testid="txn-detail-close"><X size={16} /></button>
        </div>

        {/* EDIT MODE */}
        {mode === "edit" ? (
          <div className="p-5 space-y-3" data-testid="txn-edit-form">
            <div>
              <label className="text-[10px] uppercase tracking-wider text-[var(--ink-3)]">Date</label>
              <input type="date" aria-label="Date" className="input-flat w-full" value={form.date}
                disabled={!canCorrect}
                onChange={(e) => setForm({ ...form, date: e.target.value })} data-testid="txn-edit-date" />
            </div>
            <div>
              <label className="text-[10px] uppercase tracking-wider text-[var(--ink-3)]">Description</label>
              <input placeholder="Narration" className="input-flat w-full" value={form.narration}
                disabled={sourceMetadataEdit}
                onChange={(e) => setForm({ ...form, narration: e.target.value })} data-testid="txn-edit-narration" />
            </div>
            <div>
              <label className="text-[10px] uppercase tracking-wider text-[var(--ink-3)]">Reference</label>
              <input placeholder="Reference" className="input-flat w-full" value={form.reference}
                onChange={(e) => setForm({ ...form, reference: e.target.value })} data-testid="txn-edit-reference" />
            </div>
            <div>
              <label className="text-[10px] uppercase tracking-wider text-[var(--ink-3)]">Amount</label>
              <input placeholder="0.00" type="number" min="0" step="0.01" className="input-flat w-full" value={form.amount}
                disabled={!canEditAmount}
                onChange={(e) => setForm({ ...form, amount: e.target.value })} data-testid="txn-edit-amount" />
              {!canCorrect && (
                <div className="text-[11px] text-[var(--ink-3)] mt-1 flex items-start gap-1">
                  <Warning size={13} className="mt-0.5 shrink-0" />
                  Linked dates and amounts must be corrected from their original invoice, expense, payroll, vendor, or loan record.
                </div>
              )}
              {canCorrect && (
                <div className="text-[11px] text-[var(--ink-3)] mt-1 flex items-start gap-1">
                  <Warning size={13} className="mt-0.5 shrink-0" />
                  Changing the date or amount creates a balanced correction and keeps the audit history.
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2 pt-2">
              <button onClick={() => setMode("view")} className="btn-ghost text-sm" data-testid="txn-edit-cancel">Cancel</button>
              <button onClick={saveEdit} disabled={busy} className="btn-primary text-sm" data-testid="txn-edit-save">
                <FloppyDisk size={14} /> {busy ? "Saving…" : "Save changes"}
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* VIEW MODE — double entry */}
            <div className="p-5">
              <div className="overline mb-2 text-[var(--ink-3)]">ACCOUNTING ENTRY (DEBIT / CREDIT)</div>
              <table className="w-full text-sm">
                <thead className="text-[10px] font-mono uppercase text-[var(--ink-3)]">
                  <tr><th className="p-2 text-left">Account</th><th className="p-2 text-right">Debit</th><th className="p-2 text-right">Credit</th></tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => (
                    <tr key={i} className="border-t border-[var(--line-soft)]">
                      <td className="p-2">{l.account_name}<span className="text-[10px] text-[var(--ink-3)] uppercase ml-1">{l.account_type}</span></td>
                      <td className="p-2 text-right font-mono text-[var(--success)]">{l.debit ? CURRENCY(l.debit) : "—"}</td>
                      <td className="p-2 text-right font-mono text-[var(--danger)]">{l.credit ? CURRENCY(l.credit) : "—"}</td>
                    </tr>
                  ))}
                  <tr className="border-t-2 border-[var(--ink)] font-semibold">
                    <td className="p-2">Total</td>
                    <td className="p-2 text-right font-mono">{CURRENCY(totalDr)}</td>
                    <td className="p-2 text-right font-mono">{CURRENCY(totalCr)}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Actions */}
            <div className="p-4 border-t border-[var(--line)] flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2">
                {canModify && (
                  <button onClick={() => setMode("edit")} className="btn-ghost text-sm" data-testid="txn-edit-btn">
                    <PencilSimple size={14} /> Edit
                  </button>
                )}
                {canUndoReversal && (
                  confirmUndo ? (
                    <span className="flex items-center gap-1">
                      <button onClick={doUndoReversal} disabled={busy} className="btn-primary bg-[var(--success)] text-sm" data-testid="txn-undo-reversal-confirm">
                        {busy ? "Restoring…" : "Confirm undo"}
                      </button>
                      <button onClick={() => setConfirmUndo(false)} className="btn-ghost text-sm">No</button>
                    </span>
                  ) : (
                    <button onClick={() => setConfirmUndo(true)} className="btn-ghost text-sm" data-testid="txn-undo-reversal-btn">
                      <ArrowUUpLeft size={14} /> Undo reversal
                    </button>
                  )
                )}
                {canReverse && (
                  confirmReverse ? (
                    <span className="flex items-center gap-1">
                      <button onClick={doReverse} disabled={busy} className="btn-primary bg-[var(--accent)] text-sm" data-testid="txn-reverse-confirm">
                        {busy ? "Reversing…" : "Confirm reverse"}
                      </button>
                      <button onClick={() => setConfirmReverse(false)} className="btn-ghost text-sm">No</button>
                    </span>
                  ) : (
                    <button
                      onClick={() => setConfirmReverse(true)}
                      className="btn-ghost text-sm"
                      title="Post a visible balancing entry while keeping the original transaction in the books."
                      data-testid="txn-reverse-btn"
                    >
                      <ArrowUUpLeft size={14} /> Reverse
                    </button>
                  )
                )}
                {canDelete && (
                  confirmDelete ? (
                    <span className="flex items-center gap-1">
                      <button onClick={doDelete} disabled={busy} className="btn-primary bg-[var(--danger)] text-sm" data-testid="txn-delete-confirm">
                        {busy ? "Deleting…" : "Confirm delete"}
                      </button>
                      <button onClick={() => setConfirmDelete(false)} className="btn-ghost text-sm">No</button>
                    </span>
                  ) : (
                    <button
                      onClick={() => { setConfirmDelete(true); setConfirmReverse(false); }}
                      className="btn-ghost text-sm text-[var(--danger)]"
                      title="Remove a mistaken transaction from normal books using an audit-safe balancing entry."
                      data-testid="txn-delete-btn"
                    >
                      <Trash size={14} /> Delete
                    </button>
                  )
                )}
              </div>
              <div className="flex items-center gap-2">
                {canOpen && (
                  <button onClick={openSource} className="btn-ghost text-sm" data-testid="txn-open-source">
                    <ArrowSquareOut size={14} /> {drillTarget?.label || "Open related record"}
                  </button>
                )}
              </div>
            </div>
            {!canModify && (isReversed || isReversal || isReinstatement) && (
              <div className="px-4 pb-4 text-[11px] text-[var(--ink-3)]">
                {canUndoReversal
                  ? "Undoing creates a documented reinstatement; the reversal remains in the audit trail."
                  : `This is a ${isReversed ? "reversed" : "reversal / system"} entry and is locked to protect your books.`}
              </div>
            )}
          </>
        )}
      </div>
    </div>,
    document.body
  );
};
