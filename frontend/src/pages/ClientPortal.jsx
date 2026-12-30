import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router-dom";
import { CheckCircle, ArrowBendUpLeft, FileText, ArrowSquareOut, LockKey, Eye, FilePdf } from "@phosphor-icons/react";
import api, { API } from "../lib/api";
import { safeExternalUrl, safeFileUrl } from "../lib/url";
import { formatDate, formatINR, statusLabel } from "../lib/format";
import { statusMeta, fmtQty, partiesText, buildTree } from "../components/ffe/ffeConstants";
import FFEThumb from "../components/ffe/FFEThumb";

const KIND = { drawing: "Drawing", variation: "Change to the work", document: "Document",
  selection: "Material or finish", quotation: "Quotation" };
const DECIDED = {
  approved: ["Approved", "chip-paid"],
  changes_requested: ["Changes asked", "chip-overdue"],
};

const PORTAL_FILE = /^\/api\/portal\/[A-Za-z0-9_-]+\/(approvals\/[A-Za-z0-9_-]+\/file|transmittals\/[A-Za-z0-9_-]+\/(pdf|items\/\d+\/file))$/;

/** A link the portal may open: our own portal file routes, or a plain http(s) URL. */
function approvalFileUrl(value) {
  if (typeof value === "string" && PORTAL_FILE.test(value)) {
    return new URL(value, window.location.origin).href;
  }
  return safeExternalUrl(value);
}

// Same words the server stores with each signature.
const SIGN_CONSENT = "I agree that typing my name here is my signature, and that I approve this as shown, including the amount.";

const ACK_LABEL = { awaiting: "Awaiting receipt", partly_acknowledged: "Partly acknowledged", acknowledged: "Received" };

function TransmittalCard({ t, onAcknowledge }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pdf = approvalFileUrl(t.pdf_url);
  const ack = async () => {
    setBusy(true);
    setError("");
    try { await onAcknowledge(t); } catch (ex) { setError(ex?.response?.data?.detail || "Could not save. Please try again."); setBusy(false); }
  };
  return (
    <article className="border border-[var(--line)] p-4 sm:p-5" data-testid={`portal-transmittal-${t.number}`}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono font-bold">{t.number}</span>
        <span className="text-sm text-[var(--ink-2)]">{formatDate(t.issued_date)} · {t.purpose}</span>
        <span className={`status-chip ${t.ack_status === "acknowledged" ? "chip-paid" : "chip-sent"} sm:ml-auto`}>{ACK_LABEL[t.ack_status] || t.ack_status}</span>
      </div>
      <ul className="mt-3 divide-y divide-[var(--line-soft)] border-y border-[var(--line-soft)]">
        {t.items.map((i, n) => {
          const href = approvalFileUrl(i.file_url);
          return (
            <li key={n} className="py-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
              <span className="font-mono font-semibold w-20 shrink-0">{i.number}</span>
              <span className="font-mono text-xs">rev {i.rev}</span>
              <span className={`flex-1 min-w-[8rem] [overflow-wrap:anywhere] ${i.superseded_by ? "line-through text-[var(--ink-3)]" : ""}`}>{i.title}</span>
              {i.superseded_by && <span className="text-xs font-semibold text-[var(--danger)]">Superseded by rev {i.superseded_by}</span>}
              {href && <a href={href} target="_blank" rel="noreferrer" className="text-xs font-semibold text-[var(--accent-strong)] hover:underline">Open</a>}
            </li>
          );
        })}
      </ul>
      {t.note && <p className="mt-2 text-sm text-[var(--ink-2)] [overflow-wrap:anywhere]">{t.note}</p>}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {pdf && <a href={pdf} target="_blank" rel="noreferrer" className="btn-ghost text-xs"><FileText size={14} /> Transmittal PDF</a>}
        {t.can_acknowledge && (
          <button type="button" className="btn-primary text-sm" onClick={ack} disabled={busy} data-testid="portal-acknowledge">
            <CheckCircle size={16} /> {busy ? "Saving…" : "Acknowledge receipt"}
          </button>
        )}
        {t.you_acknowledged_at && <span className="text-sm text-[var(--success)]">You acknowledged receipt on {formatDate(t.you_acknowledged_at)}</span>}
        {error && <span className="text-sm text-[var(--danger)]" role="alert">{error}</span>}
      </div>
    </article>
  );
}

function initials(name) {
  return String(name || "").split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join("").toUpperCase() || "·";
}

const money = (n) => formatINR(n || 0);
const signed = (n) => (n > 0 ? `+${money(n)}` : n < 0 ? `−${money(Math.abs(n))}` : "No change in cost");
const daysText = (d) => (!d ? null : d > 0 ? `+${d} day${d === 1 ? "" : "s"}` : `${d} day${d === -1 ? "" : "s"}`);

function Section({ label, title, children, testid }) {
  return (
    <section className="max-w-5xl mx-auto px-4 sm:px-8 pb-12" data-testid={testid}>
      <div className="overline mb-1">{label}</div>
      {title && <h2 className="font-display font-bold tracking-tight text-2xl mb-4">{title}</h2>}
      {children}
    </section>
  );
}

function ApprovalCard({ a, viewer, studio, onDecide }) {
  const [mode, setMode] = useState(null);     // null | "approve" | "changes"
  const [comment, setComment] = useState("");
  const [signedName, setSignedName] = useState(viewer.name || "");
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const file = approvalFileUrl(a.file_url);
  const submit = async (e) => {
    e.preventDefault();
    if (mode === "changes" && !comment.trim()) { setError("Say what should change."); return; }
    const signing = mode === "approve" && a.needs_signature;
    if (signing && signedName.replace(/[^\p{L}\p{N}]/gu, "").length < 2) { setError("Type your full name to sign."); return; }
    if (signing && !agreed) { setError("Tick the box to confirm your signature."); return; }
    setBusy(true);
    setError("");
    try {
      await onDecide(a, mode, comment.trim(), signing ? { signed_name: signedName.trim(), agreed: true } : {});
    } catch (ex) {
      setError(ex?.response?.data?.detail || "Could not save your decision. Please try again.");
      setBusy(false);
    }
  };
  return (
    <article className="border border-[var(--line-strong)] bg-white p-4 sm:p-5" data-testid={`portal-approval-${a.id}`}>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <div className="min-w-0 flex-1">
          <div className="overline">{KIND[a.kind] || "Request"}{a.rev ? ` · revision ${a.rev}` : ""}</div>
          <h3 className="font-display font-bold text-lg leading-snug [overflow-wrap:anywhere]">{a.title}</h3>
        </div>
        <div className="basis-full sm:basis-auto text-xs text-[var(--ink-3)]">Sent {formatDate(a.requested_at)}{a.requested_by_name ? ` by ${a.requested_by_name}` : ""}</div>
      </div>
      {a.kind === "variation" && (
        <div className="mt-3 flex flex-wrap gap-2 text-sm">
          <span className="font-mono font-semibold">{signed(Number(a.amount || 0))}</span>
          {daysText(a.days) && <span className="text-[var(--ink-2)]">· time {daysText(a.days)}</span>}
        </div>
      )}
      {a.description && <p className="mt-2 text-sm text-[var(--ink-2)] whitespace-pre-line [overflow-wrap:anywhere]">{a.description}</p>}
      {a.note && <p className="mt-2 text-sm border-l-2 border-[var(--accent)] pl-3 [overflow-wrap:anywhere]">{a.note}</p>}
      {file && (
        <a href={file} target="_blank" rel="noreferrer" className="mt-3 inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--accent-strong)] hover:underline">
          <FileText size={16} /> {a.file_name || "Open the document"} <ArrowSquareOut size={13} />
        </a>
      )}
      {viewer.can_decide ? (
        mode ? (
          <form onSubmit={submit} className="mt-4 space-y-2" data-testid="portal-decision-form">
            <label className="block text-xs text-[var(--ink-2)]">
              {mode === "approve" ? "Comment for the studio (optional)" : "What should change?"}
              <textarea placeholder="Comment" className="input-flat w-full mt-1 min-h-[84px]" value={comment} maxLength={1000}
                onChange={(e) => setComment(e.target.value)} autoFocus data-testid="portal-decision-comment" />
            </label>
            {mode === "approve" && a.needs_signature && (
              <div className="border border-[var(--line)] p-3 space-y-2" data-testid="portal-signature">
                <div className="overline">SIGN</div>
                <label className="block text-xs text-[var(--ink-2)]">
                  Type your full name
                  <input className="input-flat w-full mt-1 font-display text-lg" value={signedName} maxLength={80}
                         autoComplete="name" onChange={(e) => setSignedName(e.target.value)} data-testid="portal-signed-name" />
                </label>
                <label className="flex items-start gap-2 text-xs cursor-pointer">
                  <input type="checkbox" className="mt-0.5" checked={agreed} onChange={(e) => setAgreed(e.target.checked)}
                         data-testid="portal-sign-agree" />
                  <span>{SIGN_CONSENT}</span>
                </label>
              </div>
            )}
            {mode === "approve" && (
              <p className="text-xs text-[var(--ink-3)]">You are approving this as {viewer.name}. {studio} will see your name, the date and time{a.needs_signature ? ", and your signature" : ""}.</p>
            )}
            {error && <p className="text-sm text-[var(--danger)]" role="alert">{error}</p>}
            <div className="flex flex-wrap gap-2">
              <button className="btn-primary" disabled={busy} data-testid="portal-decision-confirm">
                {busy ? "Saving…" : mode === "approve" ? (a.needs_signature ? "Sign and approve" : "Confirm approval") : "Send back to the studio"}
              </button>
              <button type="button" className="btn-ghost" onClick={() => { setMode(null); setError(""); }} disabled={busy}>Cancel</button>
            </div>
          </form>
        ) : (
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" className="btn-primary" onClick={() => setMode("approve")} data-testid="portal-approve">
              <CheckCircle size={16} /> Approve
            </button>
            <button type="button" className="btn-ghost" onClick={() => setMode("changes")} data-testid="portal-changes">
              <ArrowBendUpLeft size={16} /> Ask for changes
            </button>
          </div>
        )
      ) : (
        <p className="mt-4 text-xs text-[var(--ink-3)]">To approve or send this back, open the personal link {studio} sent you.</p>
      )}
    </article>
  );
}

export default function ClientPortal() {
  const { token } = useParams();
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [msg, setMsg] = useState("");
  const [name, setName] = useState("");
  const [sent, setSent] = useState(false);
  const [logoFailed, setLogoFailed] = useState(false);
  const [notice, setNotice] = useState("");

  const load = useCallback(async () => {
    try {
      const { data: d } = await api.get(`/portal/${token}`);
      setData(d);
      if (d.viewer?.name) setName((n) => n || d.viewer.name);
    } catch {
      setErr("This link is not valid any more. Ask the studio for a new one.");
    }
  }, [token]);
  useEffect(() => { load(); }, [load]);

  const send = async (e) => {
    e.preventDefault();
    if (!msg.trim() || !name.trim()) return;
    await api.post(`/portal/${token}/message`, { from_name: name, message: msg });
    setSent(true);
    setMsg("");
  };

  const decide = async (a, mode, comment, signature = {}) => {
    await api.post(`/portal/${token}/approvals/${a.id}/decision`, { decision: mode === "approve" ? "approve" : "changes", comment: comment || null, ...signature });
    setNotice(mode === "approve"
      ? `Thank you. "${a.title}" is ${signature.signed_name ? "signed and approved" : "approved"}.`
      : `Thanks. The studio has your comments on "${a.title}".`);
    await load();
  };

  const acknowledge = async (t) => {
    await api.post(`/portal/${token}/transmittals/${t.id}/acknowledge`, {});
    setNotice(`Thank you. Receipt of ${t.number} is recorded.`);
    await load();
  };

  if (err) return (
    <div className="min-h-screen flex items-center justify-center p-8 bg-[var(--surface-2)]">
      <div className="text-center max-w-sm">
        <div className="overline">CLIENT PORTAL</div>
        <h1 className="font-display font-bold tracking-tight text-3xl mt-1">Link not available</h1>
        <p className="text-[var(--ink-2)] mt-2">{err}</p>
      </div>
    </div>
  );

  if (!data) return <div className="p-10 overline">LOADING…</div>;

  const { project, tasks_summary, files, invoices, account = {}, approvals = [], transmittals = [], ffe = null, viewer = {}, brand = {} } = data;
  const studio = brand.name || "the studio";
  const stageIdx = project.all_stages.indexOf(project.stage);
  const pending = approvals.filter((a) => a.status === "pending");
  const decided = approvals.filter((a) => a.status !== "pending");
  const logo = !logoFailed && brand.logo_url;

  return (
    <div className="min-h-screen bg-white" data-testid="client-portal">
      <header className="border-b border-[var(--line)] bg-[var(--surface-2)]">
        <div className="max-w-5xl mx-auto px-4 sm:px-8 pt-6 pb-10 sm:pb-14">
          <div className="flex items-center justify-between gap-3 mb-8 sm:mb-10">
            <div className="flex items-center gap-3 min-w-0">
              {logo ? (
                <img src={logo} alt="" className="h-9 w-auto max-w-[140px] object-contain" onError={() => setLogoFailed(true)} />
              ) : (
                <div className="w-9 h-9 bg-[var(--accent)] flex items-center justify-center shrink-0">
                  <span className="text-white font-display font-bold text-xs">{initials(studio)}</span>
                </div>
              )}
              <span className="font-display font-bold tracking-tight truncate" data-testid="portal-studio">{studio}</span>
            </div>
            <div className="overline shrink-0">CLIENT PORTAL</div>
          </div>
          <div className="overline mb-2">{[project.project_type, project.client_name].filter(Boolean).join(" · ") || "Your project"}</div>
          <h1 className="font-display font-bold tracking-tight text-4xl sm:text-5xl leading-[0.95] max-w-3xl [overflow-wrap:anywhere]">{project.name}</h1>
          {project.description && <p className="mt-4 text-[var(--ink-2)] max-w-2xl sm:text-lg [overflow-wrap:anywhere]">{project.description}</p>}
          <div className="mt-6 inline-flex items-start gap-2 text-sm bg-white border border-[var(--line)] px-3 py-2 max-w-full" data-testid="portal-viewer">
            {viewer.kind === "personal" ? <LockKey size={16} className="mt-0.5 shrink-0" /> : <Eye size={16} className="mt-0.5 shrink-0" />}
            <span>
              {viewer.kind === "personal"
                ? <>Personal link for <b>{viewer.name}</b>. Please don't forward it: approvals made here are recorded in your name.</>
                : <>View-only link. To approve drawings and changes, use the personal link {studio} sent you.</>}
            </span>
          </div>
        </div>
      </header>

      {notice && (
        <div className="max-w-5xl mx-auto px-4 sm:px-8 pt-6">
          <div className="border border-[var(--success)] text-[var(--success)] bg-white px-4 py-3 text-sm" role="status">{notice}</div>
        </div>
      )}

      {pending.length > 0 && (
        <Section label="WAITING FOR YOU" title={`${pending.length} ${pending.length === 1 ? "item needs" : "items need"} your decision`} testid="portal-pending">
          <div className="space-y-3">
            {pending.map((a) => <ApprovalCard key={a.id} a={a} viewer={viewer} studio={studio} onDecide={decide} />)}
          </div>
        </Section>
      )}

      <section className="max-w-5xl mx-auto px-4 sm:px-8 py-10">
        <div className="flex items-end justify-between gap-4 mb-5">
          <div>
            <div className="overline mb-1">PROGRESS</div>
            <div className="font-display font-bold tracking-tight text-2xl">Stage: {project.stage}</div>
          </div>
          <div className="font-display font-bold tracking-tight text-4xl sm:text-5xl accent-blue">{project.progress}%</div>
        </div>
        <div className="h-1 bg-[var(--line-soft)]">
          <div className="h-1 bg-[var(--accent)]" style={{ width: `${project.progress}%` }} />
        </div>
        <ol className="mt-5 grid grid-cols-3 md:grid-cols-9 gap-1">
          {project.all_stages.map((s, i) => (
            <li key={s} aria-current={i === stageIdx ? "step" : undefined}
              className={`p-2 text-[10px] font-mono uppercase tracking-wider border ${
                i < stageIdx ? "bg-[var(--ink)] text-white border-[var(--ink)]"
                : i === stageIdx ? "bg-[var(--accent)] text-white border-[var(--accent)]"
                : "bg-white text-[var(--ink-2)] border-[var(--line)]"}`}>
              <div className="opacity-70">STEP {i + 1}</div>
              <div className="font-semibold">{s}</div>
            </li>
          ))}
        </ol>
      </section>

      <section className="max-w-5xl mx-auto px-4 sm:px-8 pb-12 grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="card-flat">
          <div className="overline mb-2">TASKS DONE</div>
          <div className="font-display font-bold text-4xl">{tasks_summary.done}/{tasks_summary.total}</div>
          <div className="text-sm text-[var(--ink-2)] mt-2">{tasks_summary.in_progress} in progress</div>
        </div>
        <div className="card-flat">
          <div className="overline mb-2">FILES SHARED</div>
          <div className="font-display font-bold text-4xl">{files.length}</div>
          <div className="text-sm text-[var(--ink-2)] mt-2">{approvals.length ? `${decided.length} decision${decided.length === 1 ? "" : "s"} recorded` : "Listed below"}</div>
        </div>
        <div className="card-flat">
          <div className="overline mb-2">BALANCE DUE</div>
          <div className="font-display font-bold text-3xl font-mono" data-testid="portal-balance">{money(account.balance)}</div>
          <div className="text-sm text-[var(--ink-2)] mt-2">{money(account.paid)} paid of {money(account.invoiced)}</div>
        </div>
      </section>

      {transmittals.length > 0 && (
        <Section label="DRAWINGS" title="Drawings issued to you" testid="portal-transmittals">
          <div className="space-y-3">
            {transmittals.map((t) => <TransmittalCard key={t.id} t={t} onAcknowledge={acknowledge} />)}
          </div>
        </Section>
      )}

      {ffe && (ffe.areas?.length > 0 || ffe.items?.length > 0) && (
        <Section label={`FF&E ROADMAP · ${ffe.settings?.revision_code || "Rev A"}`} title="FF&E Schedule & Project Progress" testid="portal-ffe">
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 bg-[var(--surface-2)] border border-[var(--line)] rounded-lg p-4">
              <div className="flex flex-wrap gap-6 text-xs">
                <div><div className="overline">AREAS</div><div className="font-display font-bold text-2xl">{ffe.summary?.total_zones || 0}</div></div>
                <div><div className="overline">ITEMS</div><div className="font-display font-bold text-2xl">{ffe.summary?.total_items || 0}</div></div>
                <div><div className="overline">IN PROGRESS</div><div className="font-display font-bold text-2xl text-[#A63D19]">{ffe.summary?.ongoing || 0}</div></div>
                <div><div className="overline">COMPLETED</div><div className="font-display font-bold text-2xl text-[#1D633E]">{ffe.summary?.done || 0}</div></div>
              </div>
              <a
                href={`${API}/portal/${token}/ffe/pdf`}
                target="_blank"
                rel="noreferrer"
                className="btn-primary text-xs"
              >
                <FilePdf size={14} /> Download Schedule PDF
              </a>
            </div>

            {(ffe.areas || []).filter((a) => !a.parent_area_id).map((area) => {
              const subAreas = (ffe.areas || []).filter((sa) => sa.parent_area_id === area.id);
              const ids = new Set([area.id, ...subAreas.map((s) => s.id)]);
              const areaItems = (ffe.items || []).filter((it) => ids.has(it.area_id));
              if (!areaItems.length) return null;
              const { flatten } = buildTree(areaItems);
              const zsm = statusMeta(area.zone_status);
              return (
                <div key={area.id} className="border border-[var(--line)] rounded-lg overflow-hidden bg-white">
                  <div className="px-4 py-2.5 bg-[var(--surface-2)] border-b border-[var(--line)] flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[11px] font-bold px-1.5 py-0.5 bg-white border border-[var(--line-strong)] rounded">{area.code}</span>
                      <span className="font-display font-bold text-lg">{area.name}</span>
                      {area.area_sqft ? <span className="text-xs text-[var(--ink-3)]">{area.area_sqft} Sq.Ft.</span> : null}
                    </div>
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${zsm.bg} ${zsm.text} ${zsm.border}`}>{area.zone_status}</span>
                  </div>
                  <div className="divide-y divide-[var(--line-soft)]">
                    {flatten().map(({ item, depth }) => {
                      const ism = statusMeta(item.status);
                      const extUrl = safeExternalUrl(item.product_url);
                      return (
                        <div key={item.id} className="px-4 py-3 flex flex-wrap items-center gap-3 text-xs" style={depth > 0 ? { paddingLeft: `${16 + depth * 20}px` } : undefined}>
                          <FFEThumb item={item} size="sm" portalMode />
                          <div className="flex-1 min-w-[200px]">
                            <div className="flex items-center gap-1.5 font-semibold text-sm">
                              {depth > 0 && <span className="text-[var(--ink-4)]">└</span>}
                              <span>{item.title}</span>
                              {extUrl && <a href={extUrl} target="_blank" rel="noreferrer" className="text-[var(--ink-3)] hover:text-[var(--ink)]"><ArrowSquareOut size={12} /></a>}
                            </div>
                            <div className="text-[11px] text-[var(--ink-2)]">
                              {[item.code, item.category_name, item.brand, item.material, item.finish, ffe.settings?.show_dimensions && item.dimensions_text].filter(Boolean).join(" · ")}
                            </div>
                            {ffe.settings?.show_remarks && item.remarks && <div className="text-[11px] text-[var(--ink-3)] mt-0.5">{item.remarks}</div>}
                          </div>
                          <div className="text-[11px] text-[var(--ink-2)] tabular-nums">{fmtQty(item)}</div>
                          {ffe.settings?.show_vendor && partiesText(item) && (
                            <div className="text-[11px] text-[var(--ink-2)] max-w-[160px] truncate">{partiesText(item)}</div>
                          )}
                          {ffe.settings?.show_cost && item.retail_cost != null && (
                            <div className="font-mono font-semibold text-[11px] tabular-nums">
                              {money(Number(item.quantity || 0) * Number(item.retail_cost))}
                            </div>
                          )}
                          <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${ism.bg} ${ism.text} ${ism.border}`}>{item.status}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </Section>
      )}

      <Section label="DELIVERABLES" title="Files">
        <div className="space-y-2">
          {files.length === 0 && <p className="text-[var(--ink-2)] text-sm">No files shared yet.</p>}
          {files.map((f) => {
            const fileUrl = safeFileUrl(f.url, token);
            const body = (
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold [overflow-wrap:anywhere]">{f.name}</div>
                  <div className="text-xs text-[var(--ink-2)] mt-1">{f.stage || "—"} · {formatDate(f.created_at)}</div>
                </div>
                <div className="overline shrink-0">{fileUrl ? "OPEN →" : "UNAVAILABLE"}</div>
              </div>
            );
            return fileUrl ? (
              <a key={f.id} href={fileUrl} target="_blank" rel="noreferrer" className="block border border-[var(--line)] p-4 hover:border-[var(--ink)] transition">{body}</a>
            ) : <div key={f.id} className="block border border-[var(--line)] p-4">{body}</div>;
          })}
        </div>
      </Section>

      <Section label="FINANCIALS" title="Invoices and payments">
        <div className="space-y-2" data-testid="portal-invoices">
          {invoices.length === 0 && <p className="text-[var(--ink-2)] text-sm">No invoices yet.</p>}
          {invoices.map((i) => (
            <div key={i.id} className="border border-[var(--line)] p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="font-mono font-semibold">{i.number}</div>
                <div className="text-xs text-[var(--ink-2)]">
                  {statusLabel(i.doc_type || "invoice")}{i.issue_date ? ` · ${formatDate(i.issue_date)}` : ""} · Due {formatDate(i.due_date)}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <div className="text-right">
                  <div className="font-mono font-semibold">{money(i.total)}</div>
                  {i.paid != null && i.paid > 0 && i.balance > 0 && <div className="text-xs text-[var(--ink-2)]">{money(i.paid)} paid · {money(i.balance)} due</div>}
                </div>
                <span className={`status-chip chip-${i.status}`}>{statusLabel(i.status)}</span>
                <a href={`${API}/invoices/${i.id}/pdf?token=${token}`} target="_blank" rel="noreferrer" className="text-xs text-[var(--accent-strong)] underline">PDF</a>
              </div>
            </div>
          ))}
        </div>
      </Section>

      {decided.length > 0 && (
        <Section label="RECORD" title="Decisions" testid="portal-decided">
          <ul className="divide-y divide-[var(--line-soft)] border border-[var(--line)]">
            {decided.map((a) => {
              const [label, cls] = DECIDED[a.status] || [a.status, "chip-draft"];
              return (
                <li key={a.id} className="p-4 flex flex-wrap items-start gap-x-3 gap-y-1">
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold [overflow-wrap:anywhere]">{a.title}</div>
                    <div className="text-xs text-[var(--ink-2)]">
                      {KIND[a.kind]}{a.kind === "variation" ? ` · ${signed(Number(a.amount || 0))}` : ""} · {a.decided_by_name} · {formatDate(a.decided_at)}
                    </div>
                    {a.signed_name && <div className="text-xs mt-1 text-[var(--ink-2)]">Signed as <span className="font-display font-semibold">{a.signed_name}</span></div>}
                    {a.decision_comment && <div className="text-sm mt-1 [overflow-wrap:anywhere]">“{a.decision_comment}”</div>}
                  </div>
                  <span className={`status-chip ${cls}`}>{label}</span>
                </li>
              );
            })}
          </ul>
        </Section>
      )}

      <section className="max-w-5xl mx-auto px-4 sm:px-8 pb-20">
        <div className="border-t border-[var(--ink)] pt-8">
          <div className="overline mb-1">A QUICK WORD</div>
          <h2 className="font-display font-bold tracking-tight text-2xl sm:text-3xl mb-4">Leave a note for the team</h2>
          {sent ? (
            <p className="text-sm text-[var(--success)]" role="status">Thanks, we've received your message and will reply soon.</p>
          ) : (
            <form onSubmit={send} className="grid grid-cols-1 md:grid-cols-4 gap-3">
              <label className="sr-only" htmlFor="portal-name">Your name</label>
              <input id="portal-name" required className="input-flat" placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} />
              <label className="sr-only" htmlFor="portal-message">Message</label>
              <input id="portal-message" required className="input-flat md:col-span-2" placeholder="Message" value={msg} onChange={(e) => setMsg(e.target.value)} />
              <button className="btn-primary justify-center">Send</button>
            </form>
          )}
        </div>
      </section>
    </div>
  );
}
