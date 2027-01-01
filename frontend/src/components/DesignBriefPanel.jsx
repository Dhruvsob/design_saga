import { useEffect, useState } from "react";
import { toast } from "sonner";
import { FloppyDisk } from "@phosphor-icons/react";
import api from "../lib/api";
import { useAuth } from "../context/AuthContext";
import { formatDate } from "../lib/format";
import { safeFileUrl } from "../lib/url";

const EMPTY = {
  property_subtype: "",
  carpet_area_sqft: "",
  built_up_area_sqft: "",
  style_preferences: "",
  objectives: "",
  room_requirements: "",
  functional_requirements: "",
  target_budget: "",
  target_timeline: "",
  reference_links_text: "",
  notes: "",
};

/** Structured Design Brief stored on `projects.design_brief`. */
export default function DesignBriefPanel({ projectId }) {
  const { hasPerm } = useAuth();
  const canEdit = hasPerm("projects.update");
  const [form, setForm] = useState(EMPTY);
  const [meta, setMeta] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api.get(`/projects/${projectId}/design-brief`)
      .then(({ data }) => {
        if (!alive) return;
        const b = data?.design_brief || {};
        setMeta(b.updated_at ? { updated_at: b.updated_at, updated_by_name: b.updated_by_name } : null);
        setForm({
          property_subtype: b.property_subtype || "",
          carpet_area_sqft: b.carpet_area_sqft ?? "",
          built_up_area_sqft: b.built_up_area_sqft ?? "",
          style_preferences: b.style_preferences || "",
          objectives: b.objectives || "",
          room_requirements: b.room_requirements || "",
          functional_requirements: b.functional_requirements || "",
          target_budget: b.target_budget ?? "",
          target_timeline: b.target_timeline || "",
          reference_links_text: (b.reference_links || []).join("\n"),
          notes: b.notes || "",
        });
      })
      .catch((e) => toast.error(e?.response?.data?.detail || "Could not load design brief"))
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [projectId]);

  const save = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const links = form.reference_links_text
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      const payload = {
        property_subtype: form.property_subtype || null,
        carpet_area_sqft: form.carpet_area_sqft === "" ? null : Number(form.carpet_area_sqft),
        built_up_area_sqft: form.built_up_area_sqft === "" ? null : Number(form.built_up_area_sqft),
        style_preferences: form.style_preferences || null,
        objectives: form.objectives || null,
        room_requirements: form.room_requirements || null,
        functional_requirements: form.functional_requirements || null,
        target_budget: form.target_budget === "" ? null : Number(form.target_budget),
        target_timeline: form.target_timeline || null,
        reference_links: links,
        notes: form.notes || null,
      };
      const { data } = await api.put(`/projects/${projectId}/design-brief`, payload);
      const b = data?.design_brief || {};
      setMeta(b.updated_at ? { updated_at: b.updated_at, updated_by_name: b.updated_by_name } : null);
      toast.success("Design brief saved");
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Could not save design brief");
    } finally { setSaving(false); }
  };

  if (loading) return <div className="p-6 overline">LOADING DESIGN BRIEF…</div>;

  const savedLinks = form.reference_links_text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);

  return (
    <form onSubmit={save} className="border border-[var(--line)] bg-white p-5 space-y-4" data-testid="design-brief-form">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] pb-3">
        <div>
          <div className="overline">DESIGN BRIEF</div>
          <div className="text-xs text-[var(--ink-2)] mt-0.5">
            Capture client requirements, property scope, room program, style direction and moodboard links before concept freeze.
          </div>
        </div>
        {meta?.updated_at && (
          <div className="text-xs text-[var(--ink-3)]">
            Last saved {formatDate(meta.updated_at)}{meta.updated_by_name ? ` by ${meta.updated_by_name}` : ""}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <label className="text-xs text-[var(--ink-2)]">Property type / subtype
          <input disabled={!canEdit} className="input-flat w-full mt-1" placeholder="e.g. 4BHK Apartment, Corporate HQ"
            value={form.property_subtype} onChange={(e) => setForm({ ...form, property_subtype: e.target.value })} />
        </label>
        <label className="text-xs text-[var(--ink-2)]">Carpet area (sq.ft)
          <input disabled={!canEdit} type="number" min="0" step="0.01" className="input-flat w-full mt-1" placeholder="e.g. 2400"
            value={form.carpet_area_sqft} onChange={(e) => setForm({ ...form, carpet_area_sqft: e.target.value })} />
        </label>
        <label className="text-xs text-[var(--ink-2)]">Built-up area (sq.ft)
          <input disabled={!canEdit} type="number" min="0" step="0.01" className="input-flat w-full mt-1" placeholder="e.g. 3100"
            value={form.built_up_area_sqft} onChange={(e) => setForm({ ...form, built_up_area_sqft: e.target.value })} />
        </label>
        <label className="text-xs text-[var(--ink-2)] md:col-span-1">Style preferences
          <input disabled={!canEdit} className="input-flat w-full mt-1" placeholder="e.g. Warm minimalist, Japandi"
            value={form.style_preferences} onChange={(e) => setForm({ ...form, style_preferences: e.target.value })} />
        </label>
        <label className="text-xs text-[var(--ink-2)]">Target budget (₹)
          <input disabled={!canEdit} type="number" min="0" step="1" className="input-flat w-full mt-1" placeholder="e.g. 4500000"
            value={form.target_budget} onChange={(e) => setForm({ ...form, target_budget: e.target.value })} />
        </label>
        <label className="text-xs text-[var(--ink-2)]">Target timeline
          <input disabled={!canEdit} className="input-flat w-full mt-1" placeholder="e.g. 6 months / Diwali handover"
            value={form.target_timeline} onChange={(e) => setForm({ ...form, target_timeline: e.target.value })} />
        </label>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <label className="text-xs text-[var(--ink-2)]">Project objectives &amp; client priorities
          <textarea disabled={!canEdit} rows={3} className="input-flat w-full mt-1"
            placeholder="Key goals, lifestyle needs, must-haves…"
            value={form.objectives} onChange={(e) => setForm({ ...form, objectives: e.target.value })} />
        </label>
        <label className="text-xs text-[var(--ink-2)]">Room-wise requirements
          <textarea disabled={!canEdit} rows={3} className="input-flat w-full mt-1"
            placeholder="Living, Kitchen, Master Suite, Pooja Room, Study…"
            value={form.room_requirements} onChange={(e) => setForm({ ...form, room_requirements: e.target.value })} />
        </label>
        <label className="text-xs text-[var(--ink-2)]">Functional / technical requirements
          <textarea disabled={!canEdit} rows={3} className="input-flat w-full mt-1"
            placeholder="Vastu, acoustic, HVAC, smart home, storage, accessibility…"
            value={form.functional_requirements} onChange={(e) => setForm({ ...form, functional_requirements: e.target.value })} />
        </label>
        <label className="text-xs text-[var(--ink-2)]">Reference / moodboard links (one per line, https://)
          <textarea disabled={!canEdit} rows={3} className="input-flat w-full mt-1 font-mono text-xs"
            placeholder="https://pinterest.com/..."
            value={form.reference_links_text} onChange={(e) => setForm({ ...form, reference_links_text: e.target.value })} />
        </label>
      </div>

      {savedLinks.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {savedLinks.map((u, idx) => {
            const safe = safeFileUrl(u);
            return safe ? (
              <a key={`${idx}-${u}`} href={safe} target="_blank" rel="noopener noreferrer"
                className="text-xs underline text-[var(--accent-strong)] hover:opacity-80">
                Reference {idx + 1}
              </a>
            ) : null;
          })}
        </div>
      )}

      <label className="block text-xs text-[var(--ink-2)]">Additional brief notes
        <textarea disabled={!canEdit} rows={2} className="input-flat w-full mt-1"
          placeholder="Constraints, society rules, existing furniture to retain…"
          value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
      </label>

      {canEdit && (
        <div className="flex justify-end">
          <button type="submit" disabled={saving} className="btn-primary" data-testid="design-brief-save">
            <FloppyDisk size={14} /> {saving ? "Saving…" : "Save design brief"}
          </button>
        </div>
      )}
    </form>
  );
}
