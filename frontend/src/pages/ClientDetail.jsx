import { useEffect, useState } from "react";
import { useParams, Link, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import api from "../lib/api";
import { errText } from "../lib/errors";
import { useAuth } from "../context/AuthContext";
import useMasterData from "../hooks/useMasterData";
import CommentsPanel from "../components/CommentsPanel";
import ActivityTimeline from "../components/ActivityTimeline";
import { formatDate, formatINR, statusLabel, plainEntryText } from "../lib/format";
import {
  ArrowLeft, PencilSimple, Archive, ArrowCounterClockwise, CaretRight, X, Warning, Plus, FilePdf,
} from "@phosphor-icons/react";
import { confirmAction } from "../lib/confirm";
import PdfPreviewModal from "../components/PdfPreview";

const TABS = ["Projects", "Invoices", "Ledger", "Activity"];
const inr = (n) => formatINR(n);

export default function ClientDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { hasPerm } = useAuth();
  const { values } = useMasterData();
  const clientTypes = values("client_type", ["Individual", "Corporate"]);

  const [c, setC] = useState(null);
  const [tab, setTab] = useState("Projects");
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [form, setForm] = useState({});
  const [ledger, setLedger] = useState(null);
  const [ledgerErr, setLedgerErr] = useState("");
  const [err, setErr] = useState("");
  const [statementOpen, setStatementOpen] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const { data } = await api.get(`/clients/${id}`);
      setC(data);
    } catch {
      setNotFound(true);
    } finally { setLoading(false); }
  };
  useEffect(() => { load(); }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (tab !== "Ledger" || ledger || !hasPerm("finance.read")) return;
    api.get(`/accounting/ledger/client/${id}`)
      .then((r) => setLedger(r.data))
      .catch(() => setLedgerErr("Ledger unavailable."));
  }, [tab, id, ledger, hasPerm]);

  const openEdit = () => {
    setForm({ name: c.name || "", email: c.email || "", phone: c.phone || "",
              company: c.company || "", address: c.address || "",
              client_type: c.client_type || "", notes: c.notes || "" });
    setEditOpen(true);
  };

  const saveEdit = async (e) => {
    e.preventDefault(); setErr("");
    try {
      await api.patch(`/clients/${id}`, form);
      setEditOpen(false);
      load();
    } catch (ex) {
      setErr(errText(ex, "Save failed"));
    }
  };

  const toggleArchive = async () => {
    try {
      if (c.archived) {
        await api.post(`/clients/${id}/restore`);
        toast.success("Client restored");
      } else {
        if (!await confirmAction(`Archive “${c.name}”?`)) return;
        await api.post(`/clients/${id}/archive`);
        toast.success("Client archived");
      }
      load();
    } catch (ex) {
      toast.error(errText(ex, "Could not update client status"));
    }
  };

  if (loading) return <div className="overline">LOADING…</div>;
  if (notFound) return (
    <div className="text-center py-24">
      <div className="overline mb-2">404</div>
      <h1 className="font-display font-bold text-3xl mb-4">Client not found.</h1>
      <Link to="/clients" className="btn-primary inline-flex">Back to clients</Link>
    </div>
  );

  const s = c.summary || {};

  return (
    <div className="space-y-8" data-testid="client-detail">
      <Link to="/clients" className="inline-flex items-center gap-1 text-sm text-[var(--ink-2)] hover:text-[var(--ink)]">
        <ArrowLeft size={14} /> Back to clients
      </Link>

      <div className="flex items-start justify-between flex-wrap gap-4">
        <div>
          <div className="overline mb-2">
            CLIENT {c.client_type ? `· ${c.client_type}` : ""} {c.archived && <span className="ml-2 text-[9px] font-mono uppercase px-1.5 py-0.5 rounded bg-[var(--hover)] text-[var(--ink-3)]">ARCHIVED</span>}
          </div>
          <h1 className="font-display font-bold tracking-tight text-4xl">{c.name}</h1>
          <div className="mt-2 text-sm text-[var(--ink-2)] flex flex-wrap items-center gap-x-3 gap-y-1" data-testid="client-contact">
            {c.company && <span>{c.company}</span>}
            {c.phone && <a href={`tel:${c.phone}`} className="hover:text-[var(--accent-strong)]">{c.phone}</a>}
            {c.phone && String(c.phone).replace(/\D/g, "").length >= 10 && (
              <a href={`https://wa.me/${String(c.phone).replace(/\D/g, "").replace(/^(\d{10})$/, "91$1")}`} target="_blank" rel="noreferrer"
                 className="text-xs text-[var(--accent-strong)] hover:underline">WhatsApp</a>
            )}
            {c.email && <a href={`mailto:${c.email}`} className="hover:text-[var(--accent-strong)]">{c.email}</a>}
            {!c.phone && !c.email && hasPerm("clients.update") && (
              <button type="button" onClick={openEdit} className="text-xs text-[var(--ink-3)] hover:text-[var(--accent-strong)] underline-offset-2 hover:underline">
                Add phone or email
              </button>
            )}
          </div>
          {c.address && <div className="mt-1 text-sm text-[var(--ink-2)]">{c.address}</div>}
          {c.notes && <p className="mt-2 text-sm text-[var(--ink-2)] max-w-2xl border-l-2 border-[var(--line)] pl-3">{c.notes}</p>}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {hasPerm("finance.read") && (
            <button onClick={() => setStatementOpen(true)} className="btn-ghost" data-testid="client-statement-pdf">
              <FilePdf size={14} /> Statement PDF
            </button>
          )}
          {hasPerm("projects.create") && !c.archived && (
            <button onClick={() => navigate(`/projects?client=${c.id}`)} className="btn-ghost" data-testid="client-new-project">
              <Plus size={14} /> New project
            </button>
          )}
          {hasPerm("quotations.create") && !c.archived && (
            <button onClick={() => navigate(`/quotations?client=${c.id}`)} className="btn-primary" data-testid="client-new-quotation">
              <Plus size={14} /> New quotation
            </button>
          )}
          {hasPerm("clients.update") && (
            <>
              <button onClick={openEdit} className="btn-ghost" data-testid="client-edit-btn">
                <PencilSimple size={14} /> Edit
              </button>
              <button onClick={toggleArchive} className="btn-ghost" data-testid="client-archive-btn">
                {c.archived ? <><ArrowCounterClockwise size={14} /> Restore</> : <><Archive size={14} /> Archive</>}
              </button>
            </>
          )}
        </div>
      </div>

      {/* summary strip */}
      <div className="grid grid-cols-2 md:grid-cols-4 border-t border-l border-[var(--line)] kpi-grid">
        <Stat label="Projects" value={s.projects ?? 0} />
        <Stat label="Invoiced" value={inr(s.total_invoiced)} />
        <Stat label="Collected" value={inr(s.total_paid)} accent="#1D633E" />
        <Stat label="Outstanding" value={inr(s.outstanding)} accent={s.outstanding > 0 ? "#B22B22" : undefined} />
      </div>

      {/* tabs */}
      <div className="flex flex-wrap gap-1 border-b border-[var(--line)]">
        {TABS.filter((t) => t !== "Ledger" || hasPerm("finance.read")).map((t) => (
          <button key={t} onClick={() => setTab(t)}
            className={`px-4 py-2 text-sm font-semibold border-b-2 -mb-px transition ${
              tab === t ? "border-[var(--accent)] text-[var(--accent-strong)]" : "border-transparent text-[var(--ink-2)] hover:text-[var(--ink)]"
            }`}
            data-testid={`client-tab-${t}`}>
            {t}
            {t === "Projects" && (c.projects || []).length > 0 && <span className="ml-1.5 font-mono text-[10px] text-[var(--ink-3)]">{c.projects.length}</span>}
            {t === "Invoices" && (c.invoices || []).length > 0 && <span className="ml-1.5 font-mono text-[10px] text-[var(--ink-3)]">{c.invoices.length}</span>}
          </button>
        ))}
      </div>

      {tab === "Projects" && (
        <div className="space-y-2">
          {(c.projects || []).length === 0 && <Empty text="No projects for this client yet." />}
          {(c.projects || []).map((p) => (
            <button key={p.id} onClick={() => navigate(`/projects/${p.id}`)}
              className="w-full text-left border border-[var(--line)] rounded-lg p-4 hover:border-[var(--ink)] transition flex items-center justify-between"
              data-testid={`client-project-${p.id}`}>
              <div>
                <div className="font-semibold">{p.name}</div>
                <div className="text-xs text-[var(--ink-2)] mt-0.5">{p.project_type} · {p.stage}</div>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-right"><span className="block font-mono text-sm font-semibold">{inr(p.budget)}</span><span className="block text-[10px] text-[var(--ink-3)]">Budget</span></span>
                <CaretRight size={12} />
              </div>
            </button>
          ))}
        </div>
      )}

      {tab === "Invoices" && (
        <div className="space-y-2">
          {(c.invoices || []).length === 0 && <Empty text="No invoices for this client yet." />}
          {(c.invoices || []).map((i) => (
            <div key={i.id} onClick={() => navigate(`/invoices?q=${encodeURIComponent(i.number || "")}`)}
              role="button" tabIndex={0} onKeyDown={(e) => { if (e.key === "Enter") navigate(`/invoices?q=${encodeURIComponent(i.number || "")}`); }}
              className="border border-[var(--line)] rounded-md p-4 flex items-center justify-between hover:border-[var(--ink)] cursor-pointer transition">
              <div>
                <div className="font-mono font-semibold text-sm">{i.number}</div>
                <div className="text-xs text-[var(--ink-2)] mt-0.5">{i.doc_type} · {i.project_name || "—"} · Due {formatDate(i.due_date)}</div>
              </div>
              <div className="flex items-center gap-3">
                <span className="font-mono font-semibold">{inr(i.total)}</span>
                <span className={`status-chip chip-${i.status}`}>{statusLabel(i.status)}</span>
              </div>
            </div>
          ))}
        </div>
      )}

      {tab === "Ledger" && hasPerm("finance.read") && (
        <div className="space-y-4">
          {ledgerErr && <Empty text={ledgerErr} />}
          {!ledger && !ledgerErr && <div className="overline">LOADING LEDGER…</div>}
          {ledger && (
            <>
              <div className="grid grid-cols-2 md:grid-cols-4 border-t border-l border-[var(--line)] kpi-grid">
                <Stat label="Opening" value={inr(ledger.opening_balance)} />
                <Stat label="Inflow" value={inr(ledger.inflow)} accent="#1D633E" />
                <Stat label="Outflow" value={inr(ledger.outflow)} accent="#B22B22" />
                <Stat label="Closing" value={inr(ledger.closing_balance)} />
              </div>
              <div className="border border-[var(--line)] overflow-x-auto">
                <table className="w-full">
                  <thead className="bg-[var(--surface-2)] border-b border-[var(--line)]">
                    <tr className="text-left">
                      <th className="px-4 py-2.5 overline">Date</th>
                      <th className="px-4 py-2.5 overline">Narration</th>
                      <th className="px-4 py-2.5 overline text-right">In</th>
                      <th className="px-4 py-2.5 overline text-right">Out</th>
                      <th className="px-4 py-2.5 overline text-right">Balance</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(ledger.entries || []).map((e, i) => (
                      <tr key={i} className="border-b border-[var(--line-soft)]">
                        <td className="px-4 py-2 font-mono text-xs">{formatDate(e.date)}</td>
                        <td className="px-4 py-2 text-sm">{plainEntryText(e.narration || e.memo) || "—"}</td>
                        <td className="px-4 py-2 font-mono text-xs text-right text-[var(--success)]">{e.inflow ? inr(e.inflow) : "—"}</td>
                        <td className="px-4 py-2 font-mono text-xs text-right text-[var(--danger)]">{e.outflow ? inr(e.outflow) : "—"}</td>
                        <td className="px-4 py-2 font-mono text-xs text-right font-semibold">{inr(e.balance ?? e.running_balance)}</td>
                      </tr>
                    ))}
                    {(ledger.entries || []).length === 0 && (
                      <tr><td colSpan="5" className="p-6 text-center text-sm text-[var(--ink-2)]">No ledger entries yet.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      )}

      {tab === "Activity" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <CommentsPanel entityType="client" entityId={id} />
          <ActivityTimeline entityType="client" entityId={id} />
        </div>
      )}

      {/* edit modal */}
      {editOpen && (
        <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-6"
             onMouseDown={(e) => { if (e.target === e.currentTarget) setEditOpen(false); }}>
          <form onSubmit={saveEdit} className="bg-white border border-[var(--ink)] rounded-xl w-full max-w-lg p-6 space-y-3" data-testid="client-edit-modal">
            <div className="flex items-center justify-between">
              <div className="overline">EDIT CLIENT</div>
              <button type="button" onClick={() => setEditOpen(false)} aria-label="Close edit form" className="btn-ghost p-1"><X size={14} /></button>
            </div>
            <input required className="input-flat w-full" placeholder="Name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} data-testid="edit-client-name" />
            <div className="grid grid-cols-2 gap-3">
              <input className="input-flat" placeholder="Company" value={form.company} onChange={(e) => setForm({ ...form, company: e.target.value })} />
              <select aria-label="Client type" className="input-flat" value={form.client_type} onChange={(e) => setForm({ ...form, client_type: e.target.value })}>
                <option value="">Client type…</option>
                {clientTypes.map((t) => <option key={t}>{t}</option>)}
              </select>
              <input className="input-flat" placeholder="Email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
              <input className="input-flat" placeholder="Phone" value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </div>
            <input className="input-flat w-full" placeholder="Address" value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} />
            <textarea className="input-flat w-full" rows="2" placeholder="Notes" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
            {err && <div className="border border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)] text-xs px-3 py-2 flex items-center gap-2"><Warning size={12} /> {err}</div>}
            <button className="btn-primary w-full" data-testid="edit-client-save">Save changes</button>
          </form>
        </div>
      )}
      {statementOpen && <PdfPreviewModal path={`/clients/${id}/statement.pdf`}
        title={`Client statement · ${c.name}`} filename={`client-statement-${c.name || id}.pdf`}
        onClose={() => setStatementOpen(false)} />}
    </div>
  );
}

function Stat({ label, value, accent }) {
  return (
    <div className="border-r border-b border-[var(--line)] p-5">
      <div className="overline mb-2">{label}</div>
      <div className="font-display font-bold tracking-tight text-2xl tabular-nums" style={accent ? { color: accent } : undefined}>{value}</div>
    </div>
  );
}

function Empty({ text }) {
  return <p className="text-[var(--ink-2)] text-sm border border-dashed border-[var(--line)] rounded-md p-6 text-center">{text}</p>;
}
