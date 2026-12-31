import { useEffect, useRef, useState } from "react";
import api from "../lib/api";
import PageHero from "../components/PageHero";
import { downloadCsv } from "../lib/csv";
import { dateForInput, formatDate, formatINR } from "../lib/format";
import { useAuth } from "../context/AuthContext";
import {
  Bank, Plus, Warning, Check, CurrencyInr, CalendarBlank, X,
  ChartLineUp, TrendUp, PencilSimple, Archive, DownloadSimple,
} from "@phosphor-icons/react";
import SearchSelect from "../components/SearchSelect";
import { confirmAction } from "../lib/confirm";
import { usePaged } from "../components/Pager";
import { isMoneyAccount } from "../lib/cashbank";
import ErrorSummary from "../components/ErrorSummary";
import { errorItems, formatDetail as fmtErr } from "../lib/errors";

const fmtMoney = (n) => formatINR(n);
const fmtDate = formatDate;

export default function Loans() {
  const { hasPerm } = useAuth();
  const [loans, setLoans] = useState([]);
  const [summary, setSummary] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [showCreate, setShowCreate] = useState(false);
  const [detail, setDetail] = useState(null);
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(true);
  const canCreate = hasPerm("finance.create") || hasPerm("loans.create");

  const load = async () => {
    try {
      const [l, s, a] = await Promise.all([
        api.get("/loans"),
        api.get("/loans/summary/dashboard"),
        api.get("/accounts?type=asset"),
      ]);
      setLoans(l.data);
      setSummary(s.data);
      setAccounts(a.data.filter(isMoneyAccount));
    } catch (e) {
      setErr(fmtErr(e?.response?.data?.detail, "Failed to load"));
    } finally { setLoading(false); }
  };
  useEffect(() => { load(); }, []);

  const filteredLoans = loans.filter((l) => {
    if (statusFilter !== "all" && (l.status || "active") !== statusFilter) return false;
    const q = search.trim().toLowerCase();
    return !q || `${l.lender_name} ${l.loan_type} ${l.account_number || ""}`.toLowerCase().includes(q);
  });
  const { pageRows: pagedLoans, pager: loansPager } = usePaged(filteredLoans, { key: "loans" });

  const exportCsv = () => {
    downloadCsv(
      "loans.csv",
      ["Lender", "Account #", "Type", "Principal", "Rate %", "Tenure (mo)", "EMI", "Outstanding", "Next Due", "Status"],
      filteredLoans.map((l) => [
        l.lender_name, l.account_number || "", l.loan_type, l.principal ?? 0,
        l.interest_rate_pa ?? 0, l.tenure_months ?? 0, l.emi_amount ?? 0,
        l.outstanding ?? 0, fmtDate(l.next_due_date), l.status || "active",
      ]),
    );
  };

  if (loading) return <div className="skeleton h-96 w-full"></div>;

  return (
    <div className="space-y-8" data-testid="loans-page">
      <PageHero
        eyebrow="FINANCE / LOANS & EMI"
        title="Loans & EMI"
        kicker="Track every loan, auto-post EMIs, prepay smart — all reconciled with Accounting."
        count={loans.length}
      >
        <button type="button" onClick={exportCsv} disabled={!filteredLoans.length} className="btn-ghost text-xs">
          <DownloadSimple size={14} /> Export CSV
        </button>
        {canCreate && (
          <button onClick={() => setShowCreate(true)} className="btn-primary" data-testid="create-loan-btn">
            <Plus size={13}/> Add loan
          </button>
        )}
      </PageHero>

      {err && <div className="border border-[var(--danger)] bg-[var(--danger-soft)] p-3 text-sm text-[var(--danger)]"><Warning size={13} className="inline mr-1"/>{err}</div>}

      {/* Summary KPIs */}
      {summary && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <KPI icon={Bank} label="ACTIVE LOANS" value={summary.active_loans} tone="#8B7F6A" />
          <KPI icon={CurrencyInr} label="TOTAL OUTSTANDING" display={fmtMoney(summary.total_outstanding)} tone="#B22B22" />
          <KPI icon={CalendarBlank} label="NEXT EMI DUE" display={formatDate(summary.next_emi_due_date)} tone="#7A4E1A" />
          <KPI icon={ChartLineUp} label="NEXT EMI AMOUNT" display={fmtMoney(summary.next_emi_amount)} tone="#1D633E" />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {[["all", "All"], ["active", "Active"], ["closed", "Closed"]].map(([id, label]) => (
          <button key={id} type="button" onClick={() => setStatusFilter(id)}
            className={`px-3 py-1.5 text-xs rounded-full border transition ${statusFilter === id ? "bg-[var(--ink)] text-white border-[var(--ink)]" : "bg-white text-[var(--ink-2)] border-[var(--line)]"}`}>
            {label}
          </button>
        ))}
        <input className="input-flat ml-auto min-w-[220px]" placeholder="Search lender, type or account…"
          value={search} onChange={(e) => setSearch(e.target.value)} data-testid="loans-search" />
      </div>

      <div className="card-flat p-0 overflow-hidden">
        <div className="p-6 pb-4"><div className="overline">LOAN LEDGER · {loans.length}</div></div>
        <div className="overflow-x-auto"><table className="w-full min-w-[900px]" data-testid="loans-table">
          <thead className="bg-[var(--surface-2)] border-y border-[var(--line)]"><tr className="text-left">
            <Th>Lender</Th><Th>Type</Th><Th>Principal</Th><Th>Rate</Th>
            <Th>Tenure</Th><Th>EMI</Th><Th>Outstanding</Th><Th>Next Due</Th><Th>Status</Th>
          </tr></thead>
          <tbody>
            {pagedLoans.map((l) => (
              <tr key={l.id} className="row-hover border-b border-[var(--line-soft)] cursor-pointer"
                  onClick={() => setDetail(l.id)} data-testid={`loan-row-${l.id}`}>
                <Td>
                  <div className="font-semibold text-sm">{l.lender_name}</div>
                  <div className="text-xs text-[var(--ink-2)]">{l.account_number || "—"}</div>
                </Td>
                <Td><span className="text-[10px] font-mono uppercase px-2 py-0.5 bg-[var(--hover)] text-[#5F5A4B]">{l.loan_type}</span></Td>
                <Td className="font-mono text-sm">{fmtMoney(l.principal)}</Td>
                <Td className="font-mono text-sm">{l.interest_rate_pa}%</Td>
                <Td className="font-mono text-sm">{l.tenure_months}mo</Td>
                <Td className="font-mono text-sm accent-blue">{fmtMoney(l.emi_amount)}</Td>
                <Td className="font-mono text-sm text-[var(--danger)]">{fmtMoney(l.outstanding)}</Td>
                <Td className="font-mono text-xs">{fmtDate(l.next_due_date)}</Td>
                <Td>
                  {l.status === "closed" ? (
                    <span className="text-[10px] font-mono uppercase px-2 py-0.5 bg-[var(--success-soft)] text-[var(--success)]">closed</span>
                  ) : (
                    <span className="text-[10px] font-mono uppercase px-2 py-0.5 bg-[var(--warning-soft)] text-[var(--warning)]">active</span>
                  )}
                </Td>
              </tr>
            ))}
            {loans.length > 0 && filteredLoans.length === 0 && (
              <tr><td colSpan={9} className="p-10 text-center text-[var(--ink-2)]">No loans match your search or status filter.</td></tr>
            )}
            {loans.length === 0 && (
              <tr><td colSpan={9} className="p-12 text-center text-[var(--ink-2)]">
                {canCreate ? <>No loans yet. Click <em>Add loan</em> to record one.</> : "No loans available."}
              </td></tr>
            )}
          </tbody>
        </table></div>
        {loansPager}
      </div>

      <PersonLoans />

      {showCreate && <CreateLoanModal accounts={accounts}
                       onClose={() => setShowCreate(false)}
                       onCreated={() => { setShowCreate(false); load(); }} />}
      {detail && <LoanDetailModal loanId={detail} accounts={accounts}
                    canEdit={hasPerm("finance.update") || hasPerm("loans.update")}
                    canDelete={hasPerm("finance.delete") || hasPerm("loans.delete")}
                    canTransact={canCreate}
                    onClose={() => setDetail(null)} onArchived={() => { setDetail(null); load(); }} onChange={load} />}
    </div>
  );
}

// Money borrowed from or lent to people (KPR, family...) lives in Accounting
// as person ledgers; it is shown here too so every loan is in one place
// (owner, 2026-11-30). Entry stays in Accounting > More > Transfers.
function PersonLoans() {
  const [rows, setRows] = useState(null);
  useEffect(() => {
    Promise.all(["loan", "advance"].map((side) => api.get("/accounting/party-accounts", { params: { side } })
      .then(({ data }) => (data.accounts || []).map((a) => ({ ...a, side })))
      .catch(() => [])))
      .then((lists) => setRows(lists.flat()));
  }, []);
  if (!rows || !rows.length) return null;
  const owe = rows.filter((r) => r.side === "loan").reduce((s, r) => s + Number(r.outstanding || 0), 0);
  const owed = rows.filter((r) => r.side === "advance").reduce((s, r) => s + Number(r.outstanding || 0), 0);
  return (
    <div className="card-flat" data-testid="person-loans">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <div className="overline">LOANS WITH PEOPLE · {rows.length}</div>
        <div className="text-xs text-[var(--ink-2)]">You owe {formatINR(owe)} · Owed to you {formatINR(owed)}</div>
      </div>
      <div className="overflow-x-auto"><table className="w-full text-sm">
        <thead className="text-[10px] font-mono uppercase text-[var(--ink-3)] text-left">
          <tr><th className="p-2">Person</th><th className="p-2">Kind</th><th className="p-2 text-right">Outstanding</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-t border-[var(--line-soft)]">
              <td className="p-2 font-semibold">{r.party_name}</td>
              <td className="p-2 text-xs">{r.side === "loan" ? "Borrowed from them" : "Lent / given to them"}</td>
              <td className="p-2 text-right font-mono">{Number(r.outstanding) > 0.004 ? formatINR(r.outstanding) : "Settled"}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
      <p className="text-xs text-[var(--ink-2)] mt-3">
        Record borrowing, repayments and interest in Accounting → More → Cash deposit, transfers &amp; capital.
        Each person&apos;s full history is in Accounting → Books → Ledgers → Person.
      </p>
    </div>
  );
}

function KPI({ icon: Icon, label, value, display, tone }) {
  return (
    <div className="card-flat p-5 relative overflow-hidden">
      <div className="absolute top-0 left-0 right-0 h-[3px]" style={{ background: tone }} />
      <Icon size={20} style={{ color: tone }} weight="duotone" />
      <div className="overline text-[10px] text-[var(--ink-2)] mt-2">{label}</div>
      <div className="font-display font-bold tracking-tighter text-2xl tabular-nums">{display ?? value ?? "—"}</div>
    </div>
  );
}

function CreateLoanModal({ accounts, onClose, onCreated }) {
  const [requestKey] = useState(() => crypto.randomUUID());
  const [f, setF] = useState({
    lender_name: "", loan_type: "business", principal: 500000, interest_rate_pa: 9.5,
    tenure_months: 36, start_date: dateForInput(new Date()), emi_day: "",   // blank: the day you pay is entered
    disbursement_account_id: accounts[0]?.id || "", account_number: "", notes: "",
  });
  useEffect(() => {   // accounts loaded after the form opened
    if (!f.disbursement_account_id && accounts[0]?.id) setF((x) => ({ ...x, disbursement_account_id: accounts[0].id }));
  }, [accounts, f.disbursement_account_id]);
  const [formErrors, setFormErrors] = useState([]); const [busy, setBusy] = useState(false);
  const formRef = useRef(null);

  // Live EMI preview
  const emiPreview = (() => {
    const P = Number(f.principal), r = Number(f.interest_rate_pa)/12/100, n = Number(f.tenure_months);
    if (!P || !n) return 0;
    if (r <= 0) return P/n;
    return P * r * Math.pow(1+r, n) / (Math.pow(1+r, n) - 1);
  })();

  const submit = async (e) => {
    e.preventDefault(); setFormErrors([]); setBusy(true);
    try {
      await api.post("/loans", f, { headers: { "Idempotency-Key": requestKey } });
      onCreated();
    } catch (ex) {
      setFormErrors(errorItems(ex, "Create failed"));
    } finally { setBusy(false); }
  };
  return (
    <Modal onClose={onClose} title="Record New Loan" eyebrow="LOAN INTAKE">
      <form ref={formRef} onSubmit={submit} className="space-y-3" data-testid="loan-create-form">
        <ErrorSummary items={formErrors} formRef={formRef} labels={{
          lender_name: "Lender name", loan_type: "Loan type", principal: "Principal",
          interest_rate_pa: "Interest rate", tenure_months: "Tenure (months)",
          start_date: "Start date", emi_day: "EMI day", disbursement_account_id: "Bank account",
          account_number: "Loan account #",
        }} />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <F label="Lender name *"><input name="lender_name" placeholder="Lender name" required data-testid="l-lender" className="input-flat w-full" value={f.lender_name} onChange={(e) => setF({...f, lender_name: e.target.value})} /></F>
          <F label="Loan type">
            <select aria-label="Loan type" className="input-flat w-full" value={f.loan_type} onChange={(e) => setF({...f, loan_type: e.target.value})}>
              <option value="business">Business</option>
              <option value="term">Term</option>
              <option value="equipment">Equipment</option>
              <option value="personal">Personal</option>
              <option value="other">Other</option>
            </select>
          </F>
          <F label="Principal amount *"><input name="principal" placeholder="0" required type="number" min="1" data-testid="l-principal" className="input-flat w-full font-mono" value={f.principal} onChange={(e) => setF({...f, principal: Number(e.target.value)})} /></F>
          <F label="Interest rate (% p.a.) *"><input name="interest_rate_pa" placeholder="0.00" required type="number" min="0" step="0.01" data-testid="l-rate" className="input-flat w-full font-mono" value={f.interest_rate_pa} onChange={(e) => setF({...f, interest_rate_pa: Number(e.target.value)})} /></F>
          <F label="Tenure (months) *"><input name="tenure_months" placeholder="0" required type="number" min="1" data-testid="l-tenure" className="input-flat w-full font-mono" value={f.tenure_months} onChange={(e) => setF({...f, tenure_months: Number(e.target.value)})} /></F>
          <F label="Start date *"><input name="start_date" aria-label="Start date" required type="date" className="input-flat w-full" value={f.start_date} onChange={(e) => setF({...f, start_date: e.target.value})} /></F>
          <F label="EMI day of month"><input name="emi_day" type="number" min="1" max="31" required className="input-flat w-full" placeholder="e.g. 5" value={f.emi_day} onChange={(e) => setF({...f, emi_day: e.target.value === "" ? "" : Number(e.target.value)})} /></F>
          <F label="Disburse into (Bank) *">
            <SearchSelect required data-testid="l-bank" className="input-flat w-full" value={f.disbursement_account_id} onChange={(e) => setF({...f, disbursement_account_id: e.target.value})}>
              <option value="">— Select —</option>
              {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </SearchSelect>
          </F>
          <F label="Loan account #"><input name="account_number" placeholder="Account number" className="input-flat w-full font-mono" value={f.account_number} onChange={(e) => setF({...f, account_number: e.target.value})} /></F>
        </div>
        <div className="grid grid-cols-2 gap-3 pt-2 border-t border-[var(--line)]">
          <div className="p-3 bg-[var(--hover)]">
            <div className="overline text-[10px] mb-1">CALCULATED EMI</div>
            <div className="font-mono font-bold text-2xl accent-blue" data-testid="l-emi-preview">{fmtMoney(emiPreview.toFixed(2))}</div>
          </div>
          <div className="p-3 bg-[var(--hover)]">
            <div className="overline text-[10px] mb-1">TOTAL PAYABLE</div>
            <div className="font-mono font-bold text-2xl">{fmtMoney((emiPreview * f.tenure_months).toFixed(2))}</div>
          </div>
        </div>
        <div className="flex gap-2 justify-end pt-2">
          <button type="button" onClick={onClose} className="btn-ghost">Cancel</button>
          <button disabled={busy || !f.lender_name || !f.disbursement_account_id} className="btn-primary" data-testid="l-submit">
            {busy ? "Recording…" : "Record loan"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function LoanDetailModal({ loanId, accounts, canEdit, canDelete, canTransact, onClose, onArchived, onChange }) {
  const [loan, setLoan] = useState(null);
  const [payFrom, setPayFrom] = useState(accounts[0]?.id || "");
  useEffect(() => { if (!payFrom && accounts[0]?.id) setPayFrom(accounts[0].id); }, [accounts, payFrom]);   // accounts loaded late
  const [busyIdx, setBusyIdx] = useState(-1);
  const [err, setErr] = useState("");
  const [prepayAmt, setPrepayAmt] = useState("");
  const [editing, setEditing] = useState(false);
  const [editForm, setEditForm] = useState({});

  const load = async () => {
    try { const { data } = await api.get(`/loans/${loanId}`); setLoan(data); }
    catch (e) { setErr(fmtErr(e?.response?.data?.detail)); }
  };
  useEffect(() => { load(); }, [loanId]);

  const payEMI = async (idx, extra = 0) => {
    setBusyIdx(idx); setErr("");
    try {
      await api.post(`/loans/${loanId}/pay-emi`, {
        schedule_index: idx, paid_from_account_id: payFrom, extra_principal: extra,
      });
      await load();
      onChange && onChange();
    } catch (e) {
      setErr(fmtErr(e?.response?.data?.detail, "Pay failed"));
    } finally { setBusyIdx(-1); }
  };

  const prepay = async () => {
    if (!prepayAmt || Number(prepayAmt) <= 0) return;
    try {
      await api.post(`/loans/${loanId}/prepay`, {
        amount: Number(prepayAmt), paid_from_account_id: payFrom,
      });
      setPrepayAmt("");
      await load();
      onChange && onChange();
    } catch (e) {
      setErr(fmtErr(e?.response?.data?.detail, "Prepay failed"));
    }
  };
  const startEdit = () => {
    setEditForm({ lender_contact: loan.lender_contact || "", account_number: loan.account_number || "",
      reference: loan.reference || "", notes: loan.notes || "", emi_day: loan.emi_day || 1 });
    setEditing(true);
  };
  const saveEdit = async (event) => {
    event.preventDefault(); setErr("");
    try {
      await api.patch(`/loans/${loanId}`, editForm);
      setEditing(false); await load(); onChange && onChange();
    } catch (e) { setErr(fmtErr(e?.response?.data?.detail, "Update failed")); }
  };
  const archiveLoan = async () => {
    if (!await confirmAction("Archive this loan? The disbursement will be reversed safely. Loans with posted EMI or prepayment entries must be corrected from Accounting first.")) return;
    setErr("");
    try { await api.delete(`/loans/${loanId}`); onArchived && onArchived(); }
    catch (e) { setErr(fmtErr(e?.response?.data?.detail, "Archive failed")); }
  };

  if (!loan) return <Modal onClose={onClose} title="Loading…" wide><div className="skeleton h-64"></div></Modal>;

  const t = loan.totals || {};
  return (
    <Modal onClose={onClose} title={loan.lender_name}
           eyebrow={`LOAN · ${loan.loan_type?.toUpperCase()} · ${loan.status?.toUpperCase()}`} wide>
      {err && <div className="border border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)] text-xs px-3 py-2 mb-3">{err}</div>}

      <div className="flex gap-2 mb-4">
        {canEdit && <button type="button" className="btn-ghost text-xs" onClick={startEdit}><PencilSimple size={12}/> Edit details</button>}
        {canDelete && loan.status !== "archived" && <button type="button" className="btn-ghost text-xs text-[var(--danger)]" onClick={archiveLoan}><Archive size={12}/> Archive loan</button>}
      </div>
      {editing && (
        <form onSubmit={saveEdit} className="border border-[var(--line)] rounded-xl bg-[var(--surface-2)] p-3 mb-4 space-y-3">
          <div className="overline">EDIT NON-FINANCIAL DETAILS</div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
            <input className="input-flat" placeholder="Lender contact" value={editForm.lender_contact} onChange={(e) => setEditForm({...editForm, lender_contact: e.target.value})}/>
            <input className="input-flat" placeholder="Account number" value={editForm.account_number} onChange={(e) => setEditForm({...editForm, account_number: e.target.value})}/>
            <input className="input-flat" placeholder="Reference" value={editForm.reference} onChange={(e) => setEditForm({...editForm, reference: e.target.value})}/>
            <input type="number" min="1" max="31" className="input-flat" placeholder="EMI day" value={editForm.emi_day} onChange={(e) => setEditForm({...editForm, emi_day: Number(e.target.value)})}/>
            <input className="input-flat md:col-span-2" placeholder="Notes" value={editForm.notes} onChange={(e) => setEditForm({...editForm, notes: e.target.value})}/>
          </div>
          <div className="text-xs text-[var(--ink-2)]">Principal, rate and posted schedule amounts remain immutable. Correct financial mistakes by reversal and a new loan.</div>
          <div className="flex gap-2"><button className="btn-primary text-xs">Save</button><button type="button" className="btn-ghost text-xs" onClick={() => setEditing(false)}>Cancel</button></div>
        </form>
      )}

      <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-6">
        <MiniStat label="Principal" value={fmtMoney(loan.principal)} />
        <MiniStat label="Rate" value={`${loan.interest_rate_pa}% p.a.`} />
        <MiniStat label="Tenure" value={`${loan.tenure_months}mo`} />
        <MiniStat label="EMI" value={fmtMoney(loan.emi_amount)} tone="#8B7F6A"/>
        <MiniStat label="Outstanding" value={fmtMoney(loan.outstanding)} tone="#B22B22"/>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6 text-xs">
        <div className="border border-[var(--line)] p-2 rounded-lg">Principal paid: <b className="font-mono">{fmtMoney(t.principal_paid)}</b></div>
        <div className="border border-[var(--line)] p-2 rounded-lg">Interest paid: <b className="font-mono">{fmtMoney(t.interest_paid)}</b></div>
        <div className="border border-[var(--line)] p-2 rounded-lg">Principal pending: <b className="font-mono">{fmtMoney(t.principal_pending)}</b></div>
        <div className="border border-[var(--line)] p-2 rounded-lg">Interest pending: <b className="font-mono">{fmtMoney(t.interest_pending)}</b></div>
      </div>

      {/* Pay controls */}
      {canTransact && <div className="flex flex-wrap items-end gap-3 mb-6 p-3 bg-[var(--surface-2)] border border-[var(--line)] rounded-xl">
        <div className="flex-1 min-w-[220px]">
          <label className="overline text-[10px] mb-1 block">Pay from</label>
          <select aria-label="Pay from" className="input-flat w-full" value={payFrom} onChange={(e) => setPayFrom(e.target.value)}>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </div>
        <div className="flex-1 min-w-[220px]">
          <label className="overline text-[10px] mb-1 block">Prepay amount</label>
          <div className="flex gap-2">
            <input type="number" min="0" className="input-flat flex-1 font-mono" value={prepayAmt}
                   placeholder="Lump-sum principal reduction"
                   onChange={(e) => setPrepayAmt(e.target.value)} data-testid="prepay-input" />
            <button onClick={prepay} disabled={!prepayAmt} className="btn-primary text-xs" data-testid="prepay-btn">
              <TrendUp size={12}/> Prepay
            </button>
          </div>
        </div>
      </div>}

      {/* Schedule */}
      <div className="overline mb-2">AMORTIZATION SCHEDULE</div>
      <div className="max-h-[420px] overflow-y-auto border border-[var(--line)] rounded-md">
        <div className="overflow-x-auto"><table className="w-full text-sm">
          <thead className="bg-[var(--surface-2)] sticky top-0 border-b border-[var(--line)]">
            <tr className="text-left">
              <Th>#</Th><Th>Due date</Th><Th>Principal</Th><Th>Interest</Th>
              <Th>EMI</Th><Th>Balance</Th><Th>Status</Th><Th className="text-right">Action</Th>
            </tr>
          </thead>
          <tbody>
            {(loan.schedule || []).map((row) => (
              <tr key={row.index} className={`border-b border-[var(--line-soft)] ${row.paid ? "opacity-60" : ""}`}
                  data-testid={`schedule-row-${row.index}`}>
                <Td className="font-mono text-xs">{row.index + 1}</Td>
                <Td className="font-mono text-xs">{formatDate(row.due_date)}</Td>
                <Td className="font-mono">{fmtMoney(row.principal)}</Td>
                <Td className="font-mono text-[var(--danger)]">{fmtMoney(row.interest)}</Td>
                <Td className="font-mono font-semibold">{fmtMoney(row.emi)}</Td>
                <Td className="font-mono text-xs">{fmtMoney(row.balance_after)}</Td>
                <Td>
                  {row.paid ? (
                    <span className="text-[10px] font-mono uppercase px-2 py-0.5 bg-[var(--success-soft)] text-[var(--success)]">
                      <Check size={9} className="inline"/> paid {fmtDate(row.paid_on)}
                    </span>
                  ) : (
                    <span className="text-[10px] font-mono uppercase px-2 py-0.5 bg-[var(--warning-soft)] text-[var(--warning)]">due</span>
                  )}
                </Td>
                <Td className="text-right">
                  {canTransact && !row.paid && (
                    <button
                      disabled={busyIdx === row.index || !payFrom}
                      onClick={() => payEMI(row.index)}
                      className="btn-primary text-xs"
                      data-testid={`pay-emi-${row.index}`}
                    >
                      {busyIdx === row.index ? "…" : "Pay"}
                    </button>
                  )}
                </Td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </div>
    </Modal>
  );
}

function F({ label, children }) {
  return <label className="block"><div className="text-xs text-[var(--ink-2)] mb-1">{label}</div>{children}</label>;
}
function MiniStat({ label, value, tone = "#0A0A0A" }) {
  return (
    <div className="border border-[var(--line)] p-3 rounded-xl">
      <div className="overline text-[10px] mb-1">{label}</div>
      <div className="font-mono font-bold text-base" style={{ color: tone }}>{value}</div>
    </div>
  );
}
function Modal({ children, onClose, title, eyebrow, wide }) {
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()}
           className={`bg-white p-6 w-full border border-[var(--line)] rounded-xl max-h-[92vh] overflow-y-auto ${wide ? "max-w-6xl" : "max-w-2xl"}`}>
        <div className="flex items-start justify-between mb-4">
          <div>
            {eyebrow && <div className="overline mb-1">{eyebrow}</div>}
            <div className="font-display font-bold tracking-tighter text-3xl">{title}</div>
          </div>
          <button onClick={onClose} aria-label="Close" className="btn-ghost"><X size={13}/></button>
        </div>
        {children}
      </div>
    </div>
  );
}
const Th = ({ children, className = "" }) => <th className={`px-4 py-3 overline ${className}`}>{children}</th>;
const Td = ({ children, className = "" }) => <td className={`px-4 py-3 text-sm align-middle ${className}`}>{children}</td>;
