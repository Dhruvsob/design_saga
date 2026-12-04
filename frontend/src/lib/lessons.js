// Lessons learned (pure, unit-tested). Rules live in backend/routes/lessons.py.

export const LESSON_CATEGORIES = [
  ["design", "Design"], ["client", "Client"], ["cost", "Cost & fees"], ["schedule", "Schedule"],
  ["site", "Site & execution"], ["vendor", "Vendors"], ["team", "Team"], ["other", "Other"],
];

export const LESSON_KINDS = [["improve", "To improve"], ["went_well", "Went well"]];

export function categoryLabel(key) {
  return (LESSON_CATEGORIES.find(([k]) => k === key) || [null, "Other"])[1];
}

/** {improve: [...], went_well: [...]}, each newest first as the server sends them. */
export function splitLessons(lessons) {
  const out = { improve: [], went_well: [] };
  for (const lesson of lessons || []) (out[lesson.kind] || out.improve).push(lesson);
  return out;
}

/** At the last stage (handover) with nothing recorded, the overview asks for lessons. */
export function needsLessons(stage, stages, count) {
  const last = (stages || [])[(stages || []).length - 1];
  return Boolean(last) && stage === last && !Number(count);
}

/** Fields for the add/edit form (askForm). */
export function lessonFields(lesson) {
  return [
    { name: "kind", label: "This was", options: LESSON_KINDS.map(([value, label]) => ({ value, label })),
      defaultValue: lesson?.kind || "improve" },
    { name: "category", label: "Area", options: LESSON_CATEGORIES.map(([value, label]) => ({ value, label })),
      defaultValue: lesson?.category || "other" },
    { name: "title", label: "What happened", required: true, defaultValue: lesson?.title || "",
      placeholder: "For example: the kitchen shutters arrived two weeks late" },
    { name: "next_time", label: "What to do next time", multiline: true, defaultValue: lesson?.next_time || "",
      placeholder: "For example: order shutters at the tender stage" },
    { name: "detail", label: "More detail (optional)", multiline: true, defaultValue: lesson?.detail || "" },
  ];
}
