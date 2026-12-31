import { useCallback, useEffect, useMemo, useState } from "react";
import api from "../lib/api";
import { PERIOD_PRESETS, computeRange, periodLabel } from "../lib/period";
import { downloadFile } from "../lib/download";
import { errText } from "../lib/errors";
import { toast } from "sonner";
import { empName, formatDate, formatINR, plainEntryText } from "../lib/format";
import { TransactionDetail } from "./TransactionDetail";
import {
  MagnifyingGlass, ArrowDown, ArrowUp, ArrowsLeftRight,
  CaretRight, DownloadSimple, Printer, FunnelSimple, X,
} from "@phosphor-icons/react";
import SearchSelect from "./SearchSelect";

const CURRENCY = (n) =>
  formatINR(n);

const PAGE_SIZE = 100;

function classify(entry) {
  const lines = entry.lines || [];
  const src = entry.source || "";
  const hasIncome = lines.some((l) => l.account_type === "income" && (l.credit || 0) > 0);
  const hasExpense = lines.some((l) => l.account_type === "expense" && (l.debit || 0) > 0);
  if (hasIncome || ["income", "invoice_payment", "milestone_payment", "commission_income"].includes(src)) return "in";
  if (hasExpense || src === "expense") return "out";
  return "je";
}

// Daybook — a single-place, plain-language transaction timeline.
// Reuses GET /journal-entries (server-side date/entity filters + pagination).
// Money-in/out totals + party resolution are computed on the client.
export const Daybook = ({ accounts = [], clients = [], vendors = [], projects = [], employees = [] }) => {
  const [preset, setPreset] = useState("month");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [q, setQ] = useState("");
  const [typeFilter, setTypeFilter] = useState("all");
  const [accountId, setAccountId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [clientId, setClientId] = useState("");
  const [vendorId, setVendorId] = useState("");
  const [showFilters, setShowFilters] = useState(false);
  const [entries, setEntries] = useState([]);
  const [total, setTotal] = useState(0);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [detail, setDetail] = useState(null);

  const nameMaps = useMemo(() => {
    const m = (arr, key = "name") => Object.fromEntries((arr || []).map((x) => [x.id, x[key]]));
    return {
      client: m(clients),
      vendor: m(vendors),
      project: m(projects),
      employee: Object.fromEntries((employees || []).map((employee) => [employee.id, empName(employee)])),
    };
  }, [clients, vendors, projects, employees]);

  const rangeQs = useCallback((withPagination = true) => {
    const r = computeRange(preset);
    const fromDate = r ? r.from : from;
    const toDate = r ? r.to : to;
    const params = new URLSearchParams();
    if (preset === "all") params.set("fy", "all");
    if (fromDate) params.set("from_date", fromDate);
    if (toDate) params.set("to_date", toDate);
    if (accountId) params.set("account_id", accountId);
    if (projectId) params.set("project_id", projectId);
    if (clientId) params.set("client_id", clientId);
    if (vendorId) params.set("vendor_id", vendorId);
    if (withPagination) {
      params.set("limit", String(PAGE_SIZE));
      params.set("offset", String(offset));
    }
    return params.toString() ? `?${params.toString()}` : "";
  }, [preset, from, to, accountId, projectId, clientId, vendorId, offset]);

  const load = useCallback(() => {
    setLoading(true);
    api
      .get(`/journal-entries${rangeQs(true)}`)
      .then(({ data }) => {
        // The API returns a paginated dict when limit/offset are set.
        if (data && typeof data === "object" && Array.isArray(data.items)) {
          setEntries(data.items);
          setTotal(data.total || 0);
        } else if (Array.isArray(data)) {
          setEntries(data);
          setTotal(data.length);
        } else {
          setEntries([]);
          setTotal(0);
        }
      })
      .finally(() => setLoading(false));
  }, [rangeQs]);

  useEffect(() => { load(); }, [load]);

  // Reset offset when filters change (except when offset itself changed).
  useEffect(() => { setOffset(0); }, [preset, from, to, accountId, projectId, clientId, vendorId, typeFilter]);

  const clearFilters = () => {
    setAccountId(""); setProjectId(""); setClientId(""); setVendorId("");
    setTypeFilter("all"); setQ("");
  };

  const activeFilterCount = [accountId, projectId, clientId, vendorId].filter(Boolean).length +
    (typeFilter !== "all" ? 1 : 0);

  const exportCsv = () => {
    downloadFile(`/journal-entries.csv${rangeQs(false)}`, `daybook-${preset}.csv`).catch((e) => toast.error(errText(e, "Could not export daybook CSV")));
  };

  const enriched = useMemo(() => {
    return entries.map((e) => {
      const dir = classify(e);
      const lines = e.lines || [];
      const incomeAcc = lines.filter((l) => l.account_type === "income").map((l) => l.account_name);
      const expenseAcc = lines.filter((l) => l.account_type === "expense").map((l) => l.account_name);
      let accountsLabel =
        dir === "in" ? incomeAcc.join(", ") : dir === "out" ? expenseAcc.join(", ") : "";
      if (!accountsLabel) accountsLabel = [...new Set(lines.map((l) => l.account_name))].join(", ");
      const party = [
        nameMaps.client[e.client_id],
        nameMaps.vendor[e.vendor_id],
        nameMaps.project[e.project_id],
        nameMaps.employee[e.employee_id],
      ]
        .filter(Boolean)
        .join(" · ");
      return { ...e, _dir: dir, _accounts: accountsLabel, _party: party };
    });
  }, [entries, nameMaps]);

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase();
    const num = term.replace(/[₹,\s]/g, "");
    return enriched.filter((e) => {
      if (typeFilter !== "all" && e._dir !== typeFilter) return false;
      if (!term) return true;
      const hay = `${e.narration || ""} ${e.reference || ""} ${e.source || ""} ${e._party} ${e._accounts}`.toLowerCase();
      const amountMatch = num && String(e.total).includes(num);
      return hay.includes(term) || amountMatch;
    });
  }, [enriched, q, typeFilter]);

  const totals = useMemo(() => {
    let inc = 0, out = 0;
    for (const e of filtered) {
      if (e._dir === "in") inc += Number(e.total) || 0;
      else if (e._dir === "out") out += Number(e.total) || 0;
    }
    return { inc, out, count: filtered.length };
  }, [filtered]);

  const pageStart = offset + 1;
  const pageEnd = Math.min(offset + entries.length, total);
  const hasMore = offset + entries.length < total;

  return (
    <div className="space-y-4" data-testid="daybook-tab">
      {/* Toolbar */}
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div className="overline">DAYBOOK · {periodLabel(preset, from, to)}</div>
        <div className="flex items-center gap-2">
          <button onClick={exportCsv} className="btn-ghost text-xs" data-testid="daybook-export-csv">
            <DownloadSimple size={12} /> Export CSV
          </button>
          <button onClick={() => window.print()} className="btn-ghost text-xs print:hidden" data-testid="daybook-print">
            <Printer size={12} /> Print
          </button>
        </div>
      </div>

      {/* Summary */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className="card-flat" data-testid="daybook-summary-count">
          <div className="overline">{periodLabel(preset, from, to)}</div>
          <div className="font-display font-bold text-3xl">{loading ? "…" : total}</div>
          <div className="text-xs text-[var(--ink-2)]">transactions</div>
        </div>
        <div className="card-flat" data-testid="daybook-summary-in">
          <div className="overline text-[var(--success)]">MONEY IN (this page)</div>
          <div className="font-display font-bold text-3xl text-[var(--success)]">{CURRENCY(totals.inc)}</div>
        </div>
        <div className="card-flat" data-testid="daybook-summary-out">
          <div className="overline text-[var(--danger)]">MONEY OUT (this page)</div>
          <div className="font-display font-bold text-3xl text-[var(--danger)]">{CURRENCY(totals.out)}</div>
        </div>
      </div>

      {/* Controls */}
      <div className="card-flat space-y-3">
        <div className="flex flex-wrap gap-1.5 items-center" data-testid="daybook-presets">
          {PERIOD_PRESETS.map((p) => (
            <button
              key={p.id}
              onClick={() => setPreset(p.id)}
              data-testid={`daybook-preset-${p.id}`}
              className={`px-3 py-1 text-xs rounded-full border transition-colors ${
                preset === p.id
                  ? "bg-[var(--ink)] text-white border-[var(--ink)]"
                  : "bg-white text-[var(--ink-2)] border-[var(--line)] hover:border-[var(--accent)]"
              }`}
            >
              {p.label}
            </button>
          ))}
          <button
            onClick={() => setShowFilters((s) => !s)}
            className={`ml-auto px-3 py-1 text-xs rounded-full border flex items-center gap-1 transition-colors ${
              showFilters || activeFilterCount > 0
                ? "bg-[var(--accent)] text-white border-[var(--accent)]"
                : "bg-white text-[var(--ink-2)] border-[var(--line)] hover:border-[var(--accent)]"
            }`}
            data-testid="daybook-toggle-filters"
          >
            <FunnelSimple size={12} /> Filters
            {activeFilterCount > 0 && (
              <span className="ml-1 bg-white text-[var(--accent-strong)] rounded-full px-1.5 text-[10px] font-bold">{activeFilterCount}</span>
            )}
          </button>
        </div>
        {preset === "custom" && (
          <div className="flex items-center gap-2 text-xs">
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className="input-flat" aria-label="From date" data-testid="daybook-from" />
            <span className="text-[var(--ink-3)]">→</span>
            <input type="date" value={to} onChange={(e) => setTo(e.target.value)} className="input-flat" aria-label="To date" data-testid="daybook-to" />
          </div>
        )}
        {showFilters && (
          <div className="grid grid-cols-1 md:grid-cols-4 gap-2 text-xs" data-testid="daybook-filter-panel">
            <SearchSelect className="input-flat" value={accountId} onChange={(e) => setAccountId(e.target.value)} data-testid="daybook-account-filter">
              <option value="">All accounts</option>
              {accounts.filter((a) => a.active !== false).map((a) => (
                <option key={a.id} value={a.id}>{a.name}</option>
              ))}
            </SearchSelect>
            <SearchSelect className="input-flat" value={projectId} onChange={(e) => setProjectId(e.target.value)} data-testid="daybook-project-filter">
              <option value="">All projects</option>
              {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </SearchSelect>
            <SearchSelect className="input-flat" value={clientId} onChange={(e) => setClientId(e.target.value)} data-testid="daybook-client-filter">
              <option value="">All clients</option>
              {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </SearchSelect>
            <SearchSelect className="input-flat" value={vendorId} onChange={(e) => setVendorId(e.target.value)} data-testid="daybook-vendor-filter">
              <option value="">All vendors</option>
              {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
            </SearchSelect>
            {activeFilterCount > 0 && (
              <button onClick={clearFilters} className="btn-ghost text-xs md:col-span-4 justify-self-end" data-testid="daybook-clear-filters">
                <X size={12} /> Clear filters
              </button>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[220px]">
            <MagnifyingGlass size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--ink-3)]" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder='Try "Rent", "Tea", a name, a project, or 30000…'
              className="input-flat w-full !pl-9"
              data-testid="daybook-search"
            />
          </div>
          <div className="flex gap-1" data-testid="daybook-type-filter">
            {[
              { id: "all", label: "All" },
              { id: "in", label: "Money In" },
              { id: "out", label: "Money Out" },
            ].map((t) => (
              <button
                key={t.id}
                onClick={() => setTypeFilter(t.id)}
                data-testid={`daybook-type-${t.id}`}
                className={`px-3 py-1 text-xs border transition-colors ${
                  typeFilter === t.id
                    ? "bg-[var(--accent)] text-white border-[var(--accent)]"
                    : "bg-white text-[var(--ink-2)] border-[var(--line)] hover:border-[var(--accent)]"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Timeline table */}
      <div className="border border-[var(--line)] overflow-x-auto table-scroll rounded-md" data-testid="daybook-scroll">
        <table className="w-full text-sm">
          <thead className="bg-[var(--surface-2)] text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">
            <tr>
              <th className="p-3 text-left">Date</th>
              <th className="p-3 text-left">Type</th>
              <th className="p-3 text-left">Description</th>
              <th className="p-3 text-left">Account</th>
              <th className="p-3 text-left">Party / Project</th>
              <th className="p-3 text-right">Amount</th>
              <th className="p-3"></th>
            </tr>
          </thead>
          <tbody data-testid="daybook-rows">
            {filtered.map((e) => (
              <tr
                key={e.id}
                onClick={() => setDetail(e)}
                className="border-t border-[var(--line-soft)] hover:bg-[var(--surface-2)] cursor-pointer"
                data-testid={`daybook-row-${e.id}`}
              >
                <td className="p-3 font-mono text-xs whitespace-nowrap">{formatDate(e.date)}</td>
                <td className="p-3"><DirBadge dir={e._dir} /></td>
                <td className="p-3 max-w-[280px]">
                  <div className="truncate">{plainEntryText(e.narration) || "—"}</div>
                  {e.reference && <div className="text-[10px] text-[var(--ink-3)] font-mono">Ref: {e.reference}</div>}
                </td>
                <td className="p-3 text-xs text-[var(--ink-2)] max-w-[180px] truncate">{e._accounts || "—"}</td>
                <td className="p-3 text-xs text-[var(--ink-2)] max-w-[180px] truncate">{e._party || "—"}</td>
                <td className={`p-3 text-right font-mono font-semibold ${e._dir === "in" ? "text-[var(--success)]" : e._dir === "out" ? "text-[var(--danger)]" : ""}`}>
                  {CURRENCY(e.total)}
                </td>
                <td className="p-3 text-[var(--line-strong)]"><CaretRight size={14} /></td>
              </tr>
            ))}
            {!loading && filtered.length === 0 && (
              <tr>
                <td colSpan={7} className="p-10 text-center text-[var(--ink-3)]">
                  {entries.length === 0 ? "No transactions in this period." : "No matches — try a different search or period."}
                </td>
              </tr>
            )}
            {loading && <tr><td colSpan={7} className="p-10 text-center overline">LOADING…</td></tr>}
          </tbody>
        </table>
      </div>

      {/* Pagination */}
      {total > 0 && (
        <div className="flex items-center justify-between text-xs text-[var(--ink-2)] print:hidden" data-testid="daybook-pagination">
          <div>Showing {pageStart}–{pageEnd} of {total}</div>
          <div className="flex gap-2">
            <button
              disabled={offset === 0 || loading}
              onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              className="btn-ghost text-xs disabled:opacity-40"
              data-testid="daybook-page-prev"
            >
              ← Prev
            </button>
            <button
              disabled={!hasMore || loading}
              onClick={() => setOffset(offset + PAGE_SIZE)}
              className="btn-ghost text-xs disabled:opacity-40"
              data-testid="daybook-page-next"
            >
              Next →
            </button>
          </div>
        </div>
      )}

      {detail && (
        <TransactionDetail entry={detail} onClose={() => setDetail(null)} onChanged={load} />
      )}
    </div>
  );
};

const DirBadge = ({ dir }) => {
  if (dir === "in")
    return <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-[var(--success)]"><ArrowDown size={12} /> IN</span>;
  if (dir === "out")
    return <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-[var(--danger)]"><ArrowUp size={12} /> OUT</span>;
  return <span className="inline-flex items-center gap-1 text-[10px] font-semibold text-[var(--accent-strong)]"><ArrowsLeftRight size={12} /> JE</span>;
};
