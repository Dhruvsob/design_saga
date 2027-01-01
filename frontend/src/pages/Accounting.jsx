import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate, useSearchParams } from "react-router-dom";
import api, { optionalList } from "../lib/api";
import PageHero from "../components/PageHero";
import { Daybook } from "../components/Daybook";
import { AccountLedgerPanel } from "../components/AccountLedgerPanel";
import { TransactionDetail } from "../components/TransactionDetail";
import { DataChecks } from "../components/DataChecks";
import PeriodClose from "../components/PeriodClose";
import UnbilledFees from "../components/UnbilledFees";
import CollectionEntries from "../components/CollectionEntries";
import { useAuth } from "../context/AuthContext";
import { RecurringExpenses, BankReconciliation, FavoriteAccountsStrip } from "../components/FinanceExtras";
import { toast } from "sonner";
import { errText } from "../lib/errors";
import { dateForInput, empName, formatDate, formatINR } from "../lib/format";
import useMasterData from "../hooks/useMasterData";
import { compatibleAccount, methodForAccount, isMoneyAccount, isCardAccount } from "../lib/cashbank";
import {
  Bank, TrendUp, TrendDown, Wallet, ChartLine, ArrowsClockwise,
  Plus, X, ArrowDown, ArrowUp, Coins, ListDashes, Money, Receipt,
  Scales, Waves, DownloadSimple, Notebook, CaretRight, Repeat, Star,
  HandCoins, ArrowsLeftRight, PencilSimple, Archive, ArrowCounterClockwise, WarningCircle, Trash,
  CaretDown,
} from "@phosphor-icons/react";
import SearchSelect from "../components/SearchSelect";
import { askForm, confirmAction } from "../lib/confirm";
import RowActions from "../components/RowActions";
import { MoneyInTabs, useReminderFlow } from "../components/MoneyIn";
import { BellRinging, LockSimple } from "@phosphor-icons/react";

// Journal "source" codes in plain words for the dashboard.
const SOURCE_LABELS = {
  invoice_issue: "Invoice raised", invoice_payment: "Invoice payment", milestone_payment: "Fee instalment received",
  other_receivable_income: "Collection received", commission_income: "Vendor incentive", payroll: "Salary",
  payroll_reversal: "Salary reversed", employee_advance: "Staff advance", recurring_expense: "Recurring expense",
  vendor_payment: "Vendor payment", vendor_bill: "Vendor bill", expense: "Expense", income: "Income",
  expense_reimbursement: "Expense claim paid", loan_emi: "Loan EMI", loan_disbursement: "Loan received",
  capital: "Capital", owner_withdrawal: "Owner withdrawal", transfer: "Transfer", manual: "Manual entry",
  opening_balance: "Opening balance", grn: "Goods received", grn_reversal: "Goods received (reversed)",
  vendor_bill_reversal: "Vendor bill reversed", vendor_payment_reversal: "Vendor payment reversed",
  manual_reversal: "Correction (reversal)", income_reversal: "Income reversed", expense_reversal: "Expense reversed",
  other_receivable_income_reversal: "Collection reversed", commission_reversal: "Vendor incentive reversed",
};
const sourceLabel = (code) => {
  if (!code) return "—";
  const key = String(code).toLowerCase();
  if (SOURCE_LABELS[key]) return SOURCE_LABELS[key];
  const words = key.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const CURRENCY = (n) => {
  const v = Number(n) || 0;   // negatives read "−₹5,000", not "₹-5,000"
  return `${v < 0 ? "−" : ""}₹${Math.abs(v).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
};

const TABS = [
  { id: "dashboard", label: "Dashboard", Icon: ChartLine, group: "overview" },
  { id: "validation", label: "Health check", Icon: ArrowsClockwise, group: "overview" },
  { id: "unbilled", label: "Unbilled fees", Icon: HandCoins, group: "overview" },
  { id: "income",    label: "Income",    Icon: ArrowDown, group: "in" },
  { id: "receivables", label: "Collections Due", Icon: Money, group: "in" },
  { id: "commissions", label: "Vendor incentives", Icon: Coins, group: "in" },
  { id: "expense",   label: "Expense",   Icon: ArrowUp, group: "out" },
  { id: "recurring", label: "Recurring", Icon: Repeat, group: "out" },
  { id: "daybook",   label: "Daybook",   Icon: Notebook, group: "books" },
  { id: "ledgers",   label: "Ledgers",   Icon: Bank, group: "books" },
  { id: "bank",      label: "Bank Reconciliation", Icon: Bank, group: "books" },
  { id: "reports",   label: "P&L · Trial Balance", Icon: Receipt, group: "reports" },
  { id: "balance",   label: "Balance Sheet", Icon: Scales, group: "reports" },
  { id: "cashflow",  label: "Cash Flow", Icon: Waves, group: "reports" },
  { id: "coa",       label: "Chart of Accounts", Icon: ListDashes, group: "setup" },
  { id: "close",     label: "Close & export", Icon: LockSimple, group: "setup" },
];

// Sections grouped by what the user is doing, not by accounting jargon.
const TAB_GROUPS = [
  { id: "overview", label: "Overview" },
  { id: "in",       label: "Money in" },
  { id: "out",      label: "Money out" },
  { id: "books",    label: "Books" },
  { id: "reports",  label: "Reports" },
  { id: "setup",    label: "Setup" },
];

export default function Accounting() {
  const { hasPerm } = useAuth();
  const [searchParams] = useSearchParams();
  // Deep links such as /accounting?tab=receivables (from Invoices > Collections Due).
  const [tab, setTab] = useState(() => {
    const wanted = searchParams.get("tab");
    return TABS.some((t) => t.id === wanted) ? wanted : "dashboard";
  });
  useEffect(() => {
    const wanted = searchParams.get("tab");
    if (wanted && TABS.some((t) => t.id === wanted)) setTab(wanted);
  }, [searchParams]);
  const [dashboard, setDashboard] = useState(null);
  const [accounts, setAccounts] = useState([]);
  const [clients, setClients] = useState([]);
  const [projects, setProjects] = useState([]);
  const [vendors, setVendors] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [journal, setJournal] = useState([]);
  const [journalPage, setJournalPage] = useState({ total: 0, limit: 100, offset: 0 });
  const [pl, setPL] = useState(null);
  const [tb, setTB] = useState(null);
  const [bs, setBS] = useState(null);
  const [cf, setCF] = useState(null);
  const [commissions, setCommissions] = useState(null);
  const [validation, setValidation] = useState(null);
  const [showForm, setShowForm] = useState(false);
  const [showWithdrawal, setShowWithdrawal] = useState(false);
  const [showTransfers, setShowTransfers] = useState(false);
  const [showRefund, setShowRefund] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [meta, setMeta] = useState(null);
  const [ledgerAccount, setLedgerAccount] = useState(null);
  // Financial period: fy label OR explicit from/to date range
  const [fyOptions, setFyOptions] = useState([]);
  const [fy, setFy] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");

  const loadCommon = async () => {
    const [a, c, p, m, v, e, f] = await Promise.all([
      api.get("/accounts"),
      optionalList(hasPerm("clients.read"), "/clients"),
      optionalList(hasPerm("projects.read"), "/projects"),
      api.get("/accounting/meta"),
      api.get("/vendors").catch(() => ({ data: [] })),
      api.get("/employees").catch(() => ({ data: [] })),
      api.get("/accounting/fy/list").catch(() => ({ data: { current: "", choices: [] } })),
    ]);
    setAccounts(a.data); setClients(c.data); setProjects(p.data); setMeta(m.data);
    setVendors(v.data); setEmployees(e.data);
    setFyOptions(f.data?.choices || []);
    if (!fy && f.data?.current) setFy(f.data.current);
  };
  const periodQs = () => {
    const p = new URLSearchParams();
    if (fromDate || toDate) {
      if (fromDate) p.set("from_date", fromDate);
      if (toDate)   p.set("to_date", toDate);
    } else if (fy) {
      p.set("fy", fy);
    }
    return p.toString() ? `?${p.toString()}` : "";
  };
  const loadDashboard = async () => (setDashboard((await api.get("/accounting/dashboard")).data));
  const loadJournal = async (kind = tab, offset = 0) => {
    if (!["income", "expense"].includes(kind)) return;
    const p = new URLSearchParams(periodQs().replace(/^\?/, ""));
    p.set("source", kind);
    p.set("include_related", "true");
    p.set("limit", "100");
    p.set("offset", String(offset));
    const { data } = await api.get(`/journal-entries?${p.toString()}`);
    const items = Array.isArray(data) ? data : (data.items || []);
    setJournal(items);
    setJournalPage({
      total: Array.isArray(data) ? items.length : (data.total || 0),
      limit: Array.isArray(data) ? 100 : (data.limit || 100),
      offset: Array.isArray(data) ? 0 : (data.offset || 0),
    });
  };
  const loadReports = async () => {
    const qs = periodQs();
    const [p, t] = await Promise.all([
      api.get(`/accounting/reports/pl${qs}`),
      api.get(`/accounting/reports/trial-balance${qs}`),
    ]);
    setPL(p.data); setTB(t.data);
  };

  // A section whose data could not be loaded says so, with Try again, instead of
  // "Loading…" forever or an empty list that looks like nothing was recorded.
  const [failed, setFailed] = useState({ tab: "", reason: "" });
  const [retryKey, setRetryKey] = useState(0);
  const failFor = (which) => (e) => setFailed({ tab: which, reason: errText(e, "") });
  useEffect(() => { setFailed({ tab: "", reason: "" }); }, [tab, fy, fromDate, toDate, retryKey]);
  useEffect(() => { loadCommon(); }, []);
  // Fresh numbers each time the dashboard is opened (after recording on another tab, too).
  useEffect(() => { if (tab === "dashboard") loadDashboard().catch(failFor("dashboard")); }, [tab, retryKey]);
  useEffect(() => {
    if (["income", "expense"].includes(tab)) loadJournal(tab, 0).catch(failFor(tab));
  }, [tab, fy, fromDate, toDate, retryKey]);
  useEffect(() => { if (tab === "reports") loadReports().catch(failFor("reports")); }, [tab, fy, fromDate, toDate, retryKey]);
  useEffect(() => {
    const qs = periodQs();
    if (tab === "balance")  api.get(`/accounting/reports/balance-sheet${qs}`).then(({ data }) => setBS(data)).catch(failFor("balance"));
    if (tab === "cashflow") api.get(`/accounting/reports/cash-flow${qs}`).then(({ data }) => setCF(data)).catch(failFor("cashflow"));
    if (tab === "commissions") api.get("/commissions/dashboard").then(({ data }) => setCommissions(data)).catch(failFor("commissions"));
    if (tab === "validation") api.get(`/accounting/dashboard/validation${qs}`).then(({ data }) => setValidation(data)).catch(() => setValidation({ error: "Admin only" }));
  }, [tab, fy, fromDate, toDate, retryKey]);
  const loadFailed = failed.tab === tab;
  const retry = () => setRetryKey((n) => n + 1);

  // CSV download helper — hits an auth-cookied endpoint via fetch (blob) → save.
  const downloadCsv = async (url, filename) => {
    const base = import.meta.env.VITE_BACKEND_URL || "";
    let res;
    try {
      res = await fetch(`${base}/api${url}`, { credentials: "include" });
    } catch {
      toast.error("No connection to the server. Check your internet and try again.");
      return;
    }
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.json())?.detail; } catch { /* not JSON */ }
      toast.error(typeof detail === "string" && detail ? detail : "Could not download the file. Please try again.");
      return;
    }
    const blob = await res.blob();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const banks = accounts.filter(isMoneyAccount);
  const cards = accounts.filter(isCardAccount);
  const incomeAccs = accounts.filter((a) => a.type === "income");
  const expenseAccs = accounts.filter((a) => a.type === "expense");

  return (
    <div className="space-y-6" data-testid="accounting-page">
      <PageHero
        eyebrow="FINANCE / ACCOUNTING"
        title="Accounting"
        kicker="Money that actually came in or went out. Every entry here updates the ledgers, reports and the project, client, vendor or employee it belongs to. Follow up money due in Collections Due; staff claims go through Expense claims."
      >
        <button onClick={() => { setShowForm({ kind: "income" }); setTab("income"); }}
          title="One-off money received. For an expected payment (invoice, fee, vendor incentive) use Receive in Collections Due so it is not counted twice."
          className="btn-primary bg-[var(--success)]" data-testid="quick-income-btn">
          <ArrowDown size={14} /> Record income
        </button>
        <button onClick={() => { setShowForm({ kind: "expense" }); setTab("expense"); }}
          title="Money paid out. Salaries are paid from Payroll and vendor bills from the vendor, so each payment is recorded once."
          className="btn-primary bg-[var(--danger)]" data-testid="quick-expense-btn">
          <ArrowUp size={14} /> Record expense
        </button>
        <div className="relative">
          <button onClick={() => setShowMore((m) => !m)}
            className="btn-ghost" data-testid="more-actions-btn">
            More <CaretDown size={12} className={`transition-transform duration-150 ${showMore ? "rotate-180" : ""}`} />
          </button>
          {showMore && (
            <>
              <button className="fixed inset-0 z-20 cursor-default" aria-hidden tabIndex={-1} onClick={() => setShowMore(false)} />
              <div className="absolute right-0 top-full mt-1.5 z-30 bg-white border border-[var(--line)] rounded-lg shadow-lg py-1 min-w-[200px]"
                role="menu">
              <button onClick={() => { setShowWithdrawal(true); setShowMore(false); }}
                className="w-full text-left px-3 py-2 text-sm flex items-center gap-2 hover:bg-[var(--surface-2)] transition"
                data-testid="owner-withdrawal-btn" role="menuitem">
                <HandCoins size={14} className="text-[var(--ink-2)]" /> Owner withdrawal
              </button>
              <button onClick={() => { setShowTransfers(true); setShowMore(false); }}
                className="w-full text-left px-3 py-2 text-sm flex items-center gap-2 hover:bg-[var(--surface-2)] transition"
                data-testid="capital-transfers-btn" role="menuitem">
                <ArrowsLeftRight size={14} className="text-[var(--ink-2)]" /> Cash deposit, transfers &amp; capital
              </button>
              <button onClick={() => { setShowRefund(true); setShowMore(false); }}
                className="w-full text-left px-3 py-2 text-sm flex items-center gap-2 hover:bg-[var(--surface-2)] transition"
                data-testid="client-refund-btn" role="menuitem">
                <ArrowUp size={14} className="text-[var(--ink-2)]" /> Refund money to a client
              </button>
              </div>
            </>
          )}
        </div>
      </PageHero>

      {showWithdrawal && (
        <OwnerWithdrawalForm
          accounts={accounts}
          banks={banks}
          onClose={() => setShowWithdrawal(false)}
          onSaved={() => { setShowWithdrawal(false); loadDashboard(); }}
        />
      )}

      {showRefund && (
        <ClientRefundForm banks={banks} clients={clients} projects={projects} incomeAccounts={incomeAccs}
          onClose={() => setShowRefund(false)}
          onSaved={() => { setShowRefund(false); loadDashboard(); }} />
      )}

      {showTransfers && (
        <CapitalTransfersForm
          banks={banks} cards={cards}
          onClose={() => setShowTransfers(false)}
          onSaved={() => {
            setShowTransfers(false);
            loadCommon();
            loadDashboard();
          }}
        />
      )}

      {/* Two-level accounting navigation */}
      {(() => {
        const activeGroup = TABS.find((t) => t.id === tab)?.group ?? "overview";
        // The health check is read by admins only; others would just see "Admin only".
        const shownTabs = TABS.filter((t) => t.id !== "validation" || hasPerm("*.*"));
        return (
          <nav className="border border-[var(--line)] rounded-lg bg-white overflow-hidden" aria-label="Accounting sections" data-testid="accounting-tabs">
            {/* Mobile: single select with optgroups */}
            <div className="sm:hidden px-3 py-2.5 flex items-center gap-3">
              <span className="overline shrink-0">SECTION</span>
              <select value={tab} onChange={(e) => setTab(e.target.value)}
                className="input-flat flex-1 min-w-0" aria-label="Accounting section"
                data-testid="accounting-section-select">
                {TAB_GROUPS.map((g) => (
                  <optgroup key={g.id} label={g.label}>
                    {shownTabs.filter((t) => t.group === g.id).map(({ id, label }) => (
                      <option key={id} value={id}>{label}</option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </div>
            {/* Desktop: two-level tabs */}
            <div className="hidden sm:block">
              {/* Level 1 — main categories */}
              <div className="flex border-b border-[var(--line)] px-2">
                {TAB_GROUPS.map((g) => {
                  const active = activeGroup === g.id;
                  return (
                    <button key={g.id} data-testid={`acc-group-${g.id}`}
                      onClick={() => { const first = shownTabs.find((t) => t.group === g.id); if (first) setTab(first.id); }}
                      aria-current={active ? "true" : undefined}
                      className={`h-10 px-4 text-sm font-semibold border-b-2 -mb-px transition shrink-0 ${
                        active
                          ? "border-[var(--accent)] text-[var(--accent-strong)]"
                          : "border-transparent text-[var(--ink-2)] hover:text-[var(--ink)]"
                      }`}>
                      {g.label}
                    </button>
                  );
                })}
              </div>
              {/* Level 2 — contextual sub-tabs */}
              <div className="flex items-center gap-0.5 px-3 py-2">
                {shownTabs.filter((t) => t.group === activeGroup).map(({ id, label, Icon }) => (
                  <button key={id} onClick={() => setTab(id)} data-testid={`tab-${id}`}
                    aria-current={tab === id ? "page" : undefined}
                    className={`h-8 px-3 text-xs inline-flex items-center gap-1.5 rounded-md transition ${
                      tab === id
                        ? "bg-[var(--accent-soft)] text-[#5F5A4B] font-semibold"
                        : "text-[var(--ink-2)] hover:bg-[var(--surface-2)] hover:text-[var(--ink)]"
                    }`}>
                    <Icon size={13} className="shrink-0" /> {label}
                  </button>
                ))}
              </div>
            </div>
          </nav>
        );
      })()}

      {/* Shared financial period selector. "All time" is sent explicitly. */}
      {["income", "expense", "reports", "balance", "cashflow", "ledgers", "validation"].includes(tab) && (
        <div className="flex items-center gap-3 flex-wrap text-xs" data-testid="fy-bar">
          <span className="overline">FINANCIAL PERIOD</span>
          <select aria-label="Fy"
            value={fy}
            onChange={(e) => { setFy(e.target.value); setFromDate(""); setToDate(""); }}
            className="border border-[var(--line)] rounded-md px-2 py-1 text-xs bg-white"
            data-testid="fy-select"
          >
            <option value="all">— All time —</option>
            {fyOptions.map((o) => (
              <option key={o.label} value={o.label}>{`FY ${o.label}${o.is_current ? " (current)" : ""}`}</option>
            ))}
          </select>
          <span className="text-[var(--ink-3)]">or</span>
          <input
            type="date" value={fromDate}
            onChange={(e) => { setFromDate(e.target.value); setFy(""); }}
            className="border border-[var(--line)] rounded-md px-2 py-1 text-xs"
            aria-label="From date" data-testid="from-date"
          />
          <span className="text-[var(--ink-3)]">→</span>
          <input
            type="date" aria-label="To date" value={toDate}
            onChange={(e) => { setToDate(e.target.value); setFy(""); }}
            className="border border-[var(--line)] rounded-md px-2 py-1 text-xs"
            data-testid="to-date"
          />
          {(fromDate || toDate || fy) && (
            <button
              className="btn-ghost text-xs"
              onClick={() => {
                setFy(fyOptions.find((o) => o.is_current)?.label || "");
                setFromDate(""); setToDate("");
              }}
              data-testid="clear-period"
            >Reset</button>
          )}
        </div>
      )}

      {loadFailed && <LoadFailed reason={failed.reason} onRetry={retry} />}

      {tab === "dashboard" && (
        <>
          <FavoriteAccountsStrip onOpen={setLedgerAccount} />
          {dashboard && !loadFailed && <Dashboard d={dashboard} onRefresh={() => loadDashboard().catch(failFor("dashboard"))}
            onOpenCollections={() => setTab("receivables")}
            canPlan={hasPerm("finance.create")} canSetOpening={hasPerm("finance.update")} />}
        </>
      )}

      {tab === "unbilled" && <UnbilledFees />}

      {tab === "income" && (
        <TxnList
          kind="income" showForm={showForm} setShowForm={setShowForm}
          accounts={accounts} banks={banks} txnAccs={incomeAccs}
          clients={clients} projects={projects} vendors={vendors} employees={employees}
          journal={journal} page={journalPage} loadFailed={loadFailed}
          onPage={(offset) => loadJournal("income", offset)}
          onSubmit={async (payload) => {
            await api.post("/accounting/income", payload);
            setShowForm(false); loadJournal("income", 0); loadDashboard();
          }}
        />
      )}

      {tab === "expense" && (
        <TxnList
          kind="expense" showForm={showForm} setShowForm={setShowForm}
          accounts={accounts} banks={banks} cards={cards} txnAccs={expenseAccs}
          clients={clients} projects={projects} vendors={vendors} employees={employees}
          journal={journal} page={journalPage} loadFailed={loadFailed}
          onPage={(offset) => loadJournal("expense", offset)}
          onSubmit={async (payload) => {
            await api.post("/accounting/expense", payload);
            setShowForm(false); loadJournal("expense", 0); loadDashboard();
          }}
        />
      )}

      {tab === "receivables" && (
        <CollectionsDue
          banks={banks}
          incomeAccounts={incomeAccs}
          clients={clients}
          projects={projects}
          vendors={vendors}
          onSaved={() => { loadDashboard(); loadCommon(); }}
        />
      )}

      {tab === "daybook" && (
        <Daybook
          accounts={accounts} clients={clients} vendors={vendors}
          projects={projects} employees={employees}
        />
      )}

      {tab === "close" && (
        <PeriodClose isAdmin={hasPerm("*.*")} currentFy={fyOptions.find((o) => o.is_current)?.label}
          fyChoices={fyOptions.filter((o) => o.from <= dateForInput(new Date())).map((o) => o.label).reverse()} />
      )}

      {tab === "coa" && (
        <ChartOfAccounts accounts={accounts} onReload={loadCommon} meta={meta} onOpenAccount={setLedgerAccount} />
      )}

      {tab === "reports" && !loadFailed && (
        <Reports pl={pl} tb={tb} onReload={() => loadReports().catch(failFor("reports"))} onDownload={downloadCsv} periodQs={periodQs()} />
      )}

      {tab === "balance" && !loadFailed && (
        <BalanceSheetView
          bs={bs}
          onDownload={downloadCsv}
          periodQs={periodQs()}
        />
      )}

      {tab === "cashflow" && !loadFailed && (
        <CashFlowView cf={cf} onDownload={downloadCsv} periodQs={periodQs()} />
      )}

      {tab === "commissions" && !loadFailed && (
        <CommissionsDashboard data={commissions} onDownload={downloadCsv} />
      )}

      {tab === "recurring" && (
        <RecurringExpenses accounts={accounts} vendors={vendors}
          projects={projects} clients={clients}
          onChanged={() => { loadDashboard(); }} />
      )}

      {tab === "bank" && (
        <BankReconciliation accounts={accounts} vendors={vendors} projects={projects} clients={clients} />
      )}

      {tab === "ledgers" && (
        <LedgersView
          clients={clients} vendors={vendors} accounts={accounts}
          employees={employees} projects={projects}
          fy={fy} fromDate={fromDate} toDate={toDate}
        />
      )}

      {tab === "validation" && (
        <>
          {hasPerm("*.*") && <DataChecks />}
          <ValidationReport data={validation} />
        </>
      )}

      {ledgerAccount && (
        <AccountLedgerPanel account={ledgerAccount} accounts={accounts}
          clients={clients} projects={projects} vendors={vendors}
          onClose={() => setLedgerAccount(null)} />
      )}
    </div>
  );
}

// ================================================================
function OwnerWithdrawalForm({ accounts, banks, onClose, onSaved }) {
  const drawings = accounts.find((a) => a.name?.trim().toLowerCase() === "owner drawings" && a.active !== false);
  const [form, setForm] = useState({
    date: new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }),
    amount: "",
    paid_from_account_id: banks[0]?.id || "",
    reference: "",
    narration: "Personal withdrawal by owner",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {   // opened before the accounts loaded
    if (!form.paid_from_account_id && banks[0]?.id) setForm((f) => ({ ...f, paid_from_account_id: banks[0].id }));
  }, [banks, form.paid_from_account_id]);

  const submit = async (event) => {
    event.preventDefault();
    const amount = Number(form.amount);
    if (!drawings) return setError("Owner Drawings account is unavailable. Open Chart of Accounts and refresh once.");
    if (!form.paid_from_account_id) return setError("Select the cash or bank account used.");
    if (!Number.isFinite(amount) || amount <= 0) return setError("Enter an amount greater than zero.");
    setBusy(true); setError("");
    try {
      await api.post("/accounting/non-operating", {
        kind: "owner_withdrawal",
        date: form.date,
        amount,
        bank_account_id: form.paid_from_account_id,
        reference: form.reference.trim() || null,
        notes: form.narration.trim() === "Personal withdrawal by owner" ? null : form.narration.trim(),
      });
      toast.success("Owner withdrawal recorded");
      onSaved();
    } catch (err) {
      setError(err?.response?.data?.detail || "Could not record the withdrawal.");
    } finally { setBusy(false); }
  };

  return (
    <form onSubmit={submit} className="border-y border-[var(--line)] py-4 space-y-3" data-testid="owner-withdrawal-form">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="overline">OWNER WITHDRAWAL</div>
          <div className="text-xs text-[var(--ink-2)] mt-1">Debit Owner Drawings and credit the selected cash or bank account.</div>
        </div>
        <button type="button" className="btn-icon" onClick={onClose} aria-label="Close owner withdrawal form"><X size={14} /></button>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Date</span>
          <input required type="date" className="input-flat w-full mt-1" value={form.date}
            onChange={(e) => setForm({ ...form, date: e.target.value })} /></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Amount</span>
          <input placeholder="0.00" required type="number" min="0.01" step="0.01" className="input-flat w-full mt-1" value={form.amount}
            onChange={(e) => setForm({ ...form, amount: e.target.value })} data-testid="owner-withdrawal-amount" /></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Paid from</span>
          <SearchSelect required className="input-flat w-full mt-1" value={form.paid_from_account_id}
            onChange={(e) => setForm({ ...form, paid_from_account_id: e.target.value })}>
            <option value="">Select cash or bank</option>
            {banks.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
          </SearchSelect></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Reference</span>
          <input className="input-flat w-full mt-1" value={form.reference}
            onChange={(e) => setForm({ ...form, reference: e.target.value })} placeholder="Optional" /></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Narration</span>
          <input placeholder="Narration" required className="input-flat w-full mt-1" value={form.narration}
            onChange={(e) => setForm({ ...form, narration: e.target.value })} /></label>
      </div>
      {error && <div className="text-xs text-[var(--danger)]" role="alert">{error}</div>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn-primary" disabled={busy || !drawings} data-testid="owner-withdrawal-submit">
          <HandCoins size={14} /> {busy ? "Recording..." : "Record withdrawal"}
        </button>
      </div>
    </form>
  );
}

// Grouped by what the user is doing (CA review 2026-11-24). None of these is
// income or expense, except the interest and investment gain/loss parts.
const TRANSFER_GROUPS = [
  ["Your own money", [
    ["own_transfer", "Deposit cash / move money between your accounts / pay credit card bill"],
    ["owner_investment", "Owner adds capital"],
  ]],
  ["Loans and money with people", [
    ["money_received", "Borrow money from a person (loan taken)"],
    ["repayment_paid", "Repay a loan you took (with interest if any)"],
    ["money_given", "Give / lend money to a person"],
    ["repayment_received", "Receive back money you gave (with interest if any)"],
  ]],
  ["Deposits and money held", [
    ["deposit_paid", "Pay a refundable deposit (rent, utility…)"],
    ["deposit_refund_received", "Receive a deposit back"],
    ["held_received", "Receive money to hold for someone (client funds)"],
    ["held_paid_out", "Pay out of money held for someone"],
  ]],
  ["Investments and assets", [
    ["gold_purchase", "Buy gold"],
    ["investment_purchase", "Buy another investment (FD, mutual fund…)"],
    ["investment_sale", "Sell or redeem an investment"],
    ["asset_purchase", "Buy an asset for the studio (laptop, furniture…)"],
  ]],
  ["Taxes", [
    ["tax_payment", "Pay GST / TDS / PF / ESI / Professional tax"],
  ]],
];
const TRANSFER_HELP = {
  money_received: "Borrowed money is a liability you owe, never income.",
  repayment_paid: "The principal reduces what you owe; interest is a separate expense.",
  repayment_received: "The principal clears what they owe you; interest is income.",
  deposit_paid: "A refundable deposit is still your money: it stays an asset until refunded.",
  held_received: "Money held for a client or someone else is owed back to them, not income.",
  held_paid_out: "Spending from money you hold for someone reduces what you owe them.",
  investment_sale: "Profit or loss = sale amount minus what the sold part cost.",
  asset_purchase: "An asset is not an expense of this month; it stays on the balance sheet.",
  tax_payment: "Pays the tax you collected or withheld; it reduces the amount payable.",
};
const MUST_EXIST = new Set(["repayment_paid", "repayment_received", "deposit_refund_received", "held_paid_out", "investment_sale"]);
const TAX_NAMES = ["GST Payable", "TDS Payable", "PF Payable", "ESI Payable", "Professional Tax Payable"];

// Searchable picker for the person behind a loan or advance. Typing one letter
// lists matching people with what is still outstanding; a repayment must pick
// an existing ledger, so it reduces that balance instead of opening a new
// account. Posts by account ID (owner, 2026-11-23).
const PARTY_SIDE = { money_received: "loan", repayment_paid: "loan", money_given: "advance", repayment_received: "advance",
  deposit_paid: "deposit", deposit_refund_received: "deposit", held_received: "held", held_paid_out: "held",
  investment_sale: "investment" };
const normName = (t) => String(t || "").trim().replace(/\s+/g, " ").toLowerCase();

function PartyPicker({ kind, value, onChange }) {
  const side = PARTY_SIDE[kind];
  const repay = MUST_EXIST.has(kind);
  const [list, setList] = useState([]);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  useEffect(() => {
    let alive = true;
    api.get("/accounting/party-accounts", { params: { side } })
      .then(({ data }) => { if (alive) setList(data.accounts || []); })
      .catch(() => { if (alive) setList([]); });
    return () => { alive = false; };
  }, [side]);

  const q = normName(value.name);
  const matches = list
    .filter((a) => !q || normName(a.party_name).includes(q))
    .sort((a, b) => Number(normName(b.party_name).startsWith(q)) - Number(normName(a.party_name).startsWith(q)));
  const exact = list.find((a) => normName(a.party_name) === q);
  const options = [
    ...matches.map((a) => ({ kind: "existing", account: a })),
    ...(!repay && q && !exact ? [{ kind: "new", name: value.name.trim() }] : []),
  ];
  const choose = (opt) => {
    if (!opt) return;
    if (opt.kind === "existing") onChange({ account_id: opt.account.id, name: opt.account.party_name, outstanding: opt.account.outstanding });
    else onChange({ account_id: "", name: opt.name, outstanding: null });
    setOpen(false);
  };
  const type = (text) => {
    // An exact match of an existing person is the same person: no duplicate ledger.
    const same = list.find((a) => normName(a.party_name) === normName(text));
    onChange(same ? { account_id: same.id, name: text, outstanding: same.outstanding } : { account_id: "", name: text, outstanding: null });
    setOpen(true); setActive(0);
  };
  const onKey = (e) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setOpen(true); setActive((i) => Math.min(i + 1, options.length - 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
    else if (e.key === "Enter" && open && options[active]) { e.preventDefault(); choose(options[active]); }
    else if (e.key === "Escape") setOpen(false);
  };
  const selected = value.account_id ? list.find((a) => a.id === value.account_id) : null;
  const listId = `party-options-${side}`;
  return (
    <div className="relative">
      <input required className="input-flat w-full mt-1" value={value.name} role="combobox" aria-expanded={open && options.length > 0}
        aria-controls={listId} aria-autocomplete="list" aria-label="Person or party"
        placeholder={repay ? "Type a name, then choose" : "Type a name: choose an existing person or add a new one"}
        onChange={(e) => type(e.target.value)} onFocus={() => setOpen(true)} onKeyDown={onKey}
        onBlur={() => setTimeout(() => setOpen(false), 150)} data-testid="transfer-party" autoComplete="off" />
      {open && options.length > 0 && (
        <ul id={listId} role="listbox" className="absolute z-30 left-0 right-0 mt-1 max-h-60 overflow-auto bg-white border border-[var(--line)] rounded-lg shadow-lg py-1" data-testid="party-options">
          {options.map((opt, i) => (
            <li key={opt.kind === "existing" ? opt.account.id : "new"} role="option" aria-selected={i === active}
              onMouseDown={(e) => { e.preventDefault(); choose(opt); }}
              className={`px-3 py-2 text-sm cursor-pointer flex justify-between gap-3 ${i === active ? "bg-[var(--surface-2)]" : ""}`}>
              {opt.kind === "existing" ? (
                <>
                  <span className="min-w-0 truncate"><b>{opt.account.party_name}</b> <span className="text-[var(--ink-3)]">· {opt.account.name}</span></span>
                  <span className="font-mono text-xs whitespace-nowrap">{opt.account.outstanding > 0.009 ? `${formatINR(opt.account.outstanding)} outstanding` : "settled"}</span>
                </>
              ) : <span>Add new person: <b>{opt.name}</b></span>}
            </li>
          ))}
        </ul>
      )}
      {selected && (
        <div className="text-xs text-[var(--ink-2)] mt-1" data-testid="party-selected">
          Posts to {selected.name} · {formatINR(selected.outstanding || 0)} outstanding
        </div>
      )}
      {!selected && repay && q && (
        <div className="text-xs text-[var(--warning)] mt-1" data-testid="party-hint">
          {matches.length
            ? "Choose the person from the list."
            : `No one matches "${value.name.trim()}". ${kind === "repayment_paid"
              ? "Record the original loan first with “Borrow money from a person”."
              : kind === "investment_sale" ? "Only investments you recorded can be sold."
                : "Record the original money first."}`}
        </div>
      )}
      {!selected && !repay && q && <div className="text-xs text-[var(--ink-2)] mt-1">A new ledger will be opened for {value.name.trim()}.</div>}
    </div>
  );
}

// Paying money back to a client (CA review 2026-11-24: there was no way).
// Cash basis: reduces the fee income, the project's "received" and the
// client's statement; cannot exceed what the client has paid.
function ClientRefundForm({ banks, clients, projects, incomeAccounts, onClose, onSaved }) {
  const fee = incomeAccounts.find((a) => /consult/i.test(a.name)) || incomeAccounts.find((a) => !/commission|incentive/i.test(a.name));
  const [form, setForm] = useState({
    date: new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }),
    client_id: "", project_id: "", amount: "", bank_account_id: banks[0]?.id || "",
    income_account_id: fee?.id || "", reference: "", notes: "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Opened before the account lists loaded: fill the defaults once they arrive.
  useEffect(() => {
    setForm((f) => {
      const bank = f.bank_account_id || banks[0]?.id || "";
      const income = f.income_account_id || fee?.id || "";
      return bank === f.bank_account_id && income === f.income_account_id
        ? f : { ...f, bank_account_id: bank, income_account_id: income };
    });
  }, [banks, fee?.id]);
  const clientProjects = projects.filter((p) => p.client_id === form.client_id);
  const submit = async (event) => {
    event.preventDefault();
    if (!form.client_id) return setError("Choose the client.");
    if (!(Number(form.amount) > 0)) return setError("Enter the amount refunded.");
    setBusy(true); setError("");
    try {
      const account = banks.find((b) => b.id === form.bank_account_id);
      await api.post("/accounting/client-refund", {
        ...form, amount: Number(form.amount), project_id: form.project_id || null,
        payment_method: methodForAccount(account), reference: form.reference || null, notes: form.notes || null,
      });
      toast.success("Refund recorded");
      onSaved();
    } catch (err) {
      setError(err?.response?.data?.detail || "Could not record the refund.");
    } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="border-y border-[var(--line)] py-4 space-y-3" data-testid="client-refund-form">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="overline">REFUND MONEY TO A CLIENT</div>
          <div className="text-xs text-[var(--ink-2)] mt-1">Reduces the fee received (cash basis) and shows on the client&apos;s statement. It cannot be more than the client paid.</div>
        </div>
        <button type="button" className="btn-icon" onClick={onClose} aria-label="Close refund form"><X size={14} /></button>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Client</span>
          <SearchSelect required className="input-flat w-full mt-1" value={form.client_id} data-testid="refund-client"
            onChange={(e) => setForm({ ...form, client_id: e.target.value, project_id: "" })}>
            <option value="">Choose client</option>
            {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </SearchSelect></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Project (optional)</span>
          <SearchSelect className="input-flat w-full mt-1" value={form.project_id} data-testid="refund-project"
            onChange={(e) => setForm({ ...form, project_id: e.target.value })}>
            <option value="">Any of the client&apos;s payments</option>
            {clientProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </SearchSelect></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Date</span>
          <input required type="date" className="input-flat w-full mt-1" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} /></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Amount refunded</span>
          <input placeholder="0.00" required type="number" min="0.01" step="0.01" className="input-flat w-full mt-1" value={form.amount} data-testid="refund-amount"
            onChange={(e) => setForm({ ...form, amount: e.target.value })} /></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Paid from</span>
          <SearchSelect required className="input-flat w-full mt-1" value={form.bank_account_id} data-testid="refund-bank"
            onChange={(e) => setForm({ ...form, bank_account_id: e.target.value })}>
            {banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </SearchSelect></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Fee income it was booked to</span>
          <SearchSelect required className="input-flat w-full mt-1" value={form.income_account_id}
            onChange={(e) => setForm({ ...form, income_account_id: e.target.value })}>
            {incomeAccounts.filter((a) => !/commission|incentive/i.test(a.name)).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </SearchSelect></label>
        <label className="block md:col-span-3"><span className="text-xs text-[var(--ink-2)]">Reason / notes</span>
          <input className="input-flat w-full mt-1" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="e.g. Advance returned, project cancelled" /></label>
      </div>
      {error && <div className="text-xs text-[var(--danger)]" role="alert">{error}</div>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn-primary" disabled={busy} data-testid="refund-submit">{busy ? "Recording..." : "Record refund"}</button>
      </div>
    </form>
  );
}

function CapitalTransfersForm({ banks, cards = [], onClose, onSaved }) {
  const [form, setForm] = useState({
    kind: "own_transfer",
    date: new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }),
    amount: "",
    bank_account_id: banks[0]?.id || "",
    to_account_id: "",
    party_account_id: "",
    party_outstanding: null,
    party_name: "",
    reference: "",
    notes: "",
    interest_amount: "",
    item_name: "",
    cost_amount: "",
    liability_account_id: "",
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [taxes, setTaxes] = useState([]);
  const needsParty = Boolean(PARTY_SIDE[form.kind]);
  const withInterest = form.kind === "repayment_paid" || form.kind === "repayment_received";
  const needsItem = form.kind === "investment_purchase" || form.kind === "asset_purchase";
  const isSale = form.kind === "investment_sale";
  const isTax = form.kind === "tax_payment";
  useEffect(() => {
    if (!isTax) return undefined;
    let alive = true;
    api.get("/accounts", { params: { include_balances: "true" } }).then(({ data }) => {
      if (alive) setTaxes((data || []).filter((a) => a.type === "liability" && TAX_NAMES.includes(a.name)));
    }).catch(() => alive && setTaxes([]));
    return () => { alive = false; };
  }, [isTax]);
  const saleGain = isSale && Number(form.amount) > 0 && Number(form.cost_amount) > 0
    ? Number(form.amount) - Number(form.cost_amount) : null;
  // Moving the studio's own money (e.g. Rs 50,000 of cash into SBI): the
  // amount leaves "From" and arrives in "To"; profit does not change.
  const isOwnTransfer = form.kind === "own_transfer";
  // A studio credit card can pay for a person (paid back later) or for the
  // owner personally; its bill is paid by moving money from a bank to the card.
  const cardCanPay = ["money_given", "owner_withdrawal", "asset_purchase"].includes(form.kind);
  const fromAccounts = cardCanPay ? [...banks, ...cards] : banks;
  const toAccounts = [...banks, ...cards].filter((account) => account.id !== form.bank_account_id);
  const fromName = fromAccounts.find((b) => b.id === form.bank_account_id)?.name;
  const toName = toAccounts.find((b) => b.id === form.to_account_id)?.name;
  const payingCard = isOwnTransfer && isCardAccount(cards.find((c) => c.id === form.to_account_id));

  useEffect(() => {
    if (!form.bank_account_id && banks[0]?.id) {
      setForm((current) => ({ ...current, bank_account_id: banks[0].id }));
    }
  }, [banks, form.bank_account_id]);

  const submit = async (event) => {
    event.preventDefault();
    const amount = Number(form.amount);
    if (!form.bank_account_id) return setError(isOwnTransfer ? "Select the account the money comes from." : "Select the cash or bank account used.");
    if (isOwnTransfer && !form.to_account_id) return setError("Select the account the money goes to.");
    if (isOwnTransfer && form.to_account_id === form.bank_account_id) return setError("Choose two different accounts.");
    if (!Number.isFinite(amount) || amount <= 0) return setError("Enter an amount greater than zero.");
    const isRepay = MUST_EXIST.has(form.kind);
    if (needsItem && form.item_name.trim().length < 2) return setError("Name what you bought (e.g. FD - SBI, Laptop).");
    if (isSale && !(Number(form.cost_amount) > 0)) return setError("Enter what the sold part originally cost.");
    if (isTax && !form.liability_account_id) return setError("Choose the tax you are paying.");
    if (needsParty && isRepay && !form.party_account_id) return setError("Choose from the list, so it reduces the existing balance.");
    if (needsParty && !form.party_account_id && form.party_name.trim().length < 2) return setError("Enter the person or party name.");
    if (needsParty && isRepay && form.party_outstanding != null
        && (isSale ? Number(form.cost_amount) : amount) > Number(form.party_outstanding) + 0.009) {
      return setError(`That is more than the ${formatINR(Number(form.party_outstanding))} still outstanding.`);
    }
    setBusy(true); setError("");
    try {
      await api.post("/accounting/non-operating", {
        ...form,
        amount,
        party_name: needsParty && !form.party_account_id ? form.party_name.trim() : null,
        party_account_id: needsParty && form.party_account_id ? form.party_account_id : null,
        party_outstanding: undefined,
        to_account_id: isOwnTransfer ? form.to_account_id : null,
        interest_amount: withInterest && Number(form.interest_amount) > 0 ? Number(form.interest_amount) : null,
        item_name: needsItem ? form.item_name.trim() : null,
        cost_amount: isSale ? Number(form.cost_amount) : null,
        liability_account_id: isTax ? form.liability_account_id : null,
        reference: form.reference.trim() || null,
        notes: form.notes.trim() || null,
      });
      toast.success(isOwnTransfer ? `Moved from ${fromName} to ${toName}` : "Transaction recorded in the correct ledgers");
      onSaved();
    } catch (err) {
      setError(err?.response?.data?.detail || "Could not record the transaction.");
    } finally { setBusy(false); }
  };

  return (
    <form onSubmit={submit} className="border-y border-[var(--line)] py-4 space-y-3" data-testid="capital-transfers-form">
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="overline">TRANSFERS, CAPITAL, INVESTMENTS &amp; PARTY MONEY</div>
          <div className="text-xs text-[var(--ink-2)] mt-1">Balance-sheet transactions that should not be recorded as income or expense.</div>
        </div>
        <button type="button" className="btn-icon" onClick={onClose} aria-label="Close capital and transfers form"><X size={14} /></button>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Transaction</span>
          <select aria-label="Transaction type" className="input-flat w-full mt-1" value={form.kind}
            onChange={(event) => setForm({ ...form, kind: event.target.value, party_account_id: "", party_name: "", party_outstanding: null,
              interest_amount: "", item_name: "", cost_amount: "", liability_account_id: "" })} data-testid="transfer-kind">
            {TRANSFER_GROUPS.map(([group, types]) => (
              <optgroup key={group} label={group}>
                {types.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </optgroup>
            ))}
          </select></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Date</span>
          <input required type="date" className="input-flat w-full mt-1" value={form.date}
            onChange={(event) => setForm({ ...form, date: event.target.value })} /></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">{withInterest ? "Principal amount" : isSale ? "Amount received from the sale" : "Amount"}</span>
          <input placeholder="0.00" required type="number" min="0.01" step="0.01" className="input-flat w-full mt-1" value={form.amount}
            onChange={(event) => setForm({ ...form, amount: event.target.value })} data-testid="transfer-amount" /></label>
        <label className="block"><span className="text-xs text-[var(--ink-2)]">{isOwnTransfer ? "From (money leaves)" : "Cash / Bank"}</span>
          <SearchSelect required className="input-flat w-full mt-1" value={form.bank_account_id} aria-label={isOwnTransfer ? "From account" : "Cash or bank account"}
            onChange={(event) => setForm({ ...form, bank_account_id: event.target.value })} data-testid="transfer-from">
            <option value="">Select cash or bank</option>
            {fromAccounts.map((account) => <option key={account.id} value={account.id}>{account.name}{isCardAccount(account) ? " (credit card)" : ""}</option>)}
          </SearchSelect></label>
        {isOwnTransfer && <label className="block"><span className="text-xs text-[var(--ink-2)]">To (money arrives)</span>
          <SearchSelect required className="input-flat w-full mt-1" value={form.to_account_id} aria-label="To account"
            onChange={(event) => setForm({ ...form, to_account_id: event.target.value })} data-testid="transfer-to">
            <option value="">Select cash or bank</option>
            {toAccounts.map((account) => <option key={account.id} value={account.id}>{account.name}{isCardAccount(account) ? " (pay credit card bill)" : ""}</option>)}
          </SearchSelect></label>}
        {needsParty && <div className="block"><span className="text-xs text-[var(--ink-2)]">Person / party</span>
          <PartyPicker kind={form.kind} value={{ account_id: form.party_account_id, name: form.party_name }}
            onChange={(v) => setForm((f) => ({ ...f, party_account_id: v.account_id, party_name: v.name, party_outstanding: v.outstanding }))} /></div>}
        {withInterest && <label className="block"><span className="text-xs text-[var(--ink-2)]">Interest (optional)</span>
          <input type="number" min="0" step="0.01" className="input-flat w-full mt-1" value={form.interest_amount}
            onChange={(event) => setForm({ ...form, interest_amount: event.target.value })} data-testid="transfer-interest"
            placeholder="0" /></label>}
        {needsItem && <label className="block"><span className="text-xs text-[var(--ink-2)]">{form.kind === "asset_purchase" ? "Asset" : "Investment"}</span>
          <input className="input-flat w-full mt-1" value={form.item_name} data-testid="transfer-item"
            onChange={(event) => setForm({ ...form, item_name: event.target.value })}
            placeholder={form.kind === "asset_purchase" ? "e.g. Laptop - Dell" : "e.g. FD - SBI"} /></label>}
        {isSale && <label className="block"><span className="text-xs text-[var(--ink-2)]">What the sold part cost</span>
          <input placeholder="0.00" type="number" min="0.01" step="0.01" className="input-flat w-full mt-1" value={form.cost_amount}
            onChange={(event) => setForm({ ...form, cost_amount: event.target.value })} data-testid="transfer-cost" /></label>}
        {isTax && <label className="block"><span className="text-xs text-[var(--ink-2)]">Tax being paid</span>
          <select className="input-flat w-full mt-1" value={form.liability_account_id} data-testid="transfer-tax"
            onChange={(event) => setForm({ ...form, liability_account_id: event.target.value })}>
            <option value="">{taxes.length ? "Choose" : "Nothing payable yet"}</option>
            {taxes.map((t) => <option key={t.id} value={t.id}>{t.name} · {formatINR(Number(t.current_balance || 0))} payable</option>)}
          </select></label>}
        <label className="block"><span className="text-xs text-[var(--ink-2)]">Reference</span>
          <input className="input-flat w-full mt-1" value={form.reference}
            onChange={(event) => setForm({ ...form, reference: event.target.value })} placeholder="Optional" /></label>
        <label className="block md:col-span-3"><span className="text-xs text-[var(--ink-2)]">Notes</span>
          <input className="input-flat w-full mt-1" value={form.notes}
            onChange={(event) => setForm({ ...form, notes: event.target.value })} placeholder="Optional details" /></label>
      </div>
      {TRANSFER_HELP[form.kind] && (
        <p className="text-xs text-[var(--ink-2)]" data-testid="transfer-help">
          {TRANSFER_HELP[form.kind]}
          {withInterest && Number(form.interest_amount) > 0 && Number(form.amount) > 0
            ? ` Total paid: ${formatINR(Number(form.amount) + Number(form.interest_amount))}.` : ""}
          {saleGain != null ? ` ${saleGain >= 0 ? "Gain" : "Loss"} on this sale: ${formatINR(Math.abs(saleGain))}.` : ""}
        </p>
      )}
      {isOwnTransfer && (
        <p className="text-xs text-[var(--ink-2)]" data-testid="transfer-explain">
          {fromName && toName && Number(form.amount) > 0
            ? `${fromName} goes down and ${toName} goes up by ${formatINR(Number(form.amount))}. Profit does not change.`
            : "Example: depositing Rs 50,000 cash into SBI takes Rs 50,000 out of Cash and adds it to SBI. Profit does not change."}
        </p>
      )}
      {error && <div className="text-xs text-[var(--danger)]" role="alert">{error}</div>}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
        <button className="btn-primary" disabled={busy} data-testid="transfer-submit">
          <ArrowsLeftRight size={14} /> {busy ? "Recording..." : "Record transaction"}
        </button>
      </div>
    </form>
  );
}

// ================================================================
function CommissionsDashboard({ data, onDownload }) {
  if (!data) return <div className="overline">LOADING COMMISSIONS…</div>;
  const t = data.totals;
  return (
    <div className="space-y-4" data-testid="commissions-dashboard-tab">
      <div className="flex items-center justify-between">
        <div>
          <div className="overline">VENDOR COMMISSION INCOME</div>
          <div className="text-xs text-[var(--ink-2)] mt-0.5">Earned = expected from vendor bills · Received = cash posted to income · Unallocated = receipt not matched to a bill</div>
        </div>
        <button className="btn-ghost text-xs" onClick={() => onDownload("/commissions/report.csv", "commissions.csv")} data-testid="dl-cm-csv">
          <DownloadSimple size={12} /> CSV
        </button>
      </div>
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <KPI label="Total earned" value={CURRENCY(t.total_earned)} Icon={Coins} tint="#8B7F6A" />
        <KPI label="Received" value={CURRENCY(t.total_received)} Icon={TrendUp} tint="#1D633E" />
        <KPI label="Pending" value={CURRENCY(t.pending)} Icon={TrendDown} tint={t.pending > 0 ? "#B22B22" : "#5C5C5C"} />
        <KPI label="Unallocated" value={CURRENCY(t.unallocated_received)} Icon={WarningCircle} tint={t.unallocated_received > 0 ? "#7A4E1A" : "#5C5C5C"} />
        <KPI label="This month" value={CURRENCY(t.this_month)} Icon={ChartLine} tint="#7A4E1A" />
      </div>

      <div className="card-flat" data-testid="commissions-vendor-table">
        <div className="overline mb-3">BY VENDOR · EARNED / RECEIVED / PENDING</div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-[10px] font-mono uppercase text-[var(--ink-3)]">
              <tr>
                <th className="p-2 text-left">Vendor</th>
                <th className="p-2 text-right">Earned</th>
                <th className="p-2 text-right">Received</th>
                <th className="p-2 text-right">Pending</th>
              </tr>
            </thead>
            <tbody>
              {(data.top_vendors || []).map((v) => {
                const pending = Math.max(0, (v.earned || 0) - (v.received || 0));
                return (
                  <tr key={v.vendor_id} className="border-t border-[var(--line-soft)] hover:bg-[var(--surface-2)]">
                    <td className="p-2">
                      <a href={`/vendors/${v.vendor_id}`} className="font-semibold hover:text-[var(--accent-strong)]">{v.vendor_name}</a>
                    </td>
                    <td className="p-2 text-right font-mono">{CURRENCY(v.earned)}</td>
                    <td className="p-2 text-right font-mono text-[var(--success)]">{CURRENCY(v.received)}</td>
                    <td className={`p-2 text-right font-mono font-semibold ${pending > 0 ? "text-[var(--danger)]" : "text-[var(--ink-2)]"}`}>{CURRENCY(pending)}</td>
                  </tr>
                );
              })}
              {(data.top_vendors || []).length === 0 && (
                <tr><td colSpan={4} className="p-6 text-center text-[var(--ink-3)]">No vendor incentive data yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card-flat">
        <div className="overline mb-3">BY PROJECT</div>
        {(data.by_project || []).length === 0 && <div className="text-sm text-[var(--ink-3)]">No project-linked vendor incentive yet.</div>}
        {(data.by_project || []).slice(0, 10).map((p) => (
          <div key={p.project_id} className="flex justify-between items-center border-b border-[var(--hover)] py-2 text-sm">
            <a href={`/projects/${p.project_id}`} className="font-semibold hover:text-[var(--accent-strong)]">{p.project_name}</a>
            <div className="flex gap-4 font-mono">
              <span className="text-[var(--ink-2)]">Received: {CURRENCY(p.received)}</span>
              <span className="font-bold">Earned: {CURRENCY(p.earned)}</span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ================================================================
function BalanceSheetView({ bs, onDownload, periodQs }) {
  if (!bs) return <div className="overline">LOADING BALANCE SHEET…</div>;
  const Section = ({ title, rows, total, extraRow }) => (
    <div className="card-flat">
      <div className="overline mb-3">{title}</div>
      <div className="overflow-x-auto"><table className="w-full text-sm">
        <tbody>
          {rows.length === 0 && <tr><td className="text-[var(--ink-3)] py-2">No entries.</td></tr>}
          {rows.map((r) => (
            <tr key={r.account_id} className="border-b border-[var(--hover)]">
              <td className="py-1.5">{r.name}</td>
              <td className="py-1.5 text-right font-mono">{CURRENCY(r.balance)}</td>
            </tr>
          ))}
          {extraRow}
        </tbody>
        <tfoot>
          <tr className="border-t-2 border-[var(--ink)]">
            <td className="py-2 overline">TOTAL</td>
            <td className="py-2 text-right font-mono font-bold text-lg">{CURRENCY(total)}</td>
          </tr>
        </tfoot>
      </table></div>
    </div>
  );
  return (
    <div className="space-y-4" data-testid="balance-sheet-tab">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <div className="overline">AS ON {bs.as_of ? formatDate(bs.as_of) : "TODAY"} · {bs.balanced ? "BALANCED ✓" : "DOES NOT BALANCE"}</div>
          <div className="text-xs text-[var(--ink-2)] mt-0.5">What the studio owns (assets), what it owes (liabilities), and the owner&apos;s share (equity). Both sides should always be equal.</div>
        </div>
        <button className="btn-ghost text-xs" onClick={() => onDownload(`/accounting/reports/balance-sheet.csv${periodQs}`, "balance-sheet.csv")} data-testid="dl-bs-csv">
          <DownloadSimple size={12} /> CSV
        </button>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Section title="Assets" rows={bs.assets.rows} total={bs.assets.total} />
        <div className="space-y-4">
          <Section title="Liabilities" rows={bs.liabilities.rows} total={bs.liabilities.total} />
          <Section
            title="Equity"
            rows={bs.equity.rows}
            total={bs.equity.total_with_net_income}
            extraRow={
              <tr className="border-b border-[var(--hover)] italic text-[var(--ink-2)]">
                <td className="py-1.5">Profit for the period</td>
                <td className="py-1.5 text-right font-mono">{CURRENCY(bs.equity.net_income)}</td>
              </tr>
            }
          />
        </div>
      </div>
      <div className={`p-4 border text-sm ${bs.balanced ? "border-[var(--success)] bg-[var(--success-soft)] text-[var(--success)]" : "border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)]"}`}>
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div>
            <span className="overline">RECONCILIATION</span> · Assets {CURRENCY(bs.total_assets)} = Liabilities + Equity {CURRENCY(bs.total_liabilities_and_equity)}
            {!bs.balanced && (
              <span className="ml-2 font-mono" data-testid="bs-delta">
                · Δ {CURRENCY(bs.delta)}
              </span>
            )}
          </div>
        </div>
        {Array.isArray(bs.unbalanced_journal_entries) && bs.unbalanced_journal_entries.length > 0 && (
          <details className="mt-3">
            <summary className="cursor-pointer overline">
              {bs.unbalanced_journal_entries.length} UNBALANCED JOURNAL ENTRIES
            </summary>
            <div className="overflow-x-auto"><table className="w-full text-xs mt-2">
              <thead className="text-[var(--ink-2)] border-b border-[var(--line-soft)]">
                <tr><th className="text-left py-1">Date</th><th className="text-left py-1">Narration</th><th className="text-right py-1">Δ</th></tr>
              </thead>
              <tbody>
                {bs.unbalanced_journal_entries.slice(0, 10).map((e) => (
                  <tr key={e.id} className="border-b border-[var(--hover)]">
                    <td className="py-1">{formatDate(e.date)}</td>
                    <td className="py-1">{e.narration}</td>
                    <td className="py-1 text-right font-mono">{CURRENCY(e.diff)}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          </details>
        )}
      </div>
    </div>
  );
}

// ================================================================
function CashFlowView({ cf, onDownload, periodQs }) {
  if (!cf) return <div className="overline">LOADING CASH FLOW…</div>;
  const Row = ({ label, value, tint }) => (
    <div className="flex justify-between border-b border-[var(--hover)] py-1.5 text-sm">
      <span className="text-[var(--ink-2)] capitalize">{label.replace(/_/g, " ")}</span>
      <span className={`font-mono ${tint || ""}`}>{CURRENCY(value)}</span>
    </div>
  );
  return (
    <div className="space-y-4" data-testid="cashflow-tab">
      <div className="flex items-center justify-between">
        <div className="overline">
          {cf.from ? `${formatDate(cf.from)} to ${cf.to ? formatDate(cf.to) : "today"}` : "ALL TIME"}
        </div>
        <button className="btn-ghost text-xs" onClick={() => onDownload(`/accounting/reports/cash-flow.csv${periodQs}`, "cash-flow.csv")} data-testid="dl-cf-csv">
          <DownloadSimple size={12} /> CSV
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        <KPI label="Opening balance" value={CURRENCY(cf.opening_balance)} Icon={Wallet} tint="#5C5C5C" />
        <KPI label="Inflows" value={CURRENCY(cf.total_inflow)} Icon={TrendUp} tint="#1D633E" />
        <KPI label="Outflows" value={CURRENCY(cf.total_outflow)} Icon={TrendDown} tint="#B22B22" />
        <KPI label="Closing balance" value={CURRENCY(cf.closing_balance)} Icon={Wallet} tint={cf.closing_balance >= 0 ? "#8B7F6A" : "#B22B22"} />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="card-flat">
          <div className="overline mb-3">INFLOWS</div>
          {Object.entries(cf.inflows).map(([k, v]) => (
            <Row key={k} label={k} value={v} tint="text-[var(--success)]" />
          ))}
          <div className="flex justify-between pt-3 mt-2 border-t-2 border-[var(--ink)]">
            <span className="overline">TOTAL</span>
            <span className="font-mono font-bold">{CURRENCY(cf.total_inflow)}</span>
          </div>
        </div>
        <div className="card-flat">
          <div className="overline mb-3">OUTFLOWS</div>
          {Object.entries(cf.outflows).map(([k, v]) => (
            <Row key={k} label={k} value={v} tint="text-[var(--danger)]" />
          ))}
          <div className="flex justify-between pt-3 mt-2 border-t-2 border-[var(--ink)]">
            <span className="overline">TOTAL</span>
            <span className="font-mono font-bold">{CURRENCY(cf.total_outflow)}</span>
          </div>
        </div>
      </div>

      {cf.activities && (
        <div className="border border-[var(--line)] bg-white overflow-x-auto rounded-md">
          <div className="px-3 pt-3 text-xs text-[var(--ink-2)]">
            Operating: day-to-day work (fees, salaries, rent, vendors). Investing: buying or selling equipment and other assets. Financing: loans, capital put in and owner withdrawals.
          </div>
          <table className="w-full min-w-[680px] text-sm">
            <thead className="bg-[var(--surface-2)] border-b border-[var(--line)]">
              <tr><th className="p-3 text-left overline">ACTIVITY</th><th className="p-3 text-left overline">DETAIL</th><th className="p-3 text-right overline">INFLOW</th><th className="p-3 text-right overline">OUTFLOW</th><th className="p-3 text-right overline">NET</th></tr>
            </thead>
            <tbody>
              {Object.entries(cf.activities).flatMap(([activity, detail]) => (
                detail.lines?.length ? detail.lines.map((line, index) => (
                  <tr key={`${activity}-${line.label}`} className="border-b border-[var(--line-soft)]">
                    <td className="p-3 font-semibold capitalize">{index === 0 ? activity : ""}</td>
                    <td className="p-3 text-[var(--ink-2)]">{line.label}</td>
                    <td className="p-3 text-right font-mono text-[var(--success)]">{line.inflow ? CURRENCY(line.inflow) : "-"}</td>
                    <td className="p-3 text-right font-mono text-[var(--danger)]">{line.outflow ? CURRENCY(line.outflow) : "-"}</td>
                    <td className="p-3 text-right font-mono font-semibold">{CURRENCY(line.net)}</td>
                  </tr>
                )) : [
                  <tr key={`${activity}-empty`} className="border-b border-[var(--line-soft)]">
                    <td className="p-3 font-semibold capitalize">{activity}</td><td className="p-3 text-[var(--ink-3)]">No movement</td><td className="p-3" colSpan="3" />
                  </tr>,
                ]
              ))}
            </tbody>
          </table>
        </div>
      )}

      {Array.isArray(cf.cash_accounts) && cf.cash_accounts.length > 0 && (
        <div className="border border-[var(--line)] bg-white overflow-x-auto rounded-md">
          <div className="p-3 border-b border-[var(--line)] overline">CASH & BANK RECONCILIATION</div>
          <table className="w-full min-w-[620px] text-sm">
            <thead className="bg-[var(--surface-2)] border-b border-[var(--line)]"><tr><th className="p-3 text-left overline">ACCOUNT</th><th className="p-3 text-right overline">OPENING</th><th className="p-3 text-right overline">INFLOW</th><th className="p-3 text-right overline">OUTFLOW</th><th className="p-3 text-right overline">CLOSING</th></tr></thead>
            <tbody>{cf.cash_accounts.map((account) => (
              <tr key={account.account_id} className="border-b border-[var(--line-soft)]"><td className="p-3 font-semibold">{account.name}</td><td className="p-3 text-right font-mono">{CURRENCY(account.opening_balance)}</td><td className="p-3 text-right font-mono text-[var(--success)]">{CURRENCY(account.inflow)}</td><td className="p-3 text-right font-mono text-[var(--danger)]">{CURRENCY(account.outflow)}</td><td className="p-3 text-right font-mono font-semibold">{CURRENCY(account.closing_balance)}</td></tr>
            ))}</tbody>
          </table>
        </div>
      )}

      <div className={`p-4 border text-sm ${cf.net_change >= 0 ? "border-[var(--success)] bg-[var(--success-soft)] text-[var(--success)]" : "border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)]"}`}>
        <span className="overline">NET CHANGE FOR PERIOD</span>
        <span className="ml-3 font-mono font-bold text-lg">{CURRENCY(cf.net_change)}</span>
      </div>
    </div>
  );
}

// ================================================================
function Dashboard({ d, onRefresh, onOpenCollections, canPlan, canSetOpening }) {
  const k = d.kpis;
  const [planning, setPlanning] = useState(false);
  const unplanned = k.unplanned_invoices || { count: 0, amount: 0 };
  const moneyAccounts = k.cash_bank_by_account || [];
  // A new studio sees ₹0 everywhere until the bank's balance is entered once.
  const noBalancesYet = moneyAccounts.length > 0 && moneyAccounts.every((b) => !b.balance)
    && (d.recent_transactions || []).length === 0;

  const addOpening = async () => {
    const bank = moneyAccounts.find((b) => /bank/i.test(b.name)) || moneyAccounts[0];
    const values = await askForm({
      title: "Add an opening balance",
      body: "Money already in the account before you started recording it here, for example the balance on your bank statement. It can be reversed from the account's ledger.",
      fields: [
        { name: "account_id", label: "Account", required: true, defaultValue: bank?.account_id || "",
          options: moneyAccounts.map((b) => ({ value: b.account_id, label: b.name })) },
        { name: "amount", label: "Amount (₹)", type: "number", required: true, placeholder: "e.g. 250000" },
        { name: "date", label: "As on date (optional)", type: "date" },
        { name: "note", label: "Note (optional)", placeholder: "e.g. balance per bank statement" },
      ],
      confirmLabel: "Add opening balance",
    });
    if (!values) return;
    try {
      await api.post(`/accounts/${values.account_id}/opening-adjustment`, {
        amount: Number(values.amount), date: values.date || null, note: values.note || null,
      });
      toast.success("Opening balance added");
      onRefresh();
    } catch (e) {
      toast.error(errText(e, "Could not add the opening balance"));
    }
  };

  const planSentInvoices = async () => {
    const many = unplanned.count === 1 ? "this invoice" : `these ${unplanned.count} invoices`;
    if (!await confirmAction({
      title: `Add ${many} to Collections Due?`,
      body: `${CURRENCY(unplanned.amount)} you expect from clients, each with the invoice's own due date. Nothing is posted to the accounts until you record the payment, and no reminder is set; add one on the row if you want it.`,
      confirmLabel: "Add to Collections Due",
    })) return;
    setPlanning(true);
    try {
      const { data } = await api.post("/accounting/receivables/from-sent-invoices");
      if (data.added) toast.success(`${data.added} invoice${data.added === 1 ? "" : "s"} added to Collections Due (${CURRENCY(data.amount)})`);
      else toast.info("Nothing to add: those invoices are already in Collections Due");
      if (data.busy) toast.info("Some invoices were being updated by someone else. Try again in a moment.");
      onRefresh();
    } catch (e) {
      toast.error(errText(e, "Could not add the invoices to Collections Due"));
    } finally {
      setPlanning(false);
    }
  };

  return (
    <div className="space-y-6" data-testid="dashboard-tab">
      {noBalancesYet && (
        <div className="border border-[var(--line)] rounded-md bg-[var(--surface-2)] px-4 py-3 text-sm flex items-center justify-between gap-3 flex-wrap" data-testid="opening-balance-hint">
          <span>Cash & Bank shows ₹0 because no balance has been entered yet. Add the balance from your bank statement once, and everything after that adds up on its own.</span>
          {canSetOpening && <button type="button" className="btn-ghost text-xs" onClick={addOpening} data-testid="add-opening-balance">Add opening balance</button>}
        </div>
      )}
      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <KPI label="Total Cash & Bank Balance" hint="All cash and bank balances, including funds held for others" value={CURRENCY(k.cash_bank)} Icon={Wallet} tint="#8B7F6A" testid="kpi-cash" />
        <KPI label="Profit this month" hint="Income minus expenses recorded this month" value={CURRENCY(k.profit_month)} Icon={ChartLine} tint={k.profit_month >= 0 ? "#1D633E" : "#B22B22"} testid="kpi-profit" />
        <KPI label="Still to collect" hint="Everything open in Collections Due" value={CURRENCY(k.outstanding)} Icon={TrendDown} tint="#A86400" testid="kpi-outstanding" onClick={() => onOpenCollections && onOpenCollections()} />
        <KPI label="Overdue" hint="Past its due date and not yet received" value={CURRENCY(k.overdue)} Icon={TrendDown} tint="#B22B22" testid="kpi-overdue" onClick={() => onOpenCollections && onOpenCollections()} />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <SubKPI label="Income this month" value={CURRENCY(k.income_month)} tint="#1D633E" sub="Fees and other money earned" />
        <SubKPI label="Expenses this month" value={CURRENCY(k.expense_month)} tint="#B22B22" sub="Everything spent, salaries included" />
        {k.salary_period ? (
          <SubKPI label={`Salary · ${k.salary_period.label}`} value={CURRENCY(k.salary_period.total)} tint="#2B5299"
            sub={`${k.salary_period.count} ${k.salary_period.count === 1 ? "person" : "people"} paid`} testid="kpi-salary-period" />
        ) : (
          <SubKPI label="Salaries this month" value={CURRENCY(k.salary_month)} tint="#2B5299" sub="Already counted in expenses" />
        )}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="card-flat">
          <div className="flex items-center justify-between mb-3">
            <div className="overline">CASH & BANK ACCOUNTS</div>
            <button onClick={onRefresh} className="btn-ghost text-xs"><ArrowsClockwise size={12} /> Refresh</button>
          </div>
          {k.available_business_funds != null && (
            <div className="space-y-3 mb-4" data-testid="cash-ownership">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                {[
                  ["Own Business Cash in Hand", k.own_cash_in_hand ?? k.available_business_funds,
                    k.own_cash_in_hand != null ? "Cash after reserve" : "Available Business Funds"],
                  ["Third-Party Money Held", k.outstanding_third_party_funds, "Outstanding for others"],
                  ["Total Cash & Bank Balance", k.total_cash_bank_balance, "All cash and bank accounts"],
                ].map(([label, value, hint]) => (
                  <div key={label} className="rounded-md border border-[var(--line)] bg-[var(--surface-2)] p-3">
                    <div className="text-xs text-[var(--ink-2)]">{label}</div>
                    <div className="font-mono font-semibold mt-1">{CURRENCY(value)}</div>
                    <div className="text-xs text-[var(--ink-2)] mt-1">{hint}</div>
                  </div>
                ))}
              </div>
              <div className="text-xs text-[var(--ink-2)]">
                Available Business Funds (cash and banks) = {CURRENCY(k.available_business_funds)}.
                {k.cash_in_hand_reserved != null && (
                  <> Cash in hand is shown after reserving third-party funds from cash first for display.
                    Gross cash: {CURRENCY(k.cash_in_hand_balance)}. Reserve from cash: {CURRENCY(k.cash_in_hand_reserved)}.</>
                )}
              </div>
              {k.custodial_reserve_outside_cash > 0 && (
                <div className="text-xs text-[var(--ink-2)]">
                  {CURRENCY(k.custodial_reserve_outside_cash)} of the reserve remains against bank balances or a cash shortfall.
                </div>
              )}
              {k.shortfall > 0 && (
                <div role="alert" className="rounded-md border border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)] p-3 text-sm">
                  Third-party funds shortfall of {CURRENCY(k.shortfall)}. Cash and bank balances are below the amount owed to others.
                </div>
              )}
              {k.negative_custodial_balance < 0 && (
                <div role="alert" className="text-sm text-[var(--danger)]">
                  A third-party ledger has a negative balance. Review the individual ledgers.
                </div>
              )}
              {(k.third_party_by_account || []).length > 0 && (
                <details className="text-sm">
                  <summary className="cursor-pointer">Third-party balances</summary>
                  {(k.third_party_by_account || []).map((a) => (
                    <div key={a.account_id} className="flex justify-between gap-2 py-1 border-b border-[var(--line-soft)]">
                      <span>{a.name}</span><span className="font-mono">{CURRENCY(a.balance)}</span>
                    </div>
                  ))}
                </details>
              )}
            </div>
          )}
          {k.cash_bank_by_account.map((b, i) => (
            <div key={b.account_id ?? i} className="flex items-center justify-between border-b border-[var(--line-soft)] py-2 text-sm" data-testid={`bank-${b.account_id}`}>
              <div className="flex items-center gap-2"><Bank size={14} className="text-[var(--accent-strong)]" />
                {b.account_id && b.account_id === k.single_positive_cash_account_id ? `${b.name} · own cash` : b.name}
                {b.account_id && b.account_id === k.single_positive_cash_account_id && (
                  <span className="text-xs text-[var(--ink-2)]">Gross {CURRENCY(b.balance)}</span>
                )}
              </div>
              <span className="font-mono font-semibold">
                {CURRENCY(b.account_id && b.account_id === k.single_positive_cash_account_id ? k.own_cash_in_hand : b.balance)}
              </span>
            </div>
          ))}
        </div>

        <div className="card-flat">
          <div className="overline mb-3">DUE TO COLLECT · next 30 days</div>
          {unplanned.count > 0 && (
            <div className="mb-3 text-xs border border-[var(--line)] rounded-md bg-[var(--surface-2)] px-3 py-2 flex items-center justify-between gap-3 flex-wrap" data-testid="unplanned-invoices">
              <span>
                {unplanned.count} sent invoice{unplanned.count === 1 ? " is" : "s are"} not in Collections Due yet ({CURRENCY(unplanned.amount)}), so {unplanned.count === 1 ? "it is" : "they are"} not followed up.
              </span>
              <span className="flex items-center gap-2 shrink-0">
                <a href="/invoices" className="underline text-[var(--ink-2)] hover:text-[var(--ink)]">Review</a>
                {canPlan && (
                  <button type="button" className="btn-primary text-xs" disabled={planning}
                    onClick={planSentInvoices} data-testid="plan-sent-invoices">
                    {planning ? "Adding…" : "Add to Collections Due"}
                  </button>
                )}
              </span>
            </div>
          )}
          {d.upcoming_payments.length === 0 && <div className="text-center py-6 text-sm text-[var(--ink-3)]">Nothing due in the next 30 days.</div>}
          {d.upcoming_payments.slice(0, 8).map((m, i) => (
            <div key={m.id ?? i} className="flex items-center justify-between gap-3 border-b border-[var(--line-soft)] py-2 text-sm">
              <div className="min-w-0">
                <div className="font-semibold truncate">{m.name}</div>
                <div className="text-xs text-[var(--ink-2)] truncate">
                  {m.project_name ? `${m.project_name} · ` : ""}due {formatDate(m.due_date)}
                </div>
              </div>
              <span className="font-mono font-semibold text-[var(--success)] shrink-0">{CURRENCY(m.outstanding ?? m.amount)}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="card-flat">
        <div className="overline mb-3">RECENT TRANSACTIONS</div>
        <div className="overflow-x-auto"><table className="w-full text-sm">
          <thead className="text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">
            <tr><th className="p-2 text-left">Date</th><th className="p-2 text-left">Narration</th><th className="p-2 text-left">Source</th><th className="p-2 text-right">Amount</th></tr>
          </thead>
          <tbody>
            {d.recent_transactions.map((t, i) => (
              <tr key={t.id ?? i} className="border-t border-[var(--line-soft)]" data-testid={`recent-${t.id}`}>
                <td className="p-2 font-mono text-xs">{formatDate(t.date)}</td>
                <td className="p-2">{t.narration}</td>
                <td className="p-2 text-xs text-[var(--ink-2)]">{sourceLabel(t.source)}</td>
                <td className="p-2 text-right font-mono font-semibold">{CURRENCY(t.total)}</td>
              </tr>
            ))}
            {d.recent_transactions.length === 0 && <tr><td colSpan={4} className="p-8 text-center text-[var(--ink-3)]">No transactions yet.</td></tr>}
          </tbody>
        </table></div>
      </div>
    </div>
  );
}

function KPI({ label, value, Icon, tint, testid, hint, onClick }) {
  const Tag = onClick ? "button" : "div";
  return (
    <Tag type={onClick ? "button" : undefined} onClick={onClick}
      className={`card-flat text-left w-full ${onClick ? "hover:border-[var(--accent-strong)] transition cursor-pointer" : ""}`} data-testid={testid}>
      <div className="flex items-center justify-between">
        <div className="overline">{label}</div>
        <Icon size={16} style={{ color: tint }} />
      </div>
      <div className="font-display font-bold text-3xl mt-2 tracking-tight" style={{ color: tint }}>{value}</div>
      {hint && <div className="text-[11px] text-[var(--ink-3)] mt-1">{hint}</div>}
    </Tag>
  );
}

function LoadFailed({ reason, onRetry }) {
  return (
    <div role="alert" className="border border-[var(--danger)] bg-[var(--danger-soft)] rounded-md px-4 py-3 text-sm flex items-center justify-between gap-3 flex-wrap" data-testid="load-failed">
      <span className="text-[var(--danger)]">
        Could not load this section, so nothing is shown rather than wrong figures. {reason || "Check your connection and try again."}
      </span>
      <button type="button" className="btn-ghost text-xs" onClick={onRetry} data-testid="load-retry">
        <ArrowsClockwise size={12} /> Try again
      </button>
    </div>
  );
}

function SubKPI({ label, value, tint, sub, testid }) {
  return (
    <div className="card-flat" data-testid={testid}>
      <div className="overline">{label}</div>
      <div className="font-display font-bold text-2xl mt-1" style={{ color: tint }}>{value}</div>
      {sub && <div className="text-xs text-[var(--ink-3)] mt-1">{sub}</div>}
    </div>
  );
}

function CollectionsDue({ banks, incomeAccounts, clients, projects, vendors, onSaved }) {
  // The income account the money will land in decides the form: the vendor
  // incentive account asks for a vendor; anything else asks for a client.
  const isIncentiveAccount = (id) => /incentive|commission/i.test(incomeAccounts.find((a) => a.id === id)?.name || "");
  const defaultIncomeId = (incomeAccounts.find((a) => /consult/i.test(a.name)) || incomeAccounts[0])?.id || "";
  const emptyPlan = {
    name: "", amount: "", due_date: "",
    vendor_id: "", client_id: "", project_id: "", recognition: "planned",
    income_account_id: defaultIncomeId, reference: "", reminder_date: "", reminder_time: "10:00",
    remind_before_days: "0", repeat_every: "none", notes: "",
  };
  const [data, setData] = useState(null);
  const [startReminder, reminderModal] = useReminderFlow();
  const [filter, setFilter] = useState("active");
  const [category, setCategory] = useState("all");
  const [age, setAge] = useState(null);       // receivable aging bucket filter
  const [query, setQuery] = useState("");
  const [collecting, setCollecting] = useState(null);
  const [saving, setSaving] = useState(false);
  const [showPlan, setShowPlan] = useState(false);
  const [editingRow, setEditingRow] = useState(null);
  const [entriesFor, setEntriesFor] = useState(null);
  const navigate = useNavigate();
  const [plan, setPlan] = useState(emptyPlan);
  const [receipt, setReceipt] = useState({
    date: new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }),
    amount: "",
    bank_account_id: "", income_account_id: "", payment_method: "bank_transfer",
    reference: "", notes: "",
    request_key: "",
    tds_amount: "",
  });

  const load = () => api.get("/accounting/receivables")
      .then(({ data: result }) => setData(result))
      .catch((error) => toast.error(error?.response?.data?.detail || "Could not load collections"));
  useEffect(() => { load(); }, []);

  const openReceipt = (row) => {
    setCollecting(row);
    setReceipt((current) => ({
      ...current,
      bank_account_id: current.bank_account_id || banks[0]?.id || "",
      // The method must match the account shown (Cash -> cash), or the save is refused.
      payment_method: methodForAccount(banks.find((b) => b.id === (current.bank_account_id || banks[0]?.id))),
      income_account_id: row.income_account_id || current.income_account_id || incomeAccounts[0]?.id || "",
      amount: row.outstanding,
      tds_amount: "",
      request_key: crypto.randomUUID(),
      notes: `Collection · ${row.name || row.project_name || row.vendor_name}`,
    }));
  };

  const saveReceipt = async (event) => {
    event.preventDefault();
    if (!collecting || saving) return;
    setSaving(true);
    try {
      const { request_key, ...receiptPayload } = receipt;
      if (Number(receipt.amount) + Number(receipt.tds_amount || 0) > Number(collecting.outstanding) + 0.009) {
        toast.error(`Cash + TDS is more than the ${CURRENCY(collecting.outstanding)} pending.`);
        setSaving(false);
        return;
      }
      await api.post("/accounting/collections/receive", {
        ...receiptPayload, amount: Number(receipt.amount),
        tds_amount: Number(receipt.tds_amount) > 0 ? Number(receipt.tds_amount) : null,
        source_type: collecting.source_type,
        source_id: collecting.id,
      }, { headers: { "Idempotency-Key": request_key } });
      toast.success("Collection receipt recorded");
      setCollecting(null);
      await load();
      onSaved?.();
    } catch (error) {
      toast.error(error?.response?.data?.detail || "Could not record receipt");
    } finally {
      setSaving(false);
    }
  };

  const savePlan = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      const common = {
        amount: Number(plan.amount), due_date: plan.due_date || undefined,
        project_id: plan.project_id || undefined, reference: plan.reference || undefined,
        reminder_date: plan.reminder_date || undefined, notes: plan.notes || undefined,
        reminder_time: plan.reminder_date ? (plan.reminder_time || "10:00") : undefined,
        remind_before_days: plan.reminder_date ? Number(plan.remind_before_days || 0) : undefined,
        repeat_every: plan.reminder_date ? (plan.repeat_every || "none") : undefined,
      };
      const incentive = editingRow ? editingRow.source_type === "vendor_commission" : isIncentiveAccount(plan.income_account_id);
      if (incentive) {
        const path = `/vendors/${plan.vendor_id}/commissions${editingRow ? `/${editingRow.id}` : ""}`;
        await api[editingRow ? "patch" : "post"](path, {
          ...common, recognition: plan.recognition,
        });
      } else {
        const path = `/accounting/receivables${editingRow ? `/${editingRow.id}` : ""}`;
        const accountName = incomeAccounts.find((a) => a.id === plan.income_account_id)?.name;
        const party = clients.find((c) => c.id === plan.client_id)?.name || vendors.find((v) => v.id === plan.vendor_id)?.name;
        await api[editingRow ? "patch" : "post"](path, {
          ...common, name: plan.name || [accountName, party].filter(Boolean).join(" · ") || "Expected collection",
          client_id: plan.client_id || undefined,
          vendor_id: plan.vendor_id || undefined,
          income_account_id: plan.income_account_id || undefined,
        });
      }
      toast.success(plan.reminder_date
        ? "Saved. The reminder is on the calendar and in Payment Reminders. Nothing posted to accounts."
        : "Saved to Collections Due. Nothing posted to accounts.");
      setShowPlan(false);
      setEditingRow(null);
      setPlan(emptyPlan);
      await load();
    } catch (error) {
      toast.error(error?.response?.data?.detail || "Could not add collection reminder");
    } finally { setSaving(false); }
  };

  const editPlan = (row) => {
    setEditingRow(row);
    setPlan({
      name: row.source_type === "vendor_commission" ? "" : (row.name || ""), amount: row.amount,
      due_date: row.due_date || "", vendor_id: row.vendor_id || "",
      client_id: row.client_id || "", project_id: row.project_id || "",
      recognition: row.recognition === "earned" ? "earned" : "planned",
      income_account_id: row.source_type === "vendor_commission"
        ? (incomeAccounts.find((a) => /incentive|commission/i.test(a.name))?.id || "")
        : (row.income_account_id || defaultIncomeId),
      reference: row.reference || "", reminder_date: row.reminder_date || "",
      reminder_time: row.reminder_time || "10:00", remind_before_days: String(row.remind_before_days || 0),
      repeat_every: row.repeat_every || "none", notes: row.notes || "",
    });
    setShowPlan(true);
  };

  const cancelPlan = async (row) => {
    if (!await confirmAction("Cancel this expected collection? No accounting entry will be deleted.")) return;
    try {
      const path = row.source_type === "vendor_commission"
        ? `/vendors/${row.vendor_id}/commissions/${row.id}`
        : `/accounting/receivables/${row.id}`;
      await api.delete(path);
      toast.success("Expected collection cancelled");
      await load();
    } catch (error) { toast.error(error?.response?.data?.detail || "Could not cancel collection"); }
  };

  if (!data) return <div className="overline">LOADING COLLECTIONS…</div>;
  const term = query.trim().toLowerCase();
  // Active queue = anything with money still to collect. Fully received items
  // move to Received history instead of lingering in the queue at Rs. 0.
  const CATEGORY_OF = { invoice: "client", milestone: "client", vendor_commission: "vendor_commission",
                        other_receivable: "other_receivable" };
  const inCategory = (row) => category === "all" || CATEGORY_OF[row.source_type] === category;
  const matchesFilter = (row, id) => {
    if (id === "active") return row.status !== "received" && row.outstanding > 0;
    if (id === "history") return row.received_amount > 0;
    return row.bucket === id && row.status !== "received";
  };
  const isHistory = filter === "history";
  // Receivable aging: how long money has been overdue (India business date).
  const todayIso = dateForInput(new Date());
  const ageOf = (row) => {
    if (!row.due_date) return "none";
    const days = Math.round((Date.parse(todayIso) - Date.parse(row.due_date)) / 86400e3);
    return days <= 0 ? "current" : days <= 30 ? "d30" : days <= 60 ? "d60" : days <= 90 ? "d90" : "d90p";
  };
  const AGES = [["current", "Not yet due"], ["d30", "1–30 days late"], ["d60", "31–60"], ["d90", "61–90"], ["d90p", "Over 90"], ["none", "No due date"]];
  const open = (data.rows || []).filter((row) => row.status !== "received" && row.outstanding > 0 && inCategory(row));
  const aging = AGES.map(([id, label]) => {
    const inBucket = open.filter((row) => ageOf(row) === id);
    return { id, label, count: inBucket.length, amount: inBucket.reduce((sum, row) => sum + Number(row.outstanding || 0), 0) };
  });
  const rows = (data.rows || []).filter((row) => {
    if (!matchesFilter(row, filter) || !inCategory(row)) return false;
    if (age && !isHistory && ageOf(row) !== age) return false;
    if (!term) return true;
    return `${row.project_name || ""} ${row.client_name || ""} ${row.vendor_name || ""} ${row.name || ""} ${row.reference || ""} ${row.source_type || ""}`
      .toLowerCase().includes(term);
  });
  const countFor = (id) => (data.rows || []).filter((row) => matchesFilter(row, id) && inCategory(row)).length;
  const filters = [
    ["active", "Active"],
    ["overdue", "Overdue"],
    ["due_today", "Due today"],
    ["upcoming", "Upcoming"],
    ["partially_received", "Partially received"],
    ["later", "Later"],
    ["no_due_date", "No due date"],
    ["history", "Received history"],
  ];
  const categories = [
    ["all", "All money in"], ["client", "Client payments"],
    ["vendor_commission", "Vendor incentive"], ["other_receivable", "Other receivables"],
  ];

  return (
    <div className="space-y-4" data-testid="collections-due-tab">
      <MoneyInTabs />
      {reminderModal}
      <div className="flex items-center justify-between gap-3 flex-wrap lg:flex-nowrap">
        <div className="min-w-0">
          <div className="overline">MONEY IN / COLLECTIONS DUE</div>
          <div className="text-xs text-[var(--ink-2)] mt-1">Invoices, project milestones, vendor incentives and other receivables · as of {formatDate(data.as_of)}</div>
        </div>
        <div className="flex gap-2 w-full lg:w-auto">
          <input className="input-flat flex-1 lg:w-[300px]" value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search person, project, invoice or reference"
            data-testid="collections-search" />
          <button type="button" className="btn-primary" onClick={() => {
            setShowPlan(!showPlan); setEditingRow(null); setPlan(emptyPlan);
          }}>
            {showPlan ? <><X size={13} /> Cancel</> : <><Plus size={13} /> {"Add expected collection"}</>}
          </button>
        </div>
      </div>

      {showPlan && createPortal(
        // Owner, 2026-12-01: the form opens as a popup over the page, so the
        // row you pressed Edit on is not left behind out of view.
        <div className="fixed inset-0 z-[60] flex items-start justify-center bg-black/30 p-4 overflow-y-auto"
          onMouseDown={(e) => { if (e.target === e.currentTarget) { setShowPlan(false); setEditingRow(null); setPlan(emptyPlan); } }}
          onKeyDown={(e) => { if (e.key === "Escape") { setShowPlan(false); setEditingRow(null); setPlan(emptyPlan); } }}
          data-testid="collection-plan-popup">
        <form onSubmit={savePlan} className="card-flat space-y-3 w-full max-w-2xl my-8 bg-[var(--surface)] shadow-xl" data-testid="collection-plan-form">
          <div className="overline">{editingRow ? "EDIT EXPECTED COLLECTION" : "EXPECTED COLLECTION · NOTHING IS POSTED UNTIL YOU RECORD THE PAYMENT"}</div>
          {(() => {
            const incentive = editingRow ? editingRow.source_type === "vendor_commission" : isIncentiveAccount(plan.income_account_id);
            return (
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <label className="text-xs">Income account on receipt<SearchSelect required disabled={Boolean(editingRow)} className="input-flat mt-1 w-full" value={plan.income_account_id}
                  onChange={(e) => setPlan({ ...plan, income_account_id: e.target.value, vendor_id: "", client_id: "" })} data-testid="plan-income-account">
                  <option value="" disabled>Select income account</option>
                  {incomeAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </SearchSelect></label>
                {incentive ? (
                  <label className="text-xs">Vendor<SearchSelect required className="input-flat mt-1 w-full" value={plan.vendor_id} onChange={(e) => setPlan({ ...plan, vendor_id: e.target.value })} data-testid="plan-vendor"><option value="">Select vendor</option>{vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}</SearchSelect></label>
                ) : (
                  <label className="text-xs">Client<SearchSelect className="input-flat mt-1 w-full" value={plan.client_id} onChange={(e) => setPlan({ ...plan, client_id: e.target.value })} data-testid="plan-client"><option value="">No client</option>{clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</SearchSelect></label>
                )}
                <label className="text-xs">Project<SearchSelect className="input-flat mt-1 w-full" value={plan.project_id} onChange={(e) => setPlan({ ...plan, project_id: e.target.value })}><option value="">No project</option>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</SearchSelect></label>
                <label className="text-xs">Expected amount<input placeholder="0.00" required min="0.01" step="0.01" type="number" className="input-flat mt-1 w-full" value={plan.amount} onChange={(e) => setPlan({ ...plan, amount: e.target.value })} data-testid="plan-amount" /></label>
                {!incentive && <label className="text-xs">What is due? (optional)<input className="input-flat mt-1 w-full" value={plan.name} onChange={(e) => setPlan({ ...plan, name: e.target.value })} placeholder="e.g. 2nd instalment, referral fee" /></label>}
                <label className="text-xs">Due date<input type="date" className="input-flat mt-1 w-full" value={plan.due_date} onChange={(e) => setPlan({ ...plan, due_date: e.target.value })} data-testid="plan-due" /></label>
                <label className="text-xs">Reference<input placeholder="Reference" className="input-flat mt-1 w-full" value={plan.reference} onChange={(e) => setPlan({ ...plan, reference: e.target.value })} /></label>
              </div>
            );
          })()}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 border-t border-[var(--line-soft)] pt-3" data-testid="plan-reminder">
            <label className="text-xs">Reminder date<input type="date" className="input-flat mt-1 w-full" value={plan.reminder_date} onChange={(e) => setPlan({ ...plan, reminder_date: e.target.value })} data-testid="plan-reminder-date" /></label>
            <label className="text-xs">Reminder time<input type="time" disabled={!plan.reminder_date} className="input-flat mt-1 w-full" value={plan.reminder_time} onChange={(e) => setPlan({ ...plan, reminder_time: e.target.value })} data-testid="plan-reminder-time" /></label>
            <label className="text-xs">Also remind before<select disabled={!plan.reminder_date} className="input-flat mt-1 w-full" value={plan.remind_before_days} onChange={(e) => setPlan({ ...plan, remind_before_days: e.target.value })} data-testid="plan-remind-before">
              <option value="0">No advance reminder</option><option value="1">1 day before</option><option value="2">2 days before</option><option value="3">3 days before</option><option value="7">1 week before</option>
            </select></label>
            <label className="text-xs">Repeat until received<select disabled={!plan.reminder_date} className="input-flat mt-1 w-full" value={plan.repeat_every} onChange={(e) => setPlan({ ...plan, repeat_every: e.target.value })} data-testid="plan-repeat">
              <option value="none">Don't repeat</option><option value="daily">Every day</option><option value="weekly">Every week</option>
            </select></label>
            {plan.reminder_date && <p className="col-span-2 md:col-span-4 text-[11px] text-[var(--ink-3)]">The reminder goes to the calendar (and your connected Google Calendar), Invoices &gt; Payment Reminders, and rings in the ERP at that time. It stops by itself once the money is recorded.</p>}
          </div>
          <textarea className="input-flat w-full" value={plan.notes} onChange={(e) => setPlan({ ...plan, notes: e.target.value })} placeholder="Notes" />
          <button className="btn-primary" disabled={saving} data-testid="plan-save">{saving ? "Saving…" : editingRow ? "Save changes" : "Save to Collections Due"}</button>
        </form>
        </div>,
        document.body
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <KPI label="Pending collection" value={CURRENCY(data.totals?.all)} Icon={Money} tint="#0A0A0A" />
        <KPI label="Overdue" value={CURRENCY(data.totals?.overdue)} Icon={ArrowUp} tint="#B22B22" />
        <KPI label="Due today / upcoming" value={CURRENCY((data.totals?.due_today || 0) + (data.totals?.upcoming || 0))} Icon={ArrowDown} tint="#7A4E1A" />
        <KPI label="Received" value={CURRENCY(data.totals?.received)} Icon={ChartLine} tint="#1D633E" />
      </div>

      {open.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 border border-[var(--line)] divide-x divide-y lg:divide-y-0 divide-[var(--line-soft)] rounded-md overflow-hidden"
             role="group" aria-label="Money due by age" data-testid="collections-aging">
          {aging.map((b) => (
            <button key={b.id} type="button" disabled={!b.count} aria-pressed={age === b.id}
              onClick={() => { setAge(age === b.id ? null : b.id); if (isHistory) setFilter("active"); }}
              className={`text-left px-3 py-2 transition ${age === b.id ? "bg-[var(--ink)] text-white" : "bg-white hover:bg-[var(--hover)]"} disabled:opacity-50 disabled:cursor-default`}
              data-testid={`aging-${b.id}`}>
              <div className={`text-[10px] uppercase tracking-wider ${age === b.id ? "text-white/70" : ["d60", "d90", "d90p"].includes(b.id) && b.count ? "text-[var(--danger)]" : "text-[var(--ink-3)]"}`}>{b.label}</div>
              <div className="font-semibold tabular-nums text-sm">{CURRENCY(b.amount)}</div>
              <div className={`text-[10px] ${age === b.id ? "text-white/70" : "text-[var(--ink-3)]"}`}>{b.count} {b.count === 1 ? "item" : "items"}</div>
            </button>
          ))}
        </div>
      )}
      {age && !isHistory && (
        <div className="text-xs text-[var(--ink-2)] -mt-2">Showing {AGES.find(([id]) => id === age)?.[1].toLowerCase()} only · <button type="button" className="underline" onClick={() => setAge(null)}>show all</button></div>
      )}

      <div className="flex flex-col gap-2">
        <div className="flex gap-1.5 flex-wrap" role="tablist" aria-label="Collection status" data-testid="collections-filters">
          {filters.map(([id, label]) => {
            const n = countFor(id);
            return (
              <button key={id} type="button" role="tab" aria-selected={filter === id} onClick={() => setFilter(id)}
                className={`px-3 py-1.5 text-xs border rounded-full transition ${filter === id ? "bg-[var(--ink)] text-white border-[var(--ink)]" : "bg-white text-[var(--ink-2)] border-[var(--line)] hover:border-[var(--accent-strong)]"} ${id === "history" ? "sm:ml-auto" : ""}`}
                data-testid={`collections-filter-${id}`}>
                {label}{n > 0 && <span className={`ml-1.5 ${filter === id ? "text-white/70" : "text-[var(--ink-3)]"}`}>{n}</span>}
              </button>
            );
          })}
        </div>
        <div className="flex gap-1.5 flex-wrap" aria-label="Collection category" data-testid="collections-categories">
          {categories.map(([id, label]) => (
            <button key={id} type="button" aria-pressed={category === id} onClick={() => setCategory(id)}
              className={`px-2.5 py-1 text-[11px] rounded ${category === id ? "bg-[var(--hover)] text-[var(--ink)] font-semibold" : "text-[var(--ink-2)] hover:bg-[var(--hover)]"}`}
              data-testid={`collections-category-${id}`}>
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="border border-[var(--line)] overflow-x-auto rounded-md">
        <table className="w-full text-sm">
          <thead className="bg-[var(--surface-2)] text-[10px] font-mono uppercase text-[var(--ink-2)]">
            <tr>
              <th className="p-3 text-left">Due date</th>
              <th className="p-3 text-left">Source</th>
              <th className="p-3 text-left">Party / project</th>
              <th className="p-3 text-left">Collection</th>
              <th className="p-3 text-left">Status</th>
              <th className="p-3 text-right">{isHistory ? "Received" : "To collect"}</th>
              <th className="p-3" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id} className="border-t border-[var(--line-soft)] hover:bg-[var(--surface-2)]">
                <td className="p-3 font-mono text-xs whitespace-nowrap">
                  <div>{formatDate(row.due_date)}</div>
                  {row.days_overdue > 0 && <div className="text-[10px] text-[var(--danger)]">{row.days_overdue} days overdue</div>}
                </td>
                <td className="p-3"><span className="status-chip chip-medium">{{ vendor_commission: "Vendor incentive", other_receivable: "Expected", invoice: "Invoice", milestone: "Milestone" }[row.source_type] || row.source_type}</span></td>
                <td className="p-3"><div className="font-semibold">{row.vendor_name || row.client_name || "—"}</div><div className="text-xs text-[var(--ink-2)]">{row.project_name || "No project"}</div></td>
                <td className="p-3"><div>{row.name || "Collection"}</div>
                  {row.reminder_date && row.status !== "received" && <div className="text-[10px] text-[var(--ink-3)]" data-testid={`collection-reminder-${row.id}`}>Reminder {formatDate(row.reminder_date)} {row.reminder_time || "10:00"}{row.repeat_every && row.repeat_every !== "none" ? ` · repeats ${row.repeat_every}` : ""}</div>}</td>
                <td className="p-3"><span className={`status-chip chip-${row.status}`}>{(row.status || "").replaceAll("_", " ")}</span></td>
                <td className="p-3 text-right font-mono font-semibold">
                  {isHistory ? (
                    <>
                      <div className="text-[var(--success)]">{CURRENCY(row.received_amount)}</div>
                      {row.outstanding > 0 && <div className="text-[10px] font-normal text-[var(--warning)]">{CURRENCY(row.outstanding)} still due</div>}
                    </>
                  ) : (
                    <>
                      <div>{CURRENCY(row.outstanding)}</div>
                      {row.received_amount > 0 && <div className="text-[10px] font-normal text-[var(--ink-3)]">of {CURRENCY(row.amount)}</div>}
                    </>
                  )}
                </td>
                <td className="p-3 text-right whitespace-nowrap">
                  {row.outstanding > 0 && <button type="button" className="btn-primary text-xs mr-2"
                    onClick={() => openReceipt(row)} disabled={!banks.length || !incomeAccounts.length} data-testid={`receive-${row.id}`}>
                    <Money size={12} /> Receive
                  </button>}
                  {row.outstanding > 0 && (
                    <button type="button" className="btn-ghost text-xs mr-2" data-testid={`collection-remind-${row.id}`}
                      title="Payment reminder PDF + WhatsApp (posts nothing)"
                      onClick={() => startReminder({ source_type: row.source_type, source_id: row.id,
                        party: row.vendor_name || row.client_name, outstanding: row.outstanding,
                        due_by: row.due_date && row.status !== "overdue" ? row.due_date : undefined })}>
                      <BellRinging size={12} /> Remind
                    </button>
                  )}
                  <RowActions label={row.name || "collection"} testid={`collection-actions-${row.id}`} actions={[
                    { label: "Receipts & entries", icon: Notebook, hidden: !(row.received_amount > 0),
                      onSelect: () => setEntriesFor(row), testid: `collection-entries-${row.id}` },
                    { label: "Open vendor", icon: CaretRight, hidden: !row.vendor_id, onSelect: () => navigate(`/vendors/${row.vendor_id}`) },
                    { label: "Open project", icon: CaretRight, hidden: row.vendor_id || !row.project_id, onSelect: () => navigate(`/projects/${row.project_id}`) },
                    { label: "Edit", icon: PencilSimple, hidden: !(row.origin === "manual_expected" && row.received_amount <= 0), onSelect: () => editPlan(row) },
                    { label: "Cancel this collection", icon: Trash, danger: true, divider: true,
                      hidden: !(row.origin === "manual_expected" && row.received_amount <= 0), onSelect: () => cancelPlan(row) },
                  ]} />
                </td>
              </tr>
            ))}
            {entriesFor && <CollectionEntries row={entriesFor} onClose={() => setEntriesFor(null)} onChanged={() => { load(); onSaved && onSaved(); }} />}
            {rows.length === 0 && (
              <tr><td colSpan={7} className="p-10 text-center text-[var(--ink-3)]">
                {isHistory ? "Nothing received yet in this view." : filter === "active" && !term
                  ? "Nothing left to collect. Every expected payment has been received."
                  : "No collections match this view."}
              </td></tr>
            )}
          </tbody>
        </table>
      </div>

      {collecting && (
        <div className="fixed inset-0 bg-black/30 z-50 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <form onSubmit={saveReceipt} className="bg-white border border-[var(--line)] rounded-xl w-full max-w-lg p-5 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="overline">RECORD COLLECTION RECEIPT</div>
                <h3 className="font-display text-xl mt-1">{collecting.name || "Collection"}</h3>
                <p className="text-sm text-[var(--ink-2)] mt-1">{collecting.vendor_name || collecting.client_name || collecting.project_name || "Other receivable"} · {CURRENCY(collecting.outstanding)} pending</p>
              </div>
              <button type="button" className="btn-ghost" onClick={() => setCollecting(null)} aria-label="Close"><X size={16} /></button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="text-xs">Receipt date<input required type="date" className="input-flat mt-1 w-full" value={receipt.date} onChange={(e) => setReceipt({ ...receipt, date: e.target.value })} /></label>
              <label className="text-xs">Amount received<input placeholder="0.00" required min="0.01" max={collecting.outstanding} step="0.01" type="number" className="input-flat mt-1 w-full" value={receipt.amount} onChange={(e) => setReceipt({ ...receipt, amount: e.target.value })} /></label>
              {collecting.source_type !== "vendor_commission" && (
                <label className="text-xs">TDS deducted by the client (optional)
                  <input min="0" step="0.01" type="number" className="input-flat mt-1 w-full" value={receipt.tds_amount} data-testid="receipt-tds"
                    onChange={(e) => {
                      // Client paid net of TDS: keep cash + TDS = what was due.
                      const tds = e.target.value;
                      const cash = Math.max(0, Number(collecting.outstanding) - Number(tds || 0));
                      setReceipt({ ...receipt, tds_amount: tds, amount: Number(tds) > 0 ? cash.toFixed(2) : receipt.amount });
                    }} placeholder="e.g. 10% under 194J" /></label>
              )}
              <label className="text-xs">Payment method<select className="input-flat mt-1 w-full" value={receipt.payment_method} onChange={(e) => { const method = e.target.value; const compatible = compatibleAccount(banks, method); setReceipt({ ...receipt, payment_method: method, bank_account_id: compatible?.id || receipt.bank_account_id }); }}><option value="bank_transfer">Bank transfer</option><option value="upi">UPI</option><option value="cash">Cash</option><option value="cheque">Cheque</option><option value="online">Online</option><option value="other">Other</option></select></label>
              <label className="text-xs">Received into<SearchSelect required className="input-flat mt-1 w-full" value={receipt.bank_account_id} onChange={(e) => { const account = banks.find((a) => a.id === e.target.value); setReceipt({ ...receipt, bank_account_id: e.target.value, payment_method: methodForAccount(account) }); }}><option value="" disabled>Select cash / bank</option>{banks.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}</SearchSelect></label>
              <label className="text-xs">Income account<SearchSelect required className="input-flat mt-1 w-full" value={receipt.income_account_id} onChange={(e) => setReceipt({ ...receipt, income_account_id: e.target.value })}><option value="" disabled>Select income account</option>{incomeAccounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}</SearchSelect></label>
              <label className="text-xs sm:col-span-2">Reference<input className="input-flat mt-1 w-full" value={receipt.reference} onChange={(e) => setReceipt({ ...receipt, reference: e.target.value })} placeholder="Bank / UPI / cheque reference" /></label>
            </div>
            <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => setCollecting(null)}>Cancel</button><button type="submit" className="btn-primary" disabled={saving}>{saving ? "Recording…" : "Record receipt"}</button></div>
          </form>
        </div>
      )}
    </div>
  );
}

// ================================================================
const isIncentiveName = (name) => /commission|incentive/i.test(String(name || ""));

const PAYMENT_METHOD_CODES = ["cash", "bank_transfer", "upi", "cheque", "credit_card", "online", "other"];
const METHOD_OPTION_LABEL = { cash: "Cash", bank_transfer: "Bank transfer", upi: "UPI", cheque: "Cheque", credit_card: "Credit card", online: "Online", other: "Other" };

function TxnList({ kind, showForm, setShowForm, accounts, banks, cards = [], txnAccs, clients, projects, vendors, employees, journal, page, onPage, onSubmit, loadFailed = false }) {
  const [detail, setDetail] = useState(null);
  const { values: mdValues } = useMasterData();
  const activeMethods = mdValues("payment_method", PAYMENT_METHOD_CODES);   // Master Data → Payment Methods
  const [openMilestones, setOpenMilestones] = useState([]);
  const [form, setForm] = useState(() => ({
    date: dateForInput(new Date()), amount: "",
    ...(kind === "income" ? { income_account_id: "", bank_account_id: "", client_id: "", project_id: "", vendor_id: "", employee_id: "" }
                          : { expense_account_id: "", paid_from_account_id: "", vendor_id: "", project_id: "", client_id: "", employee_id: "", gst: "" }),
    payment_method: "bank_transfer", reference: "", notes: "",
  }));

  useEffect(() => {
    if (banks.length && !form.bank_account_id && !form.paid_from_account_id) {
      const method = methodForAccount(banks[0]);
      if (kind === "income") setForm((s) => ({ ...s, bank_account_id: banks[0].id, payment_method: method }));
      else setForm((s) => ({ ...s, paid_from_account_id: banks[0].id, payment_method: method }));
    }
    if (txnAccs.length) {
      const key = kind === "income" ? "income_account_id" : "expense_account_id";
      if (!form[key]) setForm((s) => ({ ...s, [key]: txnAccs[0].id }));
    }
  }, [banks, txnAccs]);

  // Expenses can be paid from a studio credit card too (owner, 2026-11-23).
  const payAccounts = kind === "expense" ? [...banks, ...cards] : banks;
  const incomeAccountName = txnAccs.find((a) => a.id === form.income_account_id)?.name;
  const fromVendor = kind === "income" && (Boolean(form.vendor_id) || isIncentiveName(incomeAccountName));
  useEffect(() => {
    // Money for a project with open fee milestones: ask which one it pays, so
    // Collections Due does not keep showing (and reminding about) paid money.
    if (kind !== "income" || !form.project_id || fromVendor) { setOpenMilestones([]); return undefined; }
    let alive = true;
    api.get("/accounting/receivables").then(({ data }) => {
      if (!alive) return;
      setOpenMilestones((data.rows || []).filter((r) => r.source_type === "milestone"
        && r.project_id === form.project_id && r.status !== "received" && Number(r.outstanding) > 0));
    }).catch(() => alive && setOpenMilestones([]));
    return () => { alive = false; };
  }, [kind, form.project_id, fromVendor]);
  const chooseProject = (projectId) => {
    const project = projects.find((p) => p.id === projectId);
    setForm((f) => ({ ...f, project_id: projectId, milestone_id: "",
      client_id: !fromVendor && project?.client_id ? project.client_id : (fromVendor ? "" : f.client_id) }));
  };

  const submit = async (e) => {
    e.preventDefault();
    if (kind === "income" && form.client_id && form.vendor_id) {
      toast.error("Choose who paid you: the client or the vendor.");
      return;
    }
    const milestone = openMilestones.find((m) => m.id === form.milestone_id);
    if (milestone && Number(form.amount) > Number(milestone.outstanding) + 0.009) {
      toast.error(`${milestone.name} has ${CURRENCY(milestone.outstanding)} left. Record the rest without a milestone.`);
      return;
    }
    const payload = { ...form, amount: Number(form.amount) };
    if (kind === "income") payload.tds_amount = Number(form.tds_amount) > 0 && !fromVendor ? Number(form.tds_amount) : "";
    if (kind === "expense" && form.gst) payload.gst = Number(form.gst);
    Object.keys(payload).forEach((k) => { if (payload[k] === "" || payload[k] === null) delete payload[k]; });
    await onSubmit(payload);
  };

  return (
    <div className="space-y-4" data-testid={`${kind}-tab`}>
      <div className="flex justify-end">
        <button onClick={() => setShowForm(showForm && showForm.kind === kind ? false : { kind })}
          className={`btn-primary ${kind === "income" ? "bg-[var(--success)]" : "bg-[var(--danger)]"}`} data-testid={`${kind}-new-btn`}>
          {showForm && showForm.kind === kind ? <><X size={14} /> Cancel</> : <><Plus size={14} /> {`New ${kind}`}</>}
        </button>
      </div>

      {showForm && showForm.kind === kind && (
        <form onSubmit={submit} className="card-flat grid grid-cols-1 md:grid-cols-3 gap-3" data-testid={`${kind}-form`}>
          <input type="date" aria-label="Date" required className="input-flat" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
          <input type="number" min="0" required step="0.01" className="input-flat" placeholder="Amount"
            value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} data-testid={`${kind}-amount`} />
          <SearchSelect className="input-flat" value={kind === "income" ? form.income_account_id : form.expense_account_id}
            onChange={(e) => {
              const next = { ...form, [kind === "income" ? "income_account_id" : "expense_account_id"]: e.target.value };
              if (kind === "income" && isIncentiveName(txnAccs.find((a) => a.id === e.target.value)?.name)) next.client_id = "";
              setForm(next);
            }}
            data-testid={`${kind}-acc`}>
            <option value="" disabled>Select {kind} account</option>
            {byGroup(txnAccs.filter((a) => kind !== "expense" || a.name?.trim().toLowerCase() !== "employee salary"), kind)
              .map(([group, list]) => (
                <optgroup key={group} label={group}>
                  {list.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                </optgroup>
              ))}
          </SearchSelect>
          <label className="block text-xs text-[var(--ink-2)]">
            <span className="block mb-1">{kind === "income" ? "Received into account" : "Paid from account"}</span>
            <SearchSelect className="input-flat w-full" value={kind === "income" ? form.bank_account_id : form.paid_from_account_id}
              onChange={(e) => { const account = payAccounts.find((a) => a.id === e.target.value); setForm({ ...form, [kind === "income" ? "bank_account_id" : "paid_from_account_id"]: e.target.value, payment_method: methodForAccount(account) }); }}
              data-testid={`${kind}-bank`}>
              <option value="" disabled>{kind === "expense" && cards.length ? "Cash / Bank / Credit card" : "Cash / Bank"}</option>
              {payAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}{isCardAccount(a) ? " (credit card)" : ""}</option>)}
            </SearchSelect>
          </label>

          {kind === "income" && (
            <>
              {!fromVendor && (
                <SearchSelect className="input-flat" value={form.client_id} onChange={(e) => setForm({ ...form, client_id: e.target.value, vendor_id: e.target.value ? "" : form.vendor_id })} data-testid="income-client-select">
                  <option value="">— Client (optional) —</option>
                  {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </SearchSelect>
              )}
              <SearchSelect className="input-flat" value={form.project_id} onChange={(e) => chooseProject(e.target.value)} data-testid="income-project-select">
                <option value="">— Project (optional) —</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </SearchSelect>
              <SearchSelect className="input-flat" value={form.vendor_id || ""} onChange={(e) => setForm({ ...form, vendor_id: e.target.value, client_id: e.target.value ? "" : form.client_id, milestone_id: "" })} data-testid="income-vendor-select">
                <option value="">— Vendor (optional) —</option>
                {(vendors || []).map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
              </SearchSelect>
              <SearchSelect className="input-flat" value={form.employee_id || ""} onChange={(e) => setForm({ ...form, employee_id: e.target.value })} data-testid="income-employee-select">
                <option value="">— Employee (optional) —</option>
                {(employees || []).map((emp) => <option key={emp.id} value={emp.id}>{empName(emp)}{emp.employee_id ? ` · ${emp.employee_id}` : ""}</option>)}
              </SearchSelect>
              {!fromVendor && (
                <input type="number" min="0" step="0.01" className="input-flat" placeholder="TDS deducted by client (optional)"
                  value={form.tds_amount || ""} onChange={(e) => setForm({ ...form, tds_amount: e.target.value })} data-testid="income-tds" />
              )}
              <p className="md:col-span-3 text-xs text-[var(--ink-2)]" data-testid="income-payer-hint">
                {fromVendor
                  ? "Vendor incentive: received from the vendor. It is kept apart from the client's fee and never appears on the client's statement."
                  : "Client payment: counts against the project's fee and appears on the client's statement."}
              </p>
              {openMilestones.length > 0 && (
                <label className="md:col-span-3 text-xs">This payment is for
                  <select className="input-flat mt-1 w-full" value={form.milestone_id || ""} data-testid="income-milestone-select"
                    onChange={(e) => setForm({ ...form, milestone_id: e.target.value })}>
                    <option value="">Not one of the open milestones</option>
                    {openMilestones.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} · {CURRENCY(m.outstanding)} left{m.due_date ? ` · due ${formatDate(m.due_date)}` : ""}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          )}

          {kind === "expense" && (
            <>
              <div className="md:col-span-3 text-xs text-[var(--ink-2)] border-l-2 border-[var(--accent)] pl-3">
                Employee salary is paid from Employee → Salary &amp; Bank → Run Payroll so attendance, employee history and Accounting use one transaction.
              </div>
              <SearchSelect
                data-testid="expense-vendor-select"
                className="input-flat"
                value={form.vendor_id || ""}
                onChange={(e) => setForm({ ...form, vendor_id: e.target.value })}
              >
                <option value="">— Vendor (optional) —</option>
                {vendors.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}{v.company ? ` · ${v.company}` : ""}
                  </option>
                ))}
              </SearchSelect>
              <SearchSelect className="input-flat" value={form.project_id} onChange={(e) => setForm({ ...form, project_id: e.target.value })}>
                <option value="">— Project (optional) —</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </SearchSelect>
              <SearchSelect className="input-flat" value={form.client_id || ""} onChange={(e) => setForm({ ...form, client_id: e.target.value })} data-testid="expense-client-select">
                <option value="">— Client (optional) —</option>
                {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </SearchSelect>
              <SearchSelect className="input-flat" value={form.employee_id || ""} onChange={(e) => setForm({ ...form, employee_id: e.target.value })} data-testid="expense-employee-select">
                <option value="">— Employee (optional) —</option>
                {(employees || []).map((emp) => <option key={emp.id} value={emp.id}>{empName(emp)}{emp.employee_id ? ` · ${emp.employee_id}` : ""}</option>)}
              </SearchSelect>
              <input type="number" min="0" step="0.01" className="input-flat" placeholder="GST amount (optional)" value={form.gst || ""} onChange={(e) => setForm({ ...form, gst: e.target.value })} />
            </>
          )}

          <label className="block text-xs text-[var(--ink-2)]">
            <span className="block mb-1">Payment method</span>
            <select aria-label="Payment method" className="input-flat w-full" value={form.payment_method} onChange={(e) => { const method = e.target.value; const compatible = compatibleAccount(payAccounts, method); setForm({ ...form, payment_method: method, [kind === "income" ? "bank_account_id" : "paid_from_account_id"]: compatible?.id || (kind === "income" ? form.bank_account_id : form.paid_from_account_id) }); }}>
              {PAYMENT_METHOD_CODES.filter((m) => activeMethods.includes(m) || m === form.payment_method).map((m) => <option key={m} value={m}>{METHOD_OPTION_LABEL[m] || m}</option>)}
            </select>
          </label>
          <input className="input-flat" placeholder="Reference no." value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} />
          <input className="input-flat md:col-span-3" placeholder="Notes" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
          <button className="btn-primary md:col-span-3" data-testid={`${kind}-submit`}>Save {kind}</button>
        </form>
      )}

      <div className="border border-[var(--line)] overflow-x-auto rounded-md">
        <div className="overflow-x-auto"><table className="w-full text-sm">
          <thead className="bg-[var(--surface-2)] text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">
            <tr><th className="p-2 text-left">Date</th><th className="p-2 text-left">Narration</th><th className="p-2 text-left">Account</th><th className="p-2 text-left">Reference</th><th className="p-2 text-right">Amount</th></tr>
          </thead>
          <tbody>
            {journal.map((j) => {
              const primary = j.lines?.find((l) => l.account_type === (kind === "income" ? "income" : "expense"));
              return (
                <tr key={j.id} onClick={() => setDetail(j)}
                  className="border-t border-[var(--line-soft)] cursor-pointer hover:bg-[var(--surface-2)]"
                  data-testid={`${kind}-row-${j.id}`}>
                  <td className="p-2 font-mono text-xs">{formatDate(j.date)}</td>
                  <td className="p-2">
                    {j.narration}
                    {j.source?.endsWith("_reversal") && (
                      <span className="ml-2 text-[10px] text-[var(--accent-strong)]">{j.undone ? "REVERSAL UNDONE" : "REVERSAL"}</span>
                    )}
                    {j.source?.endsWith("_reinstatement") && (
                      <span className="ml-2 text-[10px] text-[var(--success)]">REINSTATED</span>
                    )}
                  </td>
                  <td className="p-2 text-xs">{primary?.account_name || "—"}</td>
                  <td className="p-2 font-mono text-xs">{j.reference || "—"}</td>
                  <td className={`p-2 text-right font-mono font-semibold ${kind === "income" ? "text-[var(--success)]" : "text-[var(--danger)]"}`}>
                    {CURRENCY(j.total)}
                  </td>
                </tr>
              );
            })}
            {journal.length === 0 && <tr><td colSpan={5} className="p-8 text-center text-[var(--ink-3)]">{loadFailed ? `The ${kind} entries could not be loaded. Use Try again above.` : `No ${kind} entries yet.`}</td></tr>}
          </tbody>
        </table></div>
      </div>
      {page?.total > page?.limit && (
        <div className="flex items-center justify-between text-xs text-[var(--ink-2)]">
          <span>
            {page.offset + 1}–{Math.min(page.offset + page.limit, page.total)} of {page.total}
          </span>
          <div className="flex gap-2">
            <button className="btn-ghost text-xs" disabled={page.offset === 0}
              onClick={() => onPage(Math.max(0, page.offset - page.limit))}>Previous</button>
            <button className="btn-ghost text-xs" disabled={page.offset + page.limit >= page.total}
              onClick={() => onPage(page.offset + page.limit)}>Next</button>
          </div>
        </div>
      )}
      {detail && (
        <TransactionDetail entry={detail} onClose={() => setDetail(null)}
          onChanged={() => onPage(page?.offset || 0)} />
      )}
    </div>
  );
}

// ================================================================
function ChartOfAccounts({ accounts: baseAccounts, onReload, meta, onOpenAccount }) {
  const [showForm, setShowForm] = useState(false);
  const [showInactive, setShowInactive] = useState(false);
  const [accounts, setAccounts] = useState(baseAccounts);
  const [form, setForm] = useState({ name: "", type: "expense", code: "", is_bank: false, opening_balance: "" });
  const [editing, setEditing] = useState(null);
  const [favIds, setFavIds] = useState([]);
  useEffect(() => { setAccounts(baseAccounts); }, [baseAccounts]);
  useEffect(() => {
    api.get("/favorite-accounts").then(({ data }) => setFavIds(data.account_ids || [])).catch(() => {});
  }, []);
  useEffect(() => {
    const params = new URLSearchParams({ include_balances: "true" });
    if (showInactive) params.set("include_inactive", "true");
    api.get(`/accounts?${params.toString()}`)
       .then(({ data }) => setAccounts(data))
       .catch((e) => toast.error(e?.response?.data?.detail || "Could not load account balances"));
  }, [showInactive]);
  const grouped = accounts.reduce((acc, a) => {
    (acc[a.type] = acc[a.type] || []).push(a); return acc;
  }, {});
  const submit = async (e) => {
    e.preventDefault();
    const payload = { ...form, opening_balance: Number(form.opening_balance) || 0 };
    if (!payload.code) delete payload.code;
    try {
      if (editing) {
        await api.patch(`/accounts/${editing.id}`, { ...payload, active: editing.active !== false });
        toast.success("Account updated");
      } else {
        await api.post("/accounts", payload);
        toast.success("Account created");
      }
      setForm({ name: "", type: "expense", code: "", is_bank: false, opening_balance: "" });
      setEditing(null); setShowForm(false); onReload();
      const params = new URLSearchParams({ include_balances: "true" });
      if (showInactive) params.set("include_inactive", "true");
      setAccounts((await api.get(`/accounts?${params.toString()}`)).data);
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Could not save account");
    }
  };
  const startEdit = (account, event) => {
    event.stopPropagation();
    setEditing(account);
    setForm({
      name: account.name || "", type: account.type || "asset", code: account.code || "",
      is_bank: Boolean(account.is_bank), is_card: Boolean(account.is_card), opening_balance: account.opening_balance || "",
      group: account.group || "",
    });
    setShowForm(true);
  };
  const toggleActive = async (account, event) => {
    event.stopPropagation();
    if (account.active !== false && !await confirmAction(`Deactivate “${account.name}”? Its history will remain available.`)) return;
    try {
      if (account.active === false) {
        await api.patch(`/accounts/${account.id}`, {
          name: account.name, type: account.type, code: account.code || null,
          is_bank: Boolean(account.is_bank), opening_balance: Number(account.opening_balance) || 0,
          active: true, notes: account.notes || null,
        });
        toast.success("Account restored");
      } else {
        await api.delete(`/accounts/${account.id}`);
        toast.success("Account deactivated");
      }
      const params = new URLSearchParams({ include_balances: "true" });
      if (showInactive) params.set("include_inactive", "true");
      setAccounts((await api.get(`/accounts?${params.toString()}`)).data);
      onReload();
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Could not update account");
    }
  };
  // Opening money for an account that already has entries (the field itself
  // locks once there is activity): posts a dated adjustment journal.
  const addOpening = async (account) => {
    const values = await askForm({
      title: `Opening balance — ${account.name}`,
      body: "Money the account already held before you started recording it here. It is dated before the account's first entry unless you pick a date, and can be reversed from the ledger.",
      fields: [
        { name: "amount", label: "Amount (₹)", type: "number", required: true, placeholder: "e.g. 10336" },
        { name: "date", label: "As on date (optional)", type: "date" },
        { name: "note", label: "Note (optional)", placeholder: "e.g. balance per bank statement" },
      ],
      confirmLabel: "Add opening balance",
    });
    if (!values) return;
    try {
      await api.post(`/accounts/${account.id}/opening-adjustment`, {
        amount: Number(values.amount), date: values.date || null, note: values.note || null,
      });
      toast.success(`Opening balance added to ${account.name}`);
      const params = new URLSearchParams({ include_balances: "true" });
      if (showInactive) params.set("include_inactive", "true");
      setAccounts((await api.get(`/accounts?${params.toString()}`)).data);
      onReload();
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Could not add opening balance");
    }
  };
  const toggleFav = async (a, e) => {
    e.stopPropagation();
    try {
      if (favIds.includes(a.id)) {
        const { data } = await api.delete(`/favorite-accounts/${a.id}`);
        setFavIds(data.account_ids || []);
        toast.success("Unpinned");
      } else {
        const { data } = await api.post("/favorite-accounts", { account_id: a.id });
        setFavIds(data.account_ids || []);
        toast.success("Pinned to Favourites");
      }
    } catch (err) { toast.error("Could not update favourites"); }
  };
  return (
    <div className="space-y-4" data-testid="coa-tab">
      <div className="flex justify-between items-center flex-wrap gap-2">
        <label className="flex items-center gap-2 text-xs text-[var(--ink-2)]">
          <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)}
            data-testid="coa-show-inactive" />
          Show inactive accounts
        </label>
        <button onClick={() => {
          setEditing(null);
          setForm({ name: "", type: "expense", code: "", is_bank: false, opening_balance: "" });
          setShowForm(!showForm);
        }} className="btn-primary" data-testid="new-account-btn">
          {showForm ? <><X size={14} /> Cancel</> : <><Plus size={14} /> {"New account"}</>}
        </button>
      </div>
      {showForm && (
        <form onSubmit={submit} className="card-flat grid grid-cols-1 md:grid-cols-5 gap-3" data-testid="account-form">
          <input required className="input-flat md:col-span-2" placeholder="Account name" value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })} data-testid="account-name" />
          <select aria-label="Account type" className="input-flat" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value, group: "" })}>
            {(meta?.account_types || []).map((t) => <option key={t}>{t}</option>)}
          </select>
          <select aria-label="Group" className="input-flat" value={form.group || ""} data-testid="account-group"
            onChange={(e) => setForm({ ...form, group: e.target.value })}>
            <option value="">Group: automatic</option>
            {(GROUP_ORDER[form.type] || []).map((g) => <option key={g} value={g}>{g}</option>)}
          </select>
          <input className="input-flat" placeholder="Code (auto if blank)" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} />
          <input type="number" className="input-flat" placeholder="Opening balance" value={form.opening_balance}
            onChange={(e) => setForm({ ...form, opening_balance: e.target.value })} />
          {form.type === "asset" && (
            <label className="text-xs col-span-full flex items-center gap-2">
              <input type="checkbox" checked={form.is_bank} onChange={(e) => setForm({ ...form, is_bank: e.target.checked, is_card: false })} />
              Cash in hand or a bank account (money is received into / paid from it)
            </label>
          )}
          {form.type === "liability" && (
            <label className="text-xs col-span-full flex items-center gap-2">
              <input type="checkbox" checked={Boolean(form.is_card)} onChange={(e) => setForm({ ...form, is_card: e.target.checked, is_bank: false })} data-testid="account-is-card" />
              This is a credit card (pay expenses from it; pay its bill from a bank)
            </label>
          )}
          {!editing && form.type === "expense" && suggestedHome(form.name)
            && accounts.some((a) => a.name === suggestedHome(form.name) && a.active !== false) && (
            <div className="col-span-full text-xs text-[var(--warning)]" data-testid="account-small-hint">
              Small costs like “{form.name.trim()}” belong in the “{suggestedHome(form.name)}” ledger. Record them there
              instead of opening a new account, so the chart stays short and the P&amp;L stays readable.
            </div>
          )}
          <button className="btn-primary md:col-span-5" data-testid="account-submit">{editing ? "Save account" : "Create account"}</button>
        </form>
      )}
      {Object.entries(grouped).map(([type, list]) => (
        <div key={type} className="card-flat" data-testid={`coa-group-${type}`}>
          <div className="overline mb-2">{type.toUpperCase()} · {list.length}</div>
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead className="text-[10px] font-mono uppercase text-[var(--ink-3)]">
              <tr><th className="p-2" /><th className="p-2 text-left">Code</th><th className="p-2 text-left">Account</th><th className="p-2 text-right">Current balance</th><th className="p-2 text-right">Actions</th></tr>
            </thead>
            <tbody>
              {byGroup(list, type).flatMap(([group, rows]) => [
                <tr key={`g-${group}`} className="bg-[var(--surface-2)]" data-testid={`coa-subgroup-${group}`}>
                  <td className="p-2" />
                  <td className="p-2 text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]" colSpan={2}>{group} · {rows.length}</td>
                  <td className="p-2 text-right font-mono text-xs text-[var(--ink-2)]">
                    {CURRENCY(rows.reduce((s, a) => s + Number(a.current_balance ?? a.opening_balance ?? 0), 0))}</td>
                  <td className="p-2" />
                </tr>,
                ...rows.map((a) => {
                const isFav = favIds.includes(a.id);
                return (
                  <tr key={a.id}
                    onClick={() => onOpenAccount && onOpenAccount(a)}
                    className={`border-b border-[var(--line-soft)] cursor-pointer hover:bg-[var(--surface-2)] transition-colors group ${a.active === false ? "opacity-50" : ""}`}
                    data-testid={`account-${a.id}`}>
                    <td className="p-2 w-8">
                      <button onClick={(e) => toggleFav(a, e)}
                        className={`transition-colors ${isFav ? "text-[var(--accent)]" : "text-[var(--line-strong)] hover:text-[var(--accent-strong)]"}`}
                        title={isFav ? "Unpin from Favourites" : "Pin to Favourites"} aria-label={isFav ? "Unpin from Favourites" : "Pin to Favourites"}
                        data-testid={`fav-toggle-${a.id}`}>
                        <Star size={14} weight={isFav ? "fill" : "regular"} />
                      </button>
                    </td>
                    <td className="p-2 font-mono text-xs w-20">{a.code || "—"}</td>
                    <td className="p-2 font-semibold group-hover:text-[var(--accent-strong)]">
                      {a.name}
                      {a.active === false && <span className="ml-2 text-[10px] text-[var(--warning)]">INACTIVE</span>}
                    </td>
                    <td className="p-2 text-right font-mono text-xs text-[var(--ink-2)]">{CURRENCY(a.current_balance ?? a.opening_balance)}</td>
                    <td className="p-2 text-right w-32">
                      <span className="inline-flex items-center justify-end gap-1">
                        {a.is_bank && <Bank size={12} className="text-[var(--accent-strong)] mr-1" />}
                        <RowActions label={a.name} testid={`account-actions-${a.id}`} actions={[
                          { label: "Edit account", icon: PencilSimple, onSelect: () => startEdit(a, { stopPropagation() {}, preventDefault() {} }), testid: `account-edit-${a.id}` },
                          { label: "Add opening balance", icon: Plus, hidden: a.active === false || a.type === "income" || a.type === "expense",
                            onSelect: () => addOpening(a), testid: `account-opening-${a.id}` },
                          { label: a.active === false ? "Restore account" : "Deactivate account", icon: a.active === false ? ArrowCounterClockwise : Archive,
                            danger: a.active !== false, onSelect: () => toggleActive(a, { stopPropagation() {}, preventDefault() {} }), testid: `account-active-${a.id}` },
                        ]} />
                        <CaretRight size={12} className="text-[var(--ink-3)]" />
                      </span>
                    </td>
                  </tr>
                );
              }),
              ])}
            </tbody>
          </table></div>
        </div>
      ))}
    </div>
  );
}

// ================================================================
function Reports({ pl, tb, onReload, onDownload, periodQs }) {
  if (!pl || !tb) return <div className="text-center py-16 overline">LOADING…</div>;
  return (
    <div className="space-y-6" data-testid="reports-tab">
      <div className="flex flex-wrap justify-between items-center gap-2">
        <div className="overline">FINANCIAL REPORTS</div>
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={() => onDownload(`/accounting/reports/pl.csv${periodQs}`, "profit-loss.csv")} className="btn-ghost text-xs" data-testid="dl-pl-csv">
            <DownloadSimple size={12} /> P&amp;L
          </button>
          <button onClick={() => onDownload(`/accounting/reports/trial-balance.csv${periodQs}`, "trial-balance.csv")} className="btn-ghost text-xs" data-testid="dl-tb-csv">
            <DownloadSimple size={12} /> Trial balance
          </button>
          <button onClick={() => onDownload(`/journal-entries.csv${periodQs}`, "journal.csv")} className="btn-ghost text-xs" data-testid="dl-journal-csv">
            <DownloadSimple size={12} /> Journal
          </button>
          <button onClick={onReload} className="btn-ghost text-xs" data-testid="reports-refresh"><ArrowsClockwise size={12} /> Refresh</button>
        </div>
      </div>

      <div className="card-flat" data-testid="pl-report">
        <div className="flex items-center justify-between mb-4">
          <div>
            <div className="overline">PROFIT &amp; LOSS</div>
            <div className="text-xs text-[var(--ink-2)] mt-0.5">{pl.period_label || "Selected period"}</div>
          </div>
          <div className="text-right">
            <div className="overline">NET</div>
            <div className={`font-display font-bold text-3xl ${pl.net_profit >= 0 ? "text-[var(--success)]" : "text-[var(--danger)]"}`}>
              {CURRENCY(pl.net_profit)}
            </div>
          </div>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <ReportBlock title="INCOME" rows={pl.income} total={pl.total_income} tint="#1D633E" testid="pl-income" />
          <ReportBlock title="EXPENSE" rows={pl.expense} total={pl.total_expense} tint="#B22B22" testid="pl-expense" />
        </div>
      </div>

      <div className="card-flat" data-testid="tb-report">
        <div className="flex items-center justify-between mb-4">
          <div className="overline">TRIAL BALANCE</div>
          <div className="text-xs font-mono">
            DR {CURRENCY(tb.total_debit)} · CR {CURRENCY(tb.total_credit)}
          </div>
        </div>
        <div className="overflow-x-auto"><table className="w-full text-sm">
          <thead className="text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">
            <tr><th className="p-2 text-left">Account</th><th className="p-2 text-left">Type</th><th className="p-2 text-right">Debit</th><th className="p-2 text-right">Credit</th><th className="p-2 text-right">Balance</th></tr>
          </thead>
          <tbody>
            {tb.rows.map((r) => (
              <tr key={r.account_id} className="border-t border-[var(--line-soft)]">
                <td className="p-2">{r.account_name}</td>
                <td className="p-2 text-xs uppercase text-[var(--ink-2)]">{r.account_type}</td>
                <td className="p-2 text-right font-mono">{CURRENCY(r.debit)}</td>
                <td className="p-2 text-right font-mono">{CURRENCY(r.credit)}</td>
                <td className="p-2 text-right font-mono font-semibold">{CURRENCY(r.balance)}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      </div>
    </div>
  );
}

// Account groups (mirror of backend core/coa.GROUPS), in reporting order.
const GROUP_ORDER = {
  asset: ["Cash & Bank", "Receivables & Advances", "Deposits", "Investments", "Fixed Assets", "Tax Credits", "Stock", "Other Assets"],
  liability: ["Loans & Borrowings", "Credit Cards", "Payables", "Duties & Taxes", "Money Held for Others", "Advances Received", "Other Liabilities"],
  equity: ["Capital & Drawings", "Reserves"],
  income: ["Fee Income", "Vendor Incentives & Referrals", "Interest & Investment Income", "Other Income"],
  expense: ["Salaries & Staff", "Rent", "Utilities", "Travel & Conveyance", "Food & Refreshments", "Office Expenses",
    "Professional Fees", "Marketing", "Finance Costs", "Miscellaneous", "Other Expenses"],
};
const groupRank = (type, group) => {
  const list = GROUP_ORDER[type] || [];
  return list.includes(group) ? list.indexOf(group) : list.length;
};
/** [[group, accounts]] in reporting order, for grouped pickers and lists. */
const byGroup = (accounts, type) => {
  const map = new Map();
  [...accounts].sort((a, b) => groupRank(type || a.type, a.group) - groupRank(type || b.type, b.group)
    || String(a.code || "").localeCompare(String(b.code || "")))
    .forEach((a) => { const g = a.group || "Other"; if (!map.has(g)) map.set(g, []); map.get(g).push(a); });
  return [...map.entries()];
};
// Small everyday costs belong in an existing ledger (owner: water under
// Utilities, food under Food, the rest under Miscellaneous).
const SMALL_EXPENSE_HOME = [
  [/water|phone|mobile|recharge|\bgas\b|dth|wifi/i, "Utilities"],
  [/tea|coffee|snack|lunch|dinner|meal|grocer|food|refresh|biscuit|milk/i, "Food & Refreshments"],
  [/parking|toll|\bcab\b|taxi|\bauto\b|uber|\bola\b|petrol|diesel|fuel/i, "Travel"],
  [/\bpen\b|paper|xerox|photocopy|print|stationer/i, "Stationery"],
  [/courier|postage|parcel/i, "Courier"],
  [/cleaning|repair|plumb|carpent|maintenance/i, "Office Maintenance"],
  [/bank charge|sms charge|annual fee|penalty/i, "Bank Charges"],
];
const suggestedHome = (name) => (SMALL_EXPENSE_HOME.find(([re]) => re.test(String(name || ""))) || [])[1] || null;

function ReportBlock({ title, rows, total, tint, testid }) {
  const groups = rows.some((r) => r.group)
    ? [...rows.reduce((m, r) => m.set(r.group, [...(m.get(r.group) || []), r]), new Map()).entries()]
    : [[null, rows]];
  return (
    <div data-testid={testid}>
      <div className="overline mb-2" style={{ color: tint }}>{title}</div>
      {rows.length === 0 && <div className="text-xs text-[var(--ink-3)]">No entries.</div>}
      {groups.map(([group, list]) => (
        <div key={group || "all"} data-testid={group ? `report-group-${group}` : undefined}>
          {group && (
            <div className="flex items-center justify-between text-sm font-semibold pt-2 pb-1">
              <span>{group}</span>
              <span className="font-mono">{CURRENCY(list.reduce((s, r) => s + Number(r.amount || 0), 0))}</span>
            </div>
          )}
          {list.map((r, i) => (
            <div key={i} className={`flex items-center justify-between text-sm border-b border-[var(--line-soft)] py-1.5 ${group ? "pl-4 text-[var(--ink-2)]" : ""}`}>
              <span>{r.name}</span>
              <span className="font-mono">{CURRENCY(r.amount)}</span>
            </div>
          ))}
        </div>
      ))}
      <div className="flex items-center justify-between text-sm font-semibold pt-2 mt-2 border-t-2 border-[var(--ink)]">
        <span>TOTAL</span>
        <span className="font-mono" style={{ color: tint }}>{CURRENCY(total)}</span>
      </div>
    </div>
  );
}

// ================================================================
// Ledgers View — Client / Vendor / Employee / Project ledgers with running balance
// ================================================================
const ENTITY_TYPES = [
  // Everything with one person or organisation, across all their roles:
  // client, vendor, employee, lender, borrower, deposit (owner, 2026-11-30).
  { id: "person",   label: "Person (all dealings)", endpoint: "/accounting/ledger/person" },
  { id: "client",   label: "Client",   endpoint: "/accounting/ledger/client" },
  { id: "vendor",   label: "Vendor",   endpoint: "/accounting/ledger/vendor" },
  { id: "employee", label: "Employee", endpoint: "/accounting/ledger/employee" },
  { id: "project",  label: "Project",  endpoint: "/accounting/ledger/project" },
];

// Several things at once: e.g. one project + its lighting, fan and ceiling vendors
// -> how much vendor incentive and consultancy income came from each.
function MultiPick({ label, options, value, onChange, testid }) {
  const left = options.filter((o) => !value.includes(o.id));
  return (
    <div className="space-y-1" data-testid={testid}>
      <select className="input-flat w-full text-sm" value="" aria-label={`Add ${label}`}
        onChange={(e) => e.target.value && onChange([...value, e.target.value])}>
        <option value="">+ {label}</option>
        {left.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
      <div className="flex flex-wrap gap-1">
        {value.map((id) => (
          <button key={id} type="button" onClick={() => onChange(value.filter((x) => x !== id))}
            className="text-[11px] px-2 py-0.5 rounded-full bg-[var(--hover)] text-[var(--ink)] hover:bg-[var(--danger-soft)]" title="Remove">
            {options.find((o) => o.id === id)?.label || id} ×
          </button>
        ))}
      </div>
    </div>
  );
}

function CombinedLedger({ clients, vendors, projects, accounts, fy, fromDate, toDate }) {
  const [sel, setSel] = useState({ project_ids: [], vendor_ids: [], client_ids: [], account_ids: [] });
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const any = Object.values(sel).some((v) => v.length);
  useEffect(() => {
    if (!any) { setData(null); return; }
    const p = new URLSearchParams();
    Object.entries(sel).forEach(([k, v]) => v.length && p.set(k, v.join(",")));
    if (fromDate || toDate) { if (fromDate) p.set("from_date", fromDate); if (toDate) p.set("to_date", toDate); }
    else if (fy) p.set("fy", fy);
    setLoading(true);
    api.get(`/accounting/ledger/combined?${p.toString()}`).then(({ data: d }) => setData(d))
      .catch((e) => toast.error(e?.response?.data?.detail || "Could not load the ledger"))
      .finally(() => setLoading(false));
  }, [sel, fy, fromDate, toDate]);   // eslint-disable-line react-hooks/exhaustive-deps
  const accountCols = data ? [...new Set(data.by_vendor.flatMap((v) => Object.keys(v.accounts)))] : [];
  const set = (k) => (v) => setSel((s0) => ({ ...s0, [k]: v }));
  return (
    <div className="space-y-4" data-testid="combined-ledger">
      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
        <MultiPick label="Project" testid="combined-projects" value={sel.project_ids} onChange={set("project_ids")} options={projects.map((x) => ({ id: x.id, label: x.name }))} />
        <MultiPick label="Vendor" testid="combined-vendors" value={sel.vendor_ids} onChange={set("vendor_ids")} options={vendors.map((x) => ({ id: x.id, label: x.name }))} />
        <MultiPick label="Client" testid="combined-clients" value={sel.client_ids} onChange={set("client_ids")} options={clients.map((x) => ({ id: x.id, label: x.name }))} />
        <MultiPick label="Account" testid="combined-accounts" value={sel.account_ids} onChange={set("account_ids")}
          options={accounts.filter((a) => ["income", "expense"].includes(a.type) && a.active !== false).map((a) => ({ id: a.id, label: a.name }))} />
      </div>
      <p className="text-[11px] text-[var(--ink-3)]">Pick any mix: a project plus several vendors shows what each vendor brought in on that project. Choices of the same kind are added together; different kinds narrow the result.</p>
      {!any && <div className="text-sm text-[var(--ink-3)] py-6 text-center border border-dashed border-[var(--line)] rounded-md">Choose at least one project, vendor, client or account.</div>}
      {loading && <div className="overline">LOADING…</div>}
      {data && !loading && (
        <>
          <div className="grid grid-cols-3 gap-3">
            <KPI label="Income" value={CURRENCY(data.totals.income)} Icon={ArrowDown} tint="#1D633E" />
            <KPI label="Expense" value={CURRENCY(data.totals.expense)} Icon={ArrowUp} tint="#B22B22" />
            <KPI label="Net" value={CURRENCY(data.totals.net)} Icon={ChartLine} tint="#0A0A0A" />
          </div>
          {data.by_vendor.length > 0 && (
            <div className="border border-[var(--line)] overflow-x-auto rounded-md">
              <table className="w-full text-sm" data-testid="combined-by-vendor">
                <thead className="bg-[var(--surface-2)]"><tr className="overline text-left">
                  <th className="p-2">By vendor</th>{accountCols.map((c) => <th key={c} className="p-2 text-right">{c}</th>)}<th className="p-2 text-right">Income</th><th className="p-2 text-right">Expense</th>
                </tr></thead>
                <tbody>{data.by_vendor.map((v) => (
                  <tr key={v.vendor_id || "none"} className="border-t border-[var(--line-soft)]">
                    <td className="p-2 font-semibold">{v.vendor_name}</td>
                    {accountCols.map((c) => <td key={c} className="p-2 text-right tabular-nums">{v.accounts[c] ? CURRENCY(v.accounts[c]) : "—"}</td>)}
                    <td className="p-2 text-right tabular-nums text-[var(--success)]">{CURRENCY(v.income)}</td>
                    <td className="p-2 text-right tabular-nums">{v.expense ? CURRENCY(v.expense) : "—"}</td>
                  </tr>))}</tbody>
              </table>
            </div>
          )}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="border border-[var(--line)] rounded-md overflow-hidden"><table className="w-full text-sm" data-testid="combined-by-project">
              <thead className="bg-[var(--surface-2)]"><tr className="overline text-left"><th className="p-2">By project</th><th className="p-2 text-right">Income</th><th className="p-2 text-right">Expense</th></tr></thead>
              <tbody>{data.by_project.map((x) => <tr key={x.project_id || "none"} className="border-t border-[var(--line-soft)]"><td className="p-2">{x.project_name}</td><td className="p-2 text-right tabular-nums">{CURRENCY(x.income)}</td><td className="p-2 text-right tabular-nums">{x.expense ? CURRENCY(x.expense) : "—"}</td></tr>)}</tbody>
            </table></div>
            <div className="border border-[var(--line)] rounded-md overflow-hidden"><table className="w-full text-sm" data-testid="combined-by-account">
              <thead className="bg-[var(--surface-2)]"><tr className="overline text-left"><th className="p-2">By account</th><th className="p-2 text-right">Amount</th></tr></thead>
              <tbody>{data.by_account.map((x) => <tr key={x.account_id} className="border-t border-[var(--line-soft)]"><td className="p-2">{x.account_name}<span className="text-[10px] text-[var(--ink-3)] ml-1">{x.type}</span></td><td className="p-2 text-right tabular-nums">{CURRENCY(x.amount)}</td></tr>)}</tbody>
            </table></div>
          </div>
          <div className="border border-[var(--line)] overflow-x-auto rounded-md"><table className="w-full text-sm min-w-[720px]">
            <thead className="bg-[var(--surface-2)]"><tr className="overline text-left"><th className="p-2">Date</th><th className="p-2">Entry</th><th className="p-2">Project</th><th className="p-2">Vendor / client</th><th className="p-2 text-right">Income</th><th className="p-2 text-right">Expense</th></tr></thead>
            <tbody>{data.entries.map((e) => (
              <tr key={e.id} className="border-t border-[var(--line-soft)]">
                <td className="p-2 text-xs whitespace-nowrap">{formatDate(e.date)}</td>
                <td className="p-2"><div>{e.narration}</div><div className="text-[10px] text-[var(--ink-3)]">{sourceLabel(e.source)}{e.share < 1 ? ` · ${Math.round(e.share * 100)}% of this receipt is for the chosen project(s)` : ""}</div></td>
                <td className="p-2 text-xs">{e.project || "—"}</td>
                <td className="p-2 text-xs">{e.vendor || e.client || "—"}</td>
                <td className="p-2 text-right tabular-nums">{e.income ? CURRENCY(e.income) : "—"}</td>
                <td className="p-2 text-right tabular-nums">{e.expense ? CURRENCY(e.expense) : "—"}</td>
              </tr>))}
              {data.entries.length === 0 && <tr><td colSpan={6} className="p-8 text-center text-[var(--ink-3)]">Nothing booked for this selection in this period.</td></tr>}
            </tbody>
          </table></div>
        </>
      )}
    </div>
  );
}

function LedgersView({ clients, vendors, employees, projects, accounts = [], fy, fromDate, toDate }) {
  const [entityType, setEntityType] = useState("person");
  const [entityId, setEntityId] = useState("");
  const [ledger, setLedger] = useState(null);
  const [loading, setLoading] = useState(false);
  const [people, setPeople] = useState([]);
  useEffect(() => {
    api.get("/accounting/people").then(({ data }) => setPeople(data.people || [])).catch(() => setPeople([]));
  }, []);
  const personLabel = (p) => {
    const roles = [...new Set(p.roles.map((r) => r.label))].join(", ");
    const owed = p.roles.filter((r) => r.account_id && Math.abs(Number(r.outstanding || 0)) > 0.004)
      .map((r) => `${r.label === "Lender" ? "you owe" : r.label === "Money held for" ? "you hold" : "owes you"} ${formatINR(Math.abs(r.outstanding))}`);
    return `${p.name} · ${roles}${owed.length ? ` · ${owed.join(", ")}` : ""}`;
  };

  const options = {
    person:   people.map((p) => ({ id: p.key, label: personLabel(p) })),
    client:   clients.map((c) => ({ id: c.id, label: c.name })),
    vendor:   vendors.map((v) => ({ id: v.id, label: v.name })),
    employee: employees.map((e) => ({ id: e.id, label: `${empName(e)}${e.employee_id ? ` · ${e.employee_id}` : ""}` })),
    project:  projects.map((p) => ({ id: p.id, label: p.name })),
  }[entityType] || [];

  useEffect(() => { setEntityId(""); setLedger(null); }, [entityType]);

  useEffect(() => {
    if (!entityId || entityType === "combined") { setLedger(null); return; }
    const cfg = ENTITY_TYPES.find((e) => e.id === entityType);
    const params = new URLSearchParams();
    if (fromDate || toDate) {
      if (fromDate) params.set("from_date", fromDate);
      if (toDate)   params.set("to_date", toDate);
    } else if (fy) {
      params.set("fy", fy);
    }
    if (entityType === "person") params.set("key", entityId);
    const qs = params.toString() ? `?${params.toString()}` : "";
    setLoading(true);
    api.get(entityType === "person" ? `${cfg.endpoint}${qs}` : `${cfg.endpoint}/${entityId}${qs}`)
      .then(({ data }) => setLedger(data))
      .finally(() => setLoading(false));
  }, [entityType, entityId, fy, fromDate, toDate]);

  return (
    <div className="space-y-4" data-testid="ledgers-tab">
      <div className="flex items-center gap-3 flex-wrap">
        <span className="overline">LEDGER FOR</span>
        <div className="flex border border-[var(--line)] rounded-none overflow-hidden">
          {ENTITY_TYPES.map((e) => (
            <button
              key={e.id}
              onClick={() => setEntityType(e.id)}
              data-testid={`ledger-type-${e.id}`}
              className={`px-3 py-1.5 text-xs ${entityType === e.id ? "bg-[var(--accent)] text-white" : "text-[var(--ink-2)] hover:bg-[var(--hover)]"}`}
            >{e.label}</button>
          ))}
          <button onClick={() => setEntityType("combined")} data-testid="ledger-type-combined"
            className={`px-3 py-1.5 text-xs ${entityType === "combined" ? "bg-[var(--accent)] text-white" : "text-[var(--ink-2)] hover:bg-[var(--hover)]"}`}>
            Combined
          </button>
        </div>
        {entityType !== "combined" && <SearchSelect aria-label={`Choose ${ENTITY_TYPES.find((e) => e.id === entityType)?.label || "entry"}`}
          value={entityId}
          onChange={(e) => setEntityId(e.target.value)}
          className="input-flat text-sm min-w-[280px]"
          data-testid="ledger-entity-select"
        >
          <option value="">Select {ENTITY_TYPES.find((e) => e.id === entityType)?.label}…</option>
          {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </SearchSelect>}
      </div>
      {entityType === "combined" && (
        <CombinedLedger clients={clients} vendors={vendors} projects={projects} accounts={accounts}
          fy={fy} fromDate={fromDate} toDate={toDate} />
      )}

      {loading && <div className="overline">LOADING LEDGER…</div>}
      {!loading && !ledger && entityId && <div className="text-sm text-[var(--ink-3)]">No data.</div>}
      {!loading && ledger && (
        <div className="space-y-4" data-testid="ledger-body">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-sm">
            <div className="card-flat"><div className="overline">Opening</div>
              <div className="font-mono text-lg" data-testid="ledger-opening">{CURRENCY(ledger.opening_balance)}</div></div>
            <div className="card-flat"><div className="overline">Inflow</div>
              <div className="font-mono text-lg text-[var(--success)]" data-testid="ledger-inflow">{CURRENCY(ledger.inflow)}</div></div>
            <div className="card-flat"><div className="overline">Outflow</div>
              <div className="font-mono text-lg text-[var(--danger)]" data-testid="ledger-outflow">{CURRENCY(ledger.outflow)}</div></div>
            <div className="card-flat"><div className="overline">Closing</div>
              <div className="font-mono text-lg" data-testid="ledger-closing">{CURRENCY(ledger.closing_balance)}</div></div>
          </div>

          {ledger.entity_type === "person" && (
            <div className="flex flex-wrap gap-2" data-testid="person-roles">
              {(ledger.roles || []).map((r, i) => (
                <span key={i} className="text-xs border border-[var(--line)] rounded-md px-2 py-1 bg-[var(--surface-2)]">
                  <b>{r.label}</b>{r.account_name ? ` · ${r.account_name}` : ""}
                  {r.account_id && Math.abs(Number(r.outstanding || 0)) > 0.004
                    ? ` · ${formatINR(Math.abs(r.outstanding))} ${r.label === "Lender" ? "you owe" : r.label === "Money held for" ? "you hold" : "owed to you"}`
                    : r.account_id ? " · settled" : ""}
                </span>
              ))}
            </div>
          )}
          {ledger.entity_type === "project" && (
            <div className="grid grid-cols-3 gap-2 text-sm">
              <div className="card-flat"><div className="overline">Revenue</div>
                <div className="font-mono">{CURRENCY(ledger.revenue)}</div></div>
              <div className="card-flat"><div className="overline">Expense</div>
                <div className="font-mono">{CURRENCY(ledger.expense)}</div></div>
              <div className="card-flat"><div className="overline">Project Profit</div>
                <div className="font-mono">{CURRENCY(ledger.profit)}</div></div>
            </div>
          )}

          <div className="card-flat">
            <div className="overline mb-2">{ledger.period?.label || "PERIOD"} · {ledger.entries?.length || 0} ENTRIES</div>
            <div className="overflow-x-auto"><table className="w-full text-sm">
              <thead className="text-[var(--ink-2)] border-b border-[var(--line-soft)]">
                <tr>
                  <th className="text-left py-1.5">Date</th>
                  <th className="text-left py-1.5">Narration</th>
                  <th className="text-left py-1.5">Source</th>
                  <th className="text-right py-1.5">Inflow</th>
                  <th className="text-right py-1.5">Outflow</th>
                  <th className="text-right py-1.5">Balance</th>
                </tr>
              </thead>
              <tbody>
                {(ledger.entries || []).length === 0 && (
                  <tr><td colSpan="6" className="text-[var(--ink-3)] py-3 italic">No transactions in period.</td></tr>
                )}
                {(ledger.entries || []).map((e) => (
                  <tr key={e.id} className="border-b border-[var(--hover)]" data-testid="ledger-row">
                    <td className="py-1.5 font-mono text-xs">{formatDate(e.date)}</td>
                    <td className="py-1.5">{e.narration}</td>
                    <td className="py-1.5 text-xs text-[var(--ink-2)]">{e.source || "-"}</td>
                    <td className="py-1.5 text-right font-mono text-[var(--success)]">{e.inflow ? CURRENCY(e.inflow) : "-"}</td>
                    <td className="py-1.5 text-right font-mono text-[var(--danger)]">{e.outflow ? CURRENCY(e.outflow) : "-"}</td>
                    <td className="py-1.5 text-right font-mono font-semibold">{CURRENCY(e.balance)}</td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          </div>
        </div>
      )}
    </div>
  );
}


// ================================================================
// Validation Report — Admin-only accounting vs legacy diff report
// ================================================================
// Health check in plain words. The old screen compared the books with a
// pre-migration calculation (milestones only) and showed a red REVIEW whenever
// money came in any other way; that comparison is no longer shown.
function ValidationReport({ data }) {
  if (!data) return <div className="overline">LOADING HEALTH CHECK…</div>;
  if (data.error) return <div className="card-flat text-[var(--danger)]">{data.error}</div>;
  const paidWithoutPayment = data.diagnostics?.orphan_paid_invoices || [];
  const unlinkedIncome = data.diagnostics?.orphan_income_je || [];
  const clean = paidWithoutPayment.length === 0;
  return (
    <div className="space-y-4" data-testid="validation-tab">
      <div className={`p-4 border rounded-md ${clean ? "border-[var(--success)] bg-[var(--success-soft)]" : "border-[var(--warning)] bg-[var(--warning-soft)]"}`} data-testid="health-verdict">
        <div className="overline">{clean ? "ALL CLEAR" : "NEEDS A LOOK"}</div>
        <div className="text-sm mt-1">
          {clean
            ? "Every invoice marked paid has its payment in the books."
            : `${paidWithoutPayment.length} invoice${paidWithoutPayment.length === 1 ? " is" : "s are"} marked paid with no payment recorded, so the money is missing from Cash & Bank and income.`}
        </div>
        <div className="text-xs text-[var(--ink-2)] mt-2">{data.period?.label}</div>
      </div>
      <div className="card-flat">
        <div className="overline mb-2">IN THE BOOKS FOR THIS PERIOD</div>
        <div className="overflow-x-auto"><table className="w-full text-sm">
          <tbody>
            <tr><td>Income</td><td className="text-right font-mono">{CURRENCY(data.accounting?.income)}</td></tr>
            <tr><td>Expenses</td><td className="text-right font-mono">{CURRENCY(data.accounting?.expense)}</td></tr>
            <tr className="border-t"><td className="font-semibold">Profit</td><td className="text-right font-mono font-semibold">{CURRENCY(data.accounting?.profit)}</td></tr>
            <tr><td className="text-[var(--ink-2)]">Entries recorded</td><td className="text-right font-mono text-xs">{data.accounting?.je_count}</td></tr>
          </tbody>
        </table></div>
      </div>
      {paidWithoutPayment.length > 0 && (
        <div className="card-flat" data-testid="paid-without-payment">
          <div className="overline mb-1">INVOICES MARKED PAID, BUT NO PAYMENT RECORDED</div>
          <p className="text-xs text-[var(--ink-2)] mb-2">
            Open Invoices, set each one back to Sent, add it to Collections Due and record the payment there, so it reaches Cash & Bank, income and the client&apos;s account.
          </p>
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead className="text-[var(--ink-2)] border-b border-[var(--line-soft)]">
              <tr><th className="text-left py-1">Invoice</th><th className="text-left py-1">Date</th><th className="text-right py-1">Amount</th></tr>
            </thead>
            <tbody>
              {paidWithoutPayment.map((i) => (
                <tr key={i.id} className="border-b border-[var(--hover)]">
                  <td className="py-1">{i.invoice_number || "Invoice without a number"}</td>
                  <td className="py-1 text-xs">{i.issue_date ? formatDate(i.issue_date) : "-"}</td>
                  <td className="py-1 text-right font-mono">{CURRENCY(i.total)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      )}
      {unlinkedIncome.length > 0 && (
        <div className="card-flat" data-testid="unlinked-income">
          <div className="overline mb-1">INCOME WITH NO CLIENT OR PROJECT</div>
          <p className="text-xs text-[var(--ink-2)] mb-2">
            Fine for bank interest or one-off income. If one of these is a client&apos;s fee, open it in the Daybook and add the client or project, so their account shows it.
          </p>
          <div className="overflow-x-auto"><table className="w-full text-sm">
            <thead className="text-[var(--ink-2)] border-b border-[var(--line-soft)]">
              <tr><th className="text-left py-1">Date</th><th className="text-left py-1">Description</th><th className="text-right py-1">Amount</th></tr>
            </thead>
            <tbody>
              {unlinkedIncome.map((e) => (
                <tr key={e.id} className="border-b border-[var(--hover)]">
                  <td className="py-1 text-xs">{formatDate(e.date)}</td>
                  <td className="py-1">{e.narration || "-"}</td>
                  <td className="py-1 text-right font-mono">{CURRENCY(e.total)}</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      )}
    </div>
  );
}

