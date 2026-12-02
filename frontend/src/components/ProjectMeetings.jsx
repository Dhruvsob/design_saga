import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { Circle, CheckCircle, PaperPlaneTilt, PencilSimple, Plus, Trash, Users, X } from "@phosphor-icons/react";
import api from "../lib/api";
import { formatDate } from "../lib/format";
import { confirmAction } from "../lib/confirm";
import { errText } from "../lib/errors";
import RowActions from "./RowActions";

const MEETING_TYPES = ["Client review", "Design coordination", "Consultant coordination", "Site meeting", "Internal review", "Other"];
const STATUS = { draft: ["Draft", "chip-draft"], issued: ["Issued", "chip-paid"] };
const lines = (text) => (text || "").split("\n").map((x) => x.trim()).filter(Boolean);
// What belongs in each view when it is empty, and what to do next.
const MOM_EMPTY = {
  all: ["No meetings recorded yet", "Record who attended, what was decided and the action items. Issuing the minutes turns each owned action item into a task."],
  draft: ["No draft minutes", "Minutes stay in draft until they are issued. Issuing locks them and tells attendees who use the app."],
  issued: ["No issued minutes yet", "Issued minutes are locked and listed here with their action items."],
  mine: ["No open actions for you", "Action items you own on this project appear here until they are done."],
};

function Modal({ title, children, onClose, wide = false }) {
  return createPortal(
    <div className="fixed inset-0 z-[290] flex items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[2px]" />
      <div onClick={(e) => e.stopPropagation()} role="dialog" aria-label={title}
        className={`relative z-[291] w-full ${wide ? "max-w-2xl" : "max-w-lg"} bg-white shadow-2xl max-h-[90vh] overflow-auto`}>
        <div className="flex items-start justify-between p-5 border-b border-[var(--line)]">
          <div className="font-display font-bold text-xl">{title}</div>
          <button type="button" onClick={onClose} className="btn-ghost" aria-label="Close"><X size={16} /></button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>, document.body);
}

/** Meeting minutes: record who attended, what was decided and the action items; issuing them turns owned actions into tasks. */
export default function ProjectMeetings({ projectId, employees = [] }) {
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState("all");
  const [editing, setEditing] = useState(null);      // null | {} new | meeting (edit)

  const load = () => api.get(`/projects/${projectId}/meetings`)
    .then(({ data: d }) => setData(d))
    .catch((e) => { setData({ meetings: [], counts: {}, my_ids: [] }); toast.error(errText(e, "Could not load the minutes")); });
  useEffect(() => { load(); }, [projectId]);   // eslint-disable-line react-hooks/exhaustive-deps

  const c = data?.counts || {};
  const mine = useMemo(() => new Set(data?.my_ids || []), [data]);
  const rows = useMemo(() => (data?.meetings || []).filter((m) => {
    if (filter === "draft") return m.status === "draft";
    if (filter === "issued") return m.status === "issued";
    if (filter === "mine") return (m.actions || []).some((a) => mine.has(a.owner_user_id) && a.status === "open");
    return true;
  }), [data, filter, mine]);
  const people = employees.filter((e) => e.user_id)
    .map((e) => ({ value: e.user_id, label: `${e.first_name || ""} ${e.last_name || ""}`.trim() || e.email }));

  const canEditDraft = (m) => m.status === "draft" && (data?.can_manage || mine.has(m.created_by));
  const canTick = (m, a) => m.status === "issued" && (data?.can_manage || mine.has(a.owner_user_id));

  const tick = async (m, a) => {
    try {
      await api.post(`/meetings/${m.id}/actions/${a.id}`, { status: a.status === "done" ? "open" : "done" });
      load();
    } catch (e) { toast.error(errText(e, "Could not update the action item")); }
  };
  const issue = async (m) => {
    const owned = (m.actions || []).filter((a) => a.owner_user_id).length;
    const tasks = owned === 1 ? "1 action item becomes a task" : `${owned} action items become tasks`;
    if (!await confirmAction(`Issue ${m.number}? The minutes lock. ${tasks}, and their owners are told.`)) return;
    try { await api.post(`/meetings/${m.id}/issue`); toast.success(`${m.number} issued`); load(); }
    catch (e) { toast.error(errText(e, "Could not issue the minutes")); }
  };
  const remove = async (m) => {
    if (!await confirmAction(`Delete the draft ${m.number}? This cannot be undone.`)) return;
    try { await api.delete(`/meetings/${m.id}`); toast.success("Draft deleted"); load(); }
    catch (e) { toast.error(errText(e, "Could not delete the draft")); }
  };

  return (
    <div className="space-y-4" data-testid="project-meetings">
      <div className="flex flex-wrap items-center gap-1.5">
        {[["all", "All"], ["draft", `Drafts ${c.draft || 0}`], ["issued", `Issued ${c.issued || 0}`],
          ["mine", "My open actions"]].map(([id, label]) => (
          <button key={id} type="button" onClick={() => setFilter(id)} aria-pressed={filter === id}
            className={`px-3 py-1.5 text-xs border rounded-full ${filter === id ? "bg-[var(--ink)] text-white border-[var(--ink)]" : "bg-white text-[var(--ink-2)] border-[var(--line)]"}`}>{label}</button>
        ))}
        <span className="text-xs text-[var(--ink-2)] ml-1" data-testid="mom-open-actions">Open action items {c.open_actions || 0}</span>
        {data?.can_create && <button type="button" className="btn-primary ml-auto" onClick={() => setEditing({})} data-testid="mom-add"><Plus size={14} /> Record meeting</button>}
      </div>

      <div className="space-y-3">
        {data === null && <div className="overline">LOADING…</div>}
        {data && rows.length === 0 && (
          <div className="border border-dashed border-[var(--line)] rounded-md p-8 text-center" data-testid="mom-empty">
            <div className="font-semibold text-[var(--ink)]">{(MOM_EMPTY[filter] || MOM_EMPTY.all)[0]}</div>
            <p className="mt-1 text-sm text-[var(--ink-3)] max-w-md mx-auto">{(MOM_EMPTY[filter] || MOM_EMPTY.all)[1]}</p>
            {data.can_create && filter === "all" && (
              <button type="button" className="btn-primary mt-4" onClick={() => setEditing({})} data-testid="mom-empty-add">
                <Plus size={14} /> Record meeting
              </button>
            )}
          </div>
        )}
        {rows.map((m) => {
          const [label, chip] = STATUS[m.status] || [m.status, "chip-draft"];
          return (
            <div key={m.id} className="border border-[var(--line)] rounded-md p-4 space-y-3" data-testid={`mom-${m.number}`}>
              <div className="flex flex-wrap items-start gap-2">
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs text-[var(--ink-3)]">{m.number}</span>
                    <span className="font-semibold">{m.title}</span>
                    <span className={`status-chip ${chip}`}>{label}</span>
                    <span className="text-[10px] uppercase tracking-wider text-[var(--ink-2)]">{m.meeting_type}</span>
                  </div>
                  <div className="text-xs text-[var(--ink-2)] mt-0.5">
                    {formatDate(m.meeting_date)}{m.start_time ? ` · ${m.start_time}` : ""}{m.location ? ` · ${m.location}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-1 shrink-0">
                  {canEditDraft(m) && data.can_create && (
                    <button type="button" className="btn-primary text-xs" onClick={() => issue(m)} data-testid={`mom-issue-${m.number}`}>
                      <PaperPlaneTilt size={13} /> Issue minutes
                    </button>
                  )}
                  <RowActions label={`minutes ${m.number}`} testid={`mom-actions-${m.number}`} actions={[
                    { label: "Edit", icon: PencilSimple, hidden: !canEditDraft(m), onSelect: () => setEditing(m) },
                    { label: "Delete draft", icon: Trash, danger: true, divider: true, hidden: !canEditDraft(m), onSelect: () => remove(m) },
                  ]} />
                </div>
              </div>

              {m.attendees?.length > 0 && (
                <div className="text-xs text-[var(--ink-2)] flex gap-1.5">
                  <Users size={13} className="shrink-0 mt-0.5" />
                  <span>{m.attendees.map((a) => a.organisation ? `${a.name} (${a.organisation})` : a.name).join(" · ")}</span>
                </div>
              )}
              {m.agenda && (
                <details className="text-xs text-[var(--ink-2)]">
                  <summary className="cursor-pointer">Agenda</summary>
                  <div className="whitespace-pre-line mt-1">{m.agenda}</div>
                </details>
              )}
              {m.decisions?.length > 0 && (
                <div>
                  <div className="overline mb-1">DECISIONS</div>
                  <ol className="list-decimal pl-5 text-sm space-y-0.5">
                    {m.decisions.map((d) => <li key={d.id}>{d.text}</li>)}
                  </ol>
                </div>
              )}
              {m.actions?.length > 0 && (
                <div>
                  <div className="overline mb-1">ACTION ITEMS</div>
                  <ul className="space-y-1.5">
                    {m.actions.map((a) => (
                      <li key={a.id} className="flex flex-wrap items-center gap-2 text-sm" data-testid={`mom-action-${m.number}`}>
                        <button type="button" disabled={!canTick(m, a)} onClick={() => tick(m, a)}
                          aria-label={a.status === "done" ? "Reopen this action" : "Mark this action done"}
                          className="disabled:opacity-40 shrink-0">
                          {a.status === "done" ? <CheckCircle size={16} weight="fill" /> : <Circle size={16} />}
                        </button>
                        <span className={a.status === "done" ? "line-through text-[var(--ink-3)]" : ""}>{a.text}</span>
                        <span className="text-xs text-[var(--ink-2)]">
                          {a.owner_name || "No owner"}{a.due_date ? ` · due ${formatDate(a.due_date)}` : ""}
                        </span>
                        {m.status === "issued" && a.task_id && (
                          <Link to={`/tasks/${a.task_id}`} className="text-xs underline text-[var(--ink-2)]">Open task</Link>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {editing && <MeetingForm projectId={projectId} meeting={editing.id ? editing : null} people={people}
        onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
    </div>
  );
}

function MeetingForm({ projectId, meeting, people, onClose, onSaved }) {
  const [f, setF] = useState(() => ({
    title: meeting?.title || "",
    meeting_type: meeting?.meeting_type || "Design coordination",
    meeting_date: meeting?.meeting_date || new Date().toISOString().slice(0, 10),
    start_time: meeting?.start_time || "",
    location: meeting?.location || "",
    agenda: meeting?.agenda || "",
    team: (meeting?.attendees || []).filter((a) => a.user_id).map((a) => a.user_id),
    others: (meeting?.attendees || []).filter((a) => !a.user_id)
      .map((a) => [a.name, a.organisation].filter(Boolean).join(", ")).join("\n"),
    decisions: (meeting?.decisions || []).map((d) => d.text).join("\n"),
    actions: (meeting?.actions || []).map((a) => ({ text: a.text, owner_user_id: a.owner_user_id || "", due_date: a.due_date || "" })),
  }));
  const [busy, setBusy] = useState(false);

  const toggleTeam = (uid) => setF((s) => ({ ...s, team: s.team.includes(uid) ? s.team.filter((x) => x !== uid) : [...s.team, uid] }));
  const setAction = (i, patch) => setF((s) => ({ ...s, actions: s.actions.map((a, j) => (j === i ? { ...a, ...patch } : a)) }));
  const addAction = () => setF((s) => ({ ...s, actions: [...s.actions, { text: "", owner_user_id: "", due_date: "" }] }));
  const removeAction = (i) => setF((s) => ({ ...s, actions: s.actions.filter((_, j) => j !== i) }));

  const save = async (e) => {
    e.preventDefault();
    const attendees = [
      ...f.team.map((uid) => ({ name: people.find((p) => p.value === uid)?.label || "Team member", user_id: uid })),
      ...lines(f.others).map((line) => {
        const [name, ...rest] = line.split(",");
        return { name: name.trim(), organisation: rest.join(",").trim() || null };
      }),
    ];
    const payload = {
      title: f.title.trim(), meeting_type: f.meeting_type, meeting_date: f.meeting_date,
      start_time: f.start_time || null, location: f.location.trim() || null, agenda: f.agenda.trim() || null,
      attendees,
      decisions: lines(f.decisions).map((text) => ({ text })),
      actions: f.actions.filter((a) => a.text.trim()).map((a) => ({
        text: a.text.trim(), owner_user_id: a.owner_user_id || null, due_date: a.due_date || null,
      })),
    };
    setBusy(true);
    try {
      if (meeting) await api.patch(`/meetings/${meeting.id}`, payload);
      else await api.post(`/projects/${projectId}/meetings`, payload);
      toast.success(meeting ? "Minutes saved" : "Draft recorded");
      onSaved();
    } catch (ex) { toast.error(errText(ex, "Could not save the minutes")); setBusy(false); }
  };

  return (
    <Modal title={meeting ? `Edit ${meeting.number}` : "Record a meeting"} onClose={onClose} wide>
      <form onSubmit={save} className="space-y-4" data-testid="mom-form">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <input className="input-flat sm:col-span-2" placeholder="Meeting title, e.g. Kitchen layout review" required minLength={3} maxLength={160}
            value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} data-testid="mom-title" />
          <select className="input-flat" value={f.meeting_type} onChange={(e) => setF({ ...f, meeting_type: e.target.value })} aria-label="Meeting type">
            {MEETING_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
          <div className="grid grid-cols-2 gap-2">
            <input type="date" className="input-flat" required value={f.meeting_date} onChange={(e) => setF({ ...f, meeting_date: e.target.value })} aria-label="Meeting date" />
            <input type="time" className="input-flat" value={f.start_time} onChange={(e) => setF({ ...f, start_time: e.target.value })} aria-label="Start time" />
          </div>
          <input className="input-flat sm:col-span-2" placeholder="Where it was held, e.g. Client site, Whitefield" maxLength={160}
            value={f.location} onChange={(e) => setF({ ...f, location: e.target.value })} aria-label="Location" />
        </div>

        <fieldset>
          <legend className="text-xs text-[var(--ink-2)] mb-1">Team who attended</legend>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-40 overflow-auto">
            {people.length === 0 && <div className="text-xs text-[var(--ink-3)]">No team members to choose from yet.</div>}
            {people.map((p) => (
              <label key={p.value} className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={f.team.includes(p.value)} onChange={() => toggleTeam(p.value)} /> {p.label}
              </label>
            ))}
          </div>
        </fieldset>
        <label className="block text-xs text-[var(--ink-2)]">Others present (client, consultants, contractors)
          <textarea className="input-flat w-full mt-1" rows={2} placeholder="One per line: Name, organisation"
            value={f.others} onChange={(e) => setF({ ...f, others: e.target.value })} />
        </label>
        <label className="block text-xs text-[var(--ink-2)]">Agenda
          <textarea className="input-flat w-full mt-1" rows={2} placeholder="Topics, one per line" maxLength={4000}
            value={f.agenda} onChange={(e) => setF({ ...f, agenda: e.target.value })} />
        </label>
        <label className="block text-xs text-[var(--ink-2)]">Decisions
          <textarea className="input-flat w-full mt-1" rows={3} placeholder="One decision per line"
            value={f.decisions} onChange={(e) => setF({ ...f, decisions: e.target.value })} />
        </label>

        <div className="space-y-2">
          <div className="text-xs text-[var(--ink-2)]">Action items. Owned items become tasks when the minutes are issued.</div>
          {f.actions.map((a, i) => (
            <div key={i} className="grid grid-cols-1 sm:grid-cols-[1fr_11rem_9rem_auto] gap-2 items-center" data-testid="mom-action-row">
              <input className="input-flat" placeholder="What must be done" value={a.text}
                onChange={(e) => setAction(i, { text: e.target.value })} aria-label="Action item" />
              <select className="input-flat" value={a.owner_user_id} onChange={(e) => setAction(i, { owner_user_id: e.target.value })} aria-label="Owner">
                <option value="">No owner yet</option>
                {people.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
              </select>
              <input type="date" className="input-flat" value={a.due_date} onChange={(e) => setAction(i, { due_date: e.target.value })} aria-label="Due date" />
              <button type="button" className="btn-ghost" onClick={() => removeAction(i)} aria-label="Remove action item"><X size={14} /></button>
            </div>
          ))}
          <button type="button" className="btn-ghost text-xs" onClick={addAction} data-testid="mom-add-action"><Plus size={13} /> Add action item</button>
        </div>

        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy} data-testid="mom-save">{busy ? "Saving…" : meeting ? "Save" : "Record draft"}</button>
        </div>
      </form>
    </Modal>
  );
}
