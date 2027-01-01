import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { ArrowCounterClockwise, CheckCircle, ChatText, ClockCounterClockwise, PencilSimple, Plus, Prohibit, Trash, X } from "@phosphor-icons/react";
import api from "../lib/api";
import { formatDate } from "../lib/format";
import { askForm, confirmAction } from "../lib/confirm";
import { errText } from "../lib/errors";
import RowActions from "./RowActions";

const STATUS = {
  open: ["Open · awaiting answer", "chip-overdue"],
  answered: ["Answered · to close", "chip-sent"],
  closed: ["Closed", "chip-paid"],
};
const PRIORITY = { urgent: "Urgent", high: "High", normal: "Normal", low: "Low" };
const DISCIPLINES = ["Architecture", "Interior", "Structure", "MEP", "Landscape", "Client", "Other"];
// What belongs in each view when it is empty, and what to do next.
const RFI_EMPTY = {
  active: ["No open questions", "Raise an RFI when the design team needs a written answer. The person asked replies here, the person who raised it is told, and a manager closes it."],
  mine: ["Nothing is waiting on you", "RFIs asked of you appear here until a manager closes them."],
  overdue: ["No overdue RFIs", "An RFI is overdue when it is still unanswered past its needed-by date. Overdue ones also remind the person asked."],
  closed: ["No closed RFIs yet", "Closed RFIs keep the question, the answer and the history, so nothing is lost."],
  all: ["No RFIs on this project yet", "Use Raise RFI to ask the design team, a consultant or the client a written question."],
};

function Modal({ title, children, onClose }) {
  return createPortal(
    <div className="fixed inset-0 z-[290] flex items-center justify-center p-4" onClick={onClose}>
      <div className="absolute inset-0 bg-black/40 backdrop-blur-[2px]" />
      <div onClick={(e) => e.stopPropagation()} role="dialog" aria-label={title}
        className="relative z-[291] w-full max-w-lg bg-white shadow-2xl max-h-[90vh] overflow-auto">
        <div className="flex items-start justify-between p-5 border-b border-[var(--line)]">
          <div className="font-display font-bold text-xl">{title}</div>
          <button type="button" onClick={onClose} className="btn-ghost" aria-label="Close"><X size={16} /></button>
        </div>
        <div className="p-5">{children}</div>
      </div>
    </div>, document.body);
}

/** Project RFIs: the design team's written questions. Raise -> the person asked answers -> a manager closes it (or reopens it). */
export default function ProjectRFIs({ projectId, employees = [] }) {
  const [data, setData] = useState(null);
  const [filter, setFilter] = useState("active");
  const [discFilter, setDiscFilter] = useState("");
  const [assigneeFilter, setAssigneeFilter] = useState("");
  const [editing, setEditing] = useState(null);      // null | {} new | rfi (edit)
  const [answering, setAnswering] = useState(null);
  const [viewing, setViewing] = useState(null);

  const load = () => api.get(`/projects/${projectId}/rfis`)
    .then(({ data: d }) => setData(d))
    .catch((e) => { setData({ rfis: [], counts: {}, my_ids: [] }); toast.error(errText(e, "Could not load RFIs")); });
  useEffect(() => { load(); }, [projectId]);   // eslint-disable-line react-hooks/exhaustive-deps

  const c = data?.counts || {};
  const mine = useMemo(() => new Set(data?.my_ids || []), [data]);
  const allRfis = data?.rfis || [];
  const usedDisciplines = useMemo(() => [...new Set(allRfis.map((r) => r.discipline).filter(Boolean))].sort(), [allRfis]);
  const usedAssignees = useMemo(() => {
    const m = new Map();
    for (const r of allRfis) {
      if (r.assignee_user_id && !m.has(r.assignee_user_id)) m.set(r.assignee_user_id, { key: r.assignee_user_id, name: r.assignee_name || "Assigned" });
    }
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [allRfis]);
  const rows = useMemo(() => allRfis.filter((r) => {
    if (filter === "active" && r.status === "closed") return false;
    if (filter === "mine" && !(mine.has(r.assignee_user_id) && r.status !== "closed")) return false;
    if (filter === "overdue" && !r.overdue) return false;
    if (filter === "closed" && r.status !== "closed") return false;
    if (discFilter && r.discipline !== discFilter) return false;
    if (assigneeFilter && r.assignee_user_id !== assigneeFilter) return false;
    return true;
  }), [allRfis, filter, mine, discFilter, assigneeFilter]);
  const people = employees.filter((e) => e.user_id)
    .map((e) => ({ value: e.user_id, label: `${e.first_name || ""} ${e.last_name || ""}`.trim() || e.email }));

  const act = async (r, action, note) => {
    try {
      await api.post(`/rfis/${r.id}/status`, { action, note: note || null });
      toast.success(action === "close" ? `${r.number} closed` : `${r.number} reopened`);
      load();
    } catch (e) { toast.error(errText(e, "Could not update the RFI")); }
  };
  const closeRfi = async (r) => {
    if (r.status === "answered") {
      if (!await confirmAction(`Close ${r.number}? The answer is accepted.`)) return;
      await act(r, "close");
      return;
    }
    const v = await askForm({
      title: `Withdraw ${r.number}`, body: "It was not answered. Say why it is no longer needed.",
      fields: [{ name: "note", label: "Why", multiline: true, required: true, placeholder: "e.g. Scope changed, no longer needed" }],
      confirmLabel: "Withdraw",
    });
    if (v) await act(r, "close", v.note);
  };
  const reopen = async (r) => {
    const v = await askForm({
      title: `Reopen ${r.number}`, body: "Say what the answer does not cover.",
      fields: [{ name: "note", label: "Why", multiline: true, required: true, placeholder: "What is still unclear" }],
      confirmLabel: "Reopen",
    });
    if (v) await act(r, "reopen", v.note);
  };
  const remove = async (r) => {
    if (!await confirmAction(`Delete ${r.number}? Use this only for an RFI raised by mistake.`)) return;
    try { await api.delete(`/rfis/${r.id}`); toast.success("RFI deleted"); load(); }
    catch (e) { toast.error(errText(e, "Could not delete the RFI")); }
  };

  return (
    <div className="space-y-4" data-testid="project-rfis">
      <div className="flex flex-wrap items-center gap-1.5">
        {[["active", `Open & answered ${(c.open || 0) + (c.answered || 0)}`], ["mine", "Asked of me"],
          ["overdue", `Overdue ${c.overdue || 0}`], ["closed", `Closed ${c.closed || 0}`], ["all", "All"]].map(([id, label]) => (
          <button key={id} type="button" onClick={() => setFilter(id)} aria-pressed={filter === id}
            className={`px-3 py-1.5 text-xs border rounded-full ${filter === id ? "bg-[var(--ink)] text-white border-[var(--ink)]" : "bg-white text-[var(--ink-2)] border-[var(--line)]"}`}>{label}</button>
        ))}
        {data?.can_raise && <button type="button" className="btn-primary ml-auto" onClick={() => setEditing({})} data-testid="rfi-add"><Plus size={14} /> Raise RFI</button>}
      </div>
      {(usedDisciplines.length > 0 || usedAssignees.length > 0) && (
        <div className="flex flex-wrap items-center gap-2">
          {usedDisciplines.length > 0 && (
            <select aria-label="Filter RFIs by discipline" className="input-flat text-xs bg-white" value={discFilter} onChange={(e) => setDiscFilter(e.target.value)}>
              <option value="">All disciplines</option>
              {usedDisciplines.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
          )}
          {usedAssignees.length > 0 && (
            <select aria-label="Filter RFIs by assignee" className="input-flat text-xs bg-white" value={assigneeFilter} onChange={(e) => setAssigneeFilter(e.target.value)}>
              <option value="">All assignees / consultants</option>
              {usedAssignees.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
            </select>
          )}
          {(discFilter || assigneeFilter) && (
            <button type="button" className="btn-ghost text-xs" onClick={() => { setDiscFilter(""); setAssigneeFilter(""); }}><X size={12} /> Clear</button>
          )}
        </div>
      )}

      <div className="space-y-2">
        {data === null && <div className="overline">LOADING…</div>}
        {data && rows.length === 0 && (
          <div className="border border-dashed border-[var(--line)] rounded-md p-8 text-center" data-testid="rfi-empty">
            <div className="font-semibold text-[var(--ink)]">{(RFI_EMPTY[filter] || RFI_EMPTY.all)[0]}</div>
            <p className="mt-1 text-sm text-[var(--ink-3)] max-w-md mx-auto">{(RFI_EMPTY[filter] || RFI_EMPTY.all)[1]}</p>
            {data.can_raise && (filter === "active" || filter === "all") && (
              <button type="button" className="btn-primary mt-4" onClick={() => setEditing({})} data-testid="rfi-empty-add">
                <Plus size={14} /> Raise RFI
              </button>
            )}
          </div>
        )}
        {rows.map((r) => {
          const [label, chip] = STATUS[r.status] || [r.status, "chip-draft"];
          const canAnswer = r.status !== "closed" && (data.can_manage || mine.has(r.assignee_user_id));
          const canEdit = r.status !== "closed" && (data.can_manage || mine.has(r.raised_by_user_id));
          const canDelete = r.status === "open" && !(r.reopen_count > 0) && (data.can_manage || mine.has(r.raised_by_user_id));
          return (
            <div key={r.id} className="border border-[var(--line)] rounded-md p-3 space-y-2" data-testid={`rfi-${r.number}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs text-[var(--ink-3)]">{r.number}</span>
                <span className="font-semibold">{r.subject}</span>
                <span className={`status-chip ${chip}`}>{label}</span>
                {r.overdue && <span className="text-[10px] uppercase tracking-wider text-[var(--danger)]" data-testid={`rfi-overdue-${r.number}`}>Overdue</span>}
                {["urgent", "high"].includes(r.priority) && <span className="text-[10px] uppercase tracking-wider text-[var(--danger)]">{PRIORITY[r.priority]}</span>}
              </div>
              <div className="text-xs text-[var(--ink-2)]">
                {r.discipline}{r.drawing_ref ? ` · ${r.drawing_ref}` : ""} · asked of {r.assignee_name || "nobody yet"} · raised by {r.raised_by_name || "—"}
                {r.due_date && <span className={r.overdue ? "text-[var(--danger)]" : ""}> · needed by {formatDate(r.due_date)}</span>}
                {r.reopen_count > 0 && <span> · reopened {r.reopen_count}×</span>}
              </div>
              <p className="text-sm whitespace-pre-line">{r.question}</p>
              {r.answer && (
                <div className="text-sm border-l-2 border-[var(--line)] pl-3 whitespace-pre-line" data-testid={`rfi-answer-${r.number}`}>
                  {r.answer}
                  <div className="text-[11px] text-[var(--ink-3)] mt-1">{r.answered_by_name} · {formatDate(r.answered_at)}</div>
                </div>
              )}
              <div className="flex flex-wrap items-center justify-end gap-1">
                {canAnswer && (
                  <button type="button" className="btn-primary text-xs" onClick={() => setAnswering(r)} data-testid={`rfi-answer-btn-${r.number}`}>
                    <ChatText size={13} /> {r.status === "answered" ? "Change answer" : "Answer"}
                  </button>
                )}
                {data.can_manage && r.status === "answered" && (
                  <button type="button" className="btn-ghost text-xs" onClick={() => closeRfi(r)} data-testid={`rfi-close-${r.number}`}>
                    <CheckCircle size={13} /> Close
                  </button>
                )}
                <RowActions label={`RFI ${r.number}`} testid={`rfi-actions-${r.number}`} actions={[
                  { label: "Details & history", icon: ClockCounterClockwise, onSelect: () => setViewing(r) },
                  { label: "Edit", icon: PencilSimple, hidden: !canEdit, onSelect: () => setEditing(r) },
                  { label: "Withdraw (no answer)", icon: Prohibit, hidden: !data.can_manage || r.status !== "open", onSelect: () => closeRfi(r) },
                  { label: "Reopen", icon: ArrowCounterClockwise, hidden: !data.can_manage || r.status !== "closed", onSelect: () => reopen(r) },
                  { label: "Delete", icon: Trash, danger: true, divider: true, hidden: !canDelete, onSelect: () => remove(r) },
                ]} />
              </div>
            </div>
          );
        })}
      </div>

      {editing && <RFIForm projectId={projectId} rfi={editing.id ? editing : null} people={people}
        onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {answering && <AnswerForm rfi={answering} onClose={() => setAnswering(null)}
        onSaved={() => { setAnswering(null); load(); }} />}
      {viewing && <RFIHistory rfi={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

function RFIForm({ projectId, rfi, people, onClose, onSaved }) {
  const [f, setF] = useState({
    subject: rfi?.subject || "", question: rfi?.question || "", discipline: rfi?.discipline || "Architecture",
    priority: rfi?.priority || "normal", due_date: rfi?.due_date || "",
    assignee_user_id: rfi?.assignee_user_id || "", drawing_ref: rfi?.drawing_ref || "",
  });
  const [busy, setBusy] = useState(false);
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    const body = {
      ...f, subject: f.subject.trim(), question: f.question.trim(),
      due_date: f.due_date || null, assignee_user_id: f.assignee_user_id || null,
      drawing_ref: f.drawing_ref.trim() || null,
    };
    try {
      if (rfi) await api.patch(`/rfis/${rfi.id}`, body);
      else await api.post(`/projects/${projectId}/rfis`, body);
      toast.success(rfi ? "RFI updated" : "RFI raised");
      onSaved();
    } catch (ex) { toast.error(errText(ex, "Could not save the RFI")); setBusy(false); }
  };
  const knownAssignee = !rfi?.assignee_user_id || people.some((p) => p.value === rfi.assignee_user_id);
  return (
    <Modal title={rfi ? `Edit ${rfi.number}` : "Raise an RFI"} onClose={onClose}>
      <form onSubmit={save} className="space-y-3" data-testid="rfi-form">
        <input className="input-flat w-full" placeholder="Subject, e.g. Beam size at grid C3" required minLength={3} maxLength={160}
          value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} data-testid="rfi-subject" />
        <textarea className="input-flat w-full" rows={3} required minLength={3} maxLength={2000}
          placeholder="The question, precise enough to answer in writing" value={f.question}
          onChange={(e) => setF({ ...f, question: e.target.value })} data-testid="rfi-question" />
        <div className="grid grid-cols-2 gap-3">
          <select className="input-flat" value={f.discipline} onChange={(e) => setF({ ...f, discipline: e.target.value })} aria-label="Discipline">
            {DISCIPLINES.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
          <select className="input-flat" value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value })} aria-label="Priority">
            {Object.entries(PRIORITY).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <select className="input-flat" value={f.assignee_user_id} onChange={(e) => setF({ ...f, assignee_user_id: e.target.value })}
            aria-label="Asked of" data-testid="rfi-assignee">
            <option value="">Asked of (who must answer)…</option>
            {!knownAssignee && <option value={rfi.assignee_user_id}>{rfi.assignee_name || "Current assignee"}</option>}
            {people.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
          </select>
          <input className="input-flat" placeholder="Drawing reference, e.g. A-201 rev C" maxLength={120}
            value={f.drawing_ref} onChange={(e) => setF({ ...f, drawing_ref: e.target.value })} aria-label="Drawing reference" />
          <label className="text-xs text-[var(--ink-2)] col-span-2 sm:col-span-1">Answer needed by
            <input type="date" className="input-flat w-full mt-1" value={f.due_date} onChange={(e) => setF({ ...f, due_date: e.target.value })} />
          </label>
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy} data-testid="rfi-save">{busy ? "Saving…" : rfi ? "Save" : "Raise RFI"}</button>
        </div>
      </form>
    </Modal>
  );
}

function AnswerForm({ rfi, onClose, onSaved }) {
  const [answer, setAnswer] = useState(rfi.answer || "");
  const [busy, setBusy] = useState(false);
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.post(`/rfis/${rfi.id}/answer`, { answer: answer.trim() });
      toast.success(`${rfi.number} answered. ${rfi.raised_by_name || "The person who raised it"} is told.`);
      onSaved();
    } catch (ex) { toast.error(errText(ex, "Could not send the answer")); setBusy(false); }
  };
  return (
    <Modal title={`${rfi.number}: answer`} onClose={onClose}>
      <form onSubmit={save} className="space-y-3" data-testid="rfi-answer-form">
        <div className="text-sm border-l-2 border-[var(--line)] pl-3 whitespace-pre-line">{rfi.question}</div>
        <textarea className="input-flat w-full" rows={5} required minLength={2} maxLength={4000} autoFocus
          placeholder="Write the answer in full: the decision, and the drawing and revision it applies to"
          value={answer} onChange={(e) => setAnswer(e.target.value)} data-testid="rfi-answer-text" />
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy} data-testid="rfi-answer-save">{busy ? "Sending…" : "Send answer"}</button>
        </div>
      </form>
    </Modal>
  );
}

function RFIHistory({ rfi, onClose }) {
  return (
    <Modal title={`${rfi.number} · ${rfi.subject}`} onClose={onClose}>
      <div className="space-y-3 text-sm" data-testid="rfi-history">
        <p className="whitespace-pre-line">{rfi.question}</p>
        {rfi.drawing_ref && <div className="text-xs text-[var(--ink-2)]">Drawing: {rfi.drawing_ref}</div>}
        {rfi.answer && <div className="border-l-2 border-[var(--line)] pl-3 whitespace-pre-line">{rfi.answer}</div>}
        <ol className="space-y-1 text-xs">
          {(rfi.history || []).map((h, i) => (
            <li key={i}><span className="text-[var(--ink-3)]">{formatDate(h.at)}</span> · <b>{h.action}</b> by {h.by_name || "—"}{h.note ? ` — ${h.note}` : ""}</li>
          ))}
        </ol>
      </div>
    </Modal>
  );
}
