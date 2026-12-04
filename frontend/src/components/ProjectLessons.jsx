import { useEffect, useState } from "react";
import { toast } from "sonner";
import { MagnifyingGlass, PencilSimple, Plus, Trash } from "@phosphor-icons/react";
import api from "../lib/api";
import { errText } from "../lib/errors";
import { formatDate } from "../lib/format";
import { askForm, confirmAction } from "../lib/confirm";
import { categoryLabel, lessonFields, splitLessons } from "../lib/lessons";
import RowActions from "./RowActions";

function LessonCard({ lesson, showProject, onEdit, onDelete }) {
  return (
    <article className="border border-[var(--line)] rounded-md p-3" data-testid="lesson-card">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="font-semibold text-sm leading-snug">{lesson.title}</div>
          {lesson.next_time && <p className="text-sm text-[var(--ink-2)] mt-1"><span className="font-semibold">Next time:</span> {lesson.next_time}</p>}
          {lesson.detail && <p className="text-xs text-[var(--ink-3)] mt-1 whitespace-pre-line">{lesson.detail}</p>}
          <div className="text-[11px] text-[var(--ink-3)] mt-2">
            <span className="status-chip chip-draft !text-[10px] mr-1.5">{categoryLabel(lesson.category)}</span>
            {showProject && lesson.project_name ? `${lesson.project_name} · ` : ""}{lesson.created_by_name || "Someone"} · {formatDate(lesson.created_at)}
          </div>
        </div>
        {lesson.can_edit && onEdit && (
          <RowActions label={`lesson ${lesson.title}`} actions={[
            { label: "Edit", icon: PencilSimple, onSelect: () => onEdit(lesson) },
            { label: "Delete", icon: Trash, danger: true, divider: true, onSelect: () => onDelete(lesson) },
          ]} />
        )}
      </div>
    </article>
  );
}

/** Lessons learned on a project, lessons from earlier projects of its type, and a search of all of them. */
export default function ProjectLessons({ projectId, onChanged }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState(null);

  const load = () => {
    setFailed(false);
    return api.get(`/projects/${projectId}/lessons`).then(({ data: d }) => setData(d)).catch(() => setFailed(true));
  };
  useEffect(() => { load(); }, [projectId]);   // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (lesson) => {
    const values = await askForm({
      title: lesson ? "Edit lesson" : "Record a lesson",
      body: lesson ? null : "Short and specific helps the next project most.",
      fields: lessonFields(lesson), confirmLabel: lesson ? "Save" : "Record lesson",
    });
    if (!values) return;
    try {
      if (lesson) await api.patch(`/lessons/${lesson.id}`, values);
      else await api.post(`/projects/${projectId}/lessons`, values);
      toast.success(lesson ? "Lesson updated" : "Lesson recorded");
      await load();
      onChanged?.();
    } catch (e) {
      toast.error(errText(e, "The lesson could not be saved"));
    }
  };

  const remove = async (lesson) => {
    if (!await confirmAction({ title: "Delete this lesson?", body: lesson.title, confirmLabel: "Delete", danger: true })) return;
    try {
      await api.delete(`/lessons/${lesson.id}`);
      toast.success("Lesson deleted");
      await load();
      onChanged?.();
    } catch (e) {
      toast.error(errText(e, "The lesson could not be deleted"));
    }
  };

  const search = async (e) => {
    e.preventDefault();
    const q = query.trim();
    if (!q) { setFound(null); return; }
    try {
      const { data: d } = await api.get("/lessons", { params: { q } });
      setFound(d.lessons || []);
    } catch (ex) {
      toast.error(errText(ex, "Could not search the lessons"));
    }
  };

  if (failed) {
    return (
      <div className="border border-dashed border-[var(--line)] rounded-md p-6 text-center text-sm" data-testid="project-lessons">
        The lessons could not be loaded. <button type="button" className="font-semibold underline" onClick={load}>Try again</button>
      </div>
    );
  }
  if (!data) return <div className="overline">LOADING…</div>;

  const groups = splitLessons(data.lessons);
  return (
    <div className="space-y-6" data-testid="project-lessons">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="text-sm text-[var(--ink-2)] max-w-2xl">
          What this project taught the studio: what went well, and what to do differently next time.
          Record them as they happen, and at handover.
        </p>
        {data.can_write && <button type="button" className="btn-primary" onClick={() => save(null)} data-testid="lesson-add"><Plus size={14} /> Record a lesson</button>}
      </div>

      {data.lessons.length === 0 ? (
        <div className="border border-dashed border-[var(--line)] rounded-md p-6 text-center text-sm text-[var(--ink-3)]">
          No lessons recorded on this project yet.
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {[["improve", "TO IMPROVE"], ["went_well", "WENT WELL"]].map(([key, label]) => (
            <section key={key} aria-label={label.toLowerCase()}>
              <div className="overline mb-2">{label} · {groups[key].length}</div>
              <div className="space-y-2">
                {groups[key].map((l) => <LessonCard key={l.id} lesson={l} onEdit={save} onDelete={remove} />)}
                {groups[key].length === 0 && <div className="text-xs text-[var(--ink-3)]">None yet.</div>}
              </div>
            </section>
          ))}
        </div>
      )}

      {data.related.length > 0 && (
        <section aria-label="Lessons from earlier projects" data-testid="lessons-related">
          <div className="overline mb-2">FROM EARLIER {String(data.project_type || "").toUpperCase()} PROJECTS</div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-2">
            {data.related.map((l) => <LessonCard key={l.id} lesson={l} showProject />)}
          </div>
        </section>
      )}

      <section aria-label="Search all lessons">
        <form onSubmit={search} className="flex flex-wrap items-center gap-2" role="search">
          <label className="sr-only" htmlFor="lesson-search">Search all lessons</label>
          <input id="lesson-search" className="input-flat flex-1 min-w-[220px]" placeholder="Search every project's lessons, for example: shutters"
                 value={query} onChange={(e) => setQuery(e.target.value)} data-testid="lesson-search" />
          <button type="submit" className="btn-ghost"><MagnifyingGlass size={14} /> Search</button>
        </form>
        {found && (
          <div className="mt-3 space-y-2" data-testid="lesson-results">
            {found.length === 0 && <div className="text-sm text-[var(--ink-3)]">No lesson mentions “{query.trim()}”.</div>}
            {found.map((l) => <LessonCard key={l.id} lesson={l} showProject />)}
          </div>
        )}
      </section>
    </div>
  );
}
