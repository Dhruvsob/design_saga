import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { Copy, NotePencil, PencilSimple, Plus, Trash, WhatsappLogo, Warning, X } from "@phosphor-icons/react";
import api from "../lib/api";
import { errText } from "../lib/errors";
import { formatDate } from "../lib/format";
import { confirmAction } from "../lib/confirm";
import {
  COMMON_TRADES, WEATHER, clientUpdateText, crewSummary, crewTotal, recentDays, reportForm, reportPayload,
  weatherLabel, whatsappHref,
} from "../lib/siteReports";
import RowActions from "./RowActions";
import { AuthImage } from "./SiteVisits";

function Modal({ title, children, onClose }) {
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return createPortal(
    <div className="fixed inset-0 z-[290] flex items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[2px]" />
      <div onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={title}
        className="relative z-[291] w-full max-w-2xl bg-white shadow-2xl max-h-[90vh] overflow-auto">
        <div className="flex items-start justify-between p-5 border-b border-[var(--line)]">
          <div className="font-display font-bold text-xl">{title}</div>
          <button type="button" onClick={onClose} className="btn-ghost" aria-label="Close"><X size={16} /></button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>, document.body);
}

function daysBefore(iso, days) {
  const at = Date.parse(`${iso}T00:00:00Z`);
  return Number.isNaN(at) ? "" : new Date(at - days * 86400000).toISOString().slice(0, 10);
}

function ReportForm({ projectId, report, day, today, onClose, onSaved }) {
  const [f, setF] = useState(() => ({ ...reportForm(report, today), ...(report ? {} : { report_date: day || today }) }));
  const [busy, setBusy] = useState(false);
  const set = (key, value) => setF((old) => ({ ...old, [key]: value }));
  const setCrew = (i, key, value) => setF((old) => ({ ...old, crew: old.crew.map((r, j) => (j === i ? { ...r, [key]: value } : r)) }));

  const save = async (e) => {
    e.preventDefault();
    if (String(f.work_done).trim().length < 3) { toast.error("Say what work was done today"); return; }
    setBusy(true);
    try {
      const body = reportPayload(f);
      const { data } = report
        ? await api.patch(`/site-reports/${report.id}`, body)
        : await api.post(`/projects/${projectId}/site-reports`, { ...body, report_date: f.report_date });
      toast.success(report ? "Site report updated" : "Site report saved");
      onSaved(data);
    } catch (ex) {
      toast.error(errText(ex, "The site report could not be saved"));
      setBusy(false);
    }
  };

  return (
    <Modal title={report ? `Site report · ${formatDate(report.report_date)}` : "Daily site report"} onClose={onClose}>
      <form onSubmit={save} className="space-y-4" data-testid="site-report-form">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="text-xs text-[var(--ink-2)]">Day
            <input type="date" className="input-flat w-full mt-1" value={f.report_date} disabled={Boolean(report)} required
                   max={today} min={daysBefore(today, 90)} onChange={(e) => set("report_date", e.target.value)} data-testid="site-report-date" />
          </label>
          <label className="text-xs text-[var(--ink-2)]">Weather
            <select className="input-flat w-full mt-1" value={f.weather} onChange={(e) => set("weather", e.target.value)}>
              <option value="">Not noted</option>
              {WEATHER.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
            </select>
          </label>
        </div>

        <fieldset className="space-y-2">
          <legend className="text-xs text-[var(--ink-2)]">Who worked on site · {crewTotal(f.crew)} people</legend>
          <datalist id="site-report-trades">{COMMON_TRADES.map((t) => <option key={t} value={t} />)}</datalist>
          {f.crew.map((row, i) => (
            <div key={i} className="grid grid-cols-[1fr_72px_auto] sm:grid-cols-[1fr_80px_1fr_auto] gap-2 items-center">
              {/* On a phone the contractor goes on its own line under the trade and head count. */}
              <input className="input-flat" list="site-report-trades" placeholder="Trade, e.g. Carpenter" maxLength={60}
                     aria-label={`Trade ${i + 1}`} value={row.trade} onChange={(e) => setCrew(i, "trade", e.target.value)} data-testid={`crew-trade-${i}`} />
              <input className="input-flat text-right" type="number" min="0" max="500" inputMode="numeric" placeholder="0"
                     aria-label={`People for trade ${i + 1}`} value={row.count} onChange={(e) => setCrew(i, "count", e.target.value)} data-testid={`crew-count-${i}`} />
              <input className="input-flat order-last col-span-2 sm:order-none sm:col-span-1" placeholder="Contractor (optional)" maxLength={80}
                     aria-label={`Contractor for trade ${i + 1}`} value={row.contractor} onChange={(e) => setCrew(i, "contractor", e.target.value)} />
              <button type="button" className="btn-ghost !px-2" aria-label={`Remove trade ${i + 1}`}
                      onClick={() => setF((old) => ({ ...old, crew: old.crew.length > 1 ? old.crew.filter((_, j) => j !== i) : [{ trade: "", count: "", contractor: "" }] }))}>
                <X size={14} />
              </button>
            </div>
          ))}
          {f.crew.length < 30 && (
            <button type="button" className="btn-ghost text-xs" onClick={() => set("crew", [...f.crew, { trade: "", count: "", contractor: "" }])}>
              <Plus size={12} /> Add a trade
            </button>
          )}
        </fieldset>

        <label className="block text-xs text-[var(--ink-2)]">Work done today (required)
          <textarea className="input-flat w-full mt-1" rows={3} required minLength={3} maxLength={3000}
                    placeholder="For example: kitchen carcass fixed, false ceiling framing in the living room"
                    value={f.work_done} onChange={(e) => set("work_done", e.target.value)} data-testid="site-report-work" />
        </label>
        <label className="block text-xs text-[var(--ink-2)]">Materials received
          <textarea className="input-flat w-full mt-1" rows={2} maxLength={1500} placeholder="For example: 40 sheets of 18 mm ply, 2 boxes of hinges"
                    value={f.materials} onChange={(e) => set("materials", e.target.value)} />
        </label>
        <div className="space-y-2">
          <label className="block text-xs text-[var(--ink-2)]">Hold-ups or problems
            <textarea className="input-flat w-full mt-1" rows={2} maxLength={1500} placeholder="For example: no power till noon, laminate not delivered"
                      value={f.issues} onChange={(e) => set("issues", e.target.value)} data-testid="site-report-issues" />
          </label>
          <label className="inline-flex items-center gap-2 text-sm">
            <input type="checkbox" checked={f.work_stopped} onChange={(e) => set("work_stopped", e.target.checked)} data-testid="site-report-stopped" />
            Work stopped on site today
          </label>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-[1fr_140px] gap-3">
          <label className="text-xs text-[var(--ink-2)]">Visitors
            <input className="input-flat w-full mt-1" maxLength={500} placeholder="For example: client and her father, society secretary"
                   value={f.visitors} onChange={(e) => set("visitors", e.target.value)} />
          </label>
          <label className="text-xs text-[var(--ink-2)]">Overall progress %
            <input className="input-flat w-full mt-1 text-right" type="number" min="0" max="100" inputMode="numeric" placeholder="—"
                   value={f.progress_pct} onChange={(e) => set("progress_pct", e.target.value)} data-testid="site-report-progress" />
          </label>
        </div>
        <label className="block text-xs text-[var(--ink-2)]">Plan for the next day
          <textarea className="input-flat w-full mt-1" rows={2} maxLength={1500} placeholder="For example: start laminate on the wardrobes"
                    value={f.next_day_plan} onChange={(e) => set("next_day_plan", e.target.value)} />
        </label>
        <p className="text-[11px] text-[var(--ink-3)]">Photos come from that day&apos;s site visits on this project, so take them with a site visit check-in.</p>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy} data-testid="site-report-save">{busy ? "Saving…" : report ? "Save" : "Save report"}</button>
        </div>
      </form>
    </Modal>
  );
}

function ReportCard({ report, projectName, clientWhatsapp, onEdit, onDelete }) {
  const crew = crewSummary(report.crew);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(clientUpdateText(report, projectName));
      toast.success("Client update copied. Hold-ups and head counts are left out.");
    } catch {
      toast.error("Could not copy. Use the WhatsApp button instead.");
    }
  };
  return (
    <article id={`site-report-${report.report_date}`} className="border border-[var(--line)] rounded-md p-4 space-y-3" data-testid="site-report-card">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="font-semibold">{formatDate(report.report_date)}
            {report.weather && <span className="text-xs font-normal text-[var(--ink-3)]"> · {weatherLabel(report.weather)}</span>}
            {report.work_stopped && <span className="status-chip chip-overdue !text-[10px] ml-2">Work stopped</span>}
          </div>
          <div className="text-xs text-[var(--ink-2)] mt-0.5">
            {report.total_workers ? `${report.total_workers} on site` : "Head count not noted"}{crew ? ` · ${crew}` : ""}
          </div>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" className="btn-ghost text-xs" onClick={copy} data-testid="site-report-copy"><Copy size={13} /> Copy update</button>
          <a className="btn-ghost text-xs" href={whatsappHref(clientWhatsapp, clientUpdateText(report, projectName))}
             target="_blank" rel="noopener noreferrer" aria-label={`Send the ${formatDate(report.report_date)} update on WhatsApp`}>
            <WhatsappLogo size={13} /> WhatsApp
          </a>
          {report.can_edit && (
            <RowActions label={`site report ${report.report_date}`} actions={[
              { label: "Edit", icon: PencilSimple, onSelect: () => onEdit(report) },
              { label: "Delete", icon: Trash, danger: true, divider: true, onSelect: () => onDelete(report) },
            ]} />
          )}
        </div>
      </div>

      <dl className="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-2 text-sm">
        <div className="md:col-span-2"><dt className="overline">WORK DONE</dt><dd className="whitespace-pre-line mt-0.5">{report.work_done}</dd></div>
        {report.issues && (
          <div><dt className="overline text-[var(--danger)] flex items-center gap-1"><Warning size={12} /> HOLD-UPS</dt>
            <dd className="whitespace-pre-line mt-0.5">{report.issues}</dd></div>
        )}
        {report.materials && <div><dt className="overline">MATERIALS RECEIVED</dt><dd className="whitespace-pre-line mt-0.5">{report.materials}</dd></div>}
        {report.visitors && <div><dt className="overline">VISITORS</dt><dd className="mt-0.5">{report.visitors}</dd></div>}
        {report.next_day_plan && <div><dt className="overline">NEXT DAY</dt><dd className="whitespace-pre-line mt-0.5">{report.next_day_plan}</dd></div>}
      </dl>

      {report.progress_pct !== null && report.progress_pct !== undefined && (
        <div className="flex items-center gap-3 text-xs">
          <span className="text-[var(--ink-2)] shrink-0">Progress</span>
          <div className="flex-1 h-1.5 bg-[var(--surface-2)] rounded-full overflow-hidden" role="progressbar"
               aria-valuenow={report.progress_pct} aria-valuemin={0} aria-valuemax={100} aria-label="Overall progress">
            <div className="h-full bg-[var(--ink)]" style={{ width: `${report.progress_pct}%` }} />
          </div>
          <span className="font-mono tabular font-semibold">{report.progress_pct}%</span>
        </div>
      )}

      {report.photos?.length > 0 && (
        <div className="flex flex-wrap gap-2" aria-label="Photos from the day's site visits">
          {report.photos.map((p) => (
            <AuthImage key={p.photo_id} src={`/site-visits/${p.visit_id}/photos/${p.photo_id}`}
                       alt={p.caption || `Site photo by ${p.by || "the team"}`} className="w-20 h-20 object-cover" />
          ))}
          {report.photo_count > report.photos.length && (
            <span className="self-center text-xs text-[var(--ink-3)]">+{report.photo_count - report.photos.length} more in Site visits</span>
          )}
        </div>
      )}
      <div className="text-[11px] text-[var(--ink-3)]">
        {report.created_by_name || "Someone"}{report.updated_by_name ? ` · edited by ${report.updated_by_name}` : ""}
      </div>
    </article>
  );
}

/** Daily site reports: what happened on site each day, with that day's site visit photos. */
export default function ProjectSiteReports({ projectId, projectName }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [form, setForm] = useState(null);     // null | {day} new | {report} edit

  const load = () => {
    setFailed(false);
    return api.get(`/projects/${projectId}/site-reports`).then(({ data: d }) => setData(d)).catch(() => setFailed(true));
  };
  useEffect(() => { load(); }, [projectId]);   // eslint-disable-line react-hooks/exhaustive-deps

  const remove = async (report) => {
    if (!await confirmAction({ title: `Delete the site report for ${formatDate(report.report_date)}?`,
      body: "The site visit photos stay. Use this only for a report written by mistake.", confirmLabel: "Delete", danger: true })) return;
    try {
      await api.delete(`/site-reports/${report.id}`);
      toast.success("Site report deleted");
      load();
    } catch (e) {
      toast.error(errText(e, "The site report could not be deleted"));
    }
  };

  if (failed) {
    return (
      <div className="border border-dashed border-[var(--line)] rounded-md p-6 text-center text-sm" data-testid="site-reports">
        The site reports could not be loaded. <button type="button" className="font-semibold underline" onClick={load}>Try again</button>
      </div>
    );
  }
  if (!data) return <div className="overline">LOADING…</div>;

  const days = recentDays(data.reports, data.today);
  const todays = days[0]?.report;
  const openDay = (d) => {
    if (d.report) document.getElementById(`site-report-${d.day}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
    else if (data.can_write) setForm({ day: d.day });
  };

  return (
    <div className="space-y-4" data-testid="site-reports">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="text-sm text-[var(--ink-2)] max-w-2xl">
          One short report a day: who was on site, what got done, what held work up and what is next.
          Send the client a clean update from any report.
        </p>
        {data.can_write && !todays && (
          <button type="button" className="btn-primary" onClick={() => setForm({ day: data.today })} data-testid="site-report-add">
            <NotePencil size={14} /> Write today&apos;s report
          </button>
        )}
      </div>

      <div className="flex flex-wrap gap-1.5" role="list" aria-label="The last 7 days">
        {days.map((d) => (
          <button key={d.day} type="button" role="listitem" onClick={() => openDay(d)} disabled={!d.report && !data.can_write}
                  className={`px-3 py-1.5 text-xs border rounded-full ${d.report ? "bg-[var(--ink)] text-white border-[var(--ink)]" : "bg-white text-[var(--ink-2)] border-[var(--line)] border-dashed"}`}
                  aria-label={`${d.label}: ${d.report ? "report written" : "no report"}${d.report?.work_stopped ? ", work stopped" : ""}`}
                  data-testid={`site-report-day-${d.day}`}>
            {d.label}{d.report?.work_stopped ? " · stopped" : d.report ? " ✓" : ""}
          </button>
        ))}
      </div>
      {!todays && data.photos_today > 0 && (
        <p className="text-xs text-[var(--ink-3)]">{data.photos_today} site visit photo{data.photos_today === 1 ? "" : "s"} from today will show on today&apos;s report.</p>
      )}

      {data.reports.length === 0 ? (
        <div className="border border-dashed border-[var(--line)] rounded-md p-8 text-center text-sm text-[var(--ink-3)]">
          No site reports yet. {data.can_write ? "Write one at the end of each site day; it takes two minutes." : ""}
        </div>
      ) : (
        <div className="space-y-3">
          {data.reports.map((r) => (
            <ReportCard key={r.id} report={r} projectName={projectName || data.project_name} clientWhatsapp={data.client_whatsapp}
                        onEdit={(report) => setForm({ report })} onDelete={remove} />
          ))}
        </div>
      )}

      {form && (
        <ReportForm projectId={projectId} report={form.report || null} day={form.day} today={data.today}
                    onClose={() => setForm(null)} onSaved={() => { setForm(null); load(); }} />
      )}
    </div>
  );
}
