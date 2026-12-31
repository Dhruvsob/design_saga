import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import api from "../lib/api";
import { toast } from "sonner";
import { useAuth } from "../context/AuthContext";
import { dateForInput } from "../lib/format";
import { errText } from "../lib/errors";
import { Calendar, Plus, Trash, PencilSimple } from "@phosphor-icons/react";
import { askForm, confirmAction } from "../lib/confirm";
import RowActions from "../components/RowActions";
import PageHero from "../components/PageHero";

const KINDS = [
  { id: "national", label: "National", color: "#9F241C" },
  { id: "festival", label: "Festival", color: "#8A5E00" },
  { id: "optional", label: "Optional", color: "#52525B" },
  { id: "company",  label: "Company",  color: "#5F5A4B" },
  { id: "regional", label: "Regional", color: "#1D633E" },
];

const kindMeta = (id) => KINDS.find((k) => k.id === id) || KINDS[3];

export default function Holidays() {
  const { hasPerm } = useAuth();
  const currentYear = Number(dateForInput(new Date()).slice(0, 4));
  const [searchParams, setSearchParams] = useSearchParams();
  const parsedYear = Number(searchParams.get("year"));
  const [year, setYearState] = useState(parsedYear >= 2000 && parsedYear <= 2100 ? parsedYear : currentYear);
  const setYear = (next) => {
    setYearState(next);
    const p = new URLSearchParams(searchParams);
    p.set("year", String(next));
    setSearchParams(p, { replace: true });
  };
  const [search, setSearch] = useState("");
  const [rows, setRows] = useState([]);
  const [offs, setOffs] = useState([]);
  const [loading, setLoading] = useState(false);
  const [form, setForm] = useState({
    date: "", name: "", kind: "company", recurring: false, description: "",
  });
  const canCreate = hasPerm("holidays.create");
  const canUpdate = hasPerm("holidays.update");
  const canDelete = hasPerm("holidays.delete");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const { data } = await api.get(
        `/holidays?year=${year}&include_weekly_off=true`,
      );
      setRows(data.holidays || []);
      setOffs(data.weekly_off_dates || []);
    } catch (e) {
      toast.error(errText(e, "Could not load holidays"));
    } finally {
      setLoading(false);
    }
  }, [year]);

  useEffect(() => { load(); }, [load]);

  const grouped = useMemo(() => {
    const q = search.trim().toLowerCase();
    const g = {};
    rows.filter((r) => !q || `${r.name} ${r.kind} ${r.date}`.toLowerCase().includes(q)).forEach((r) => {
      const m = r.date.slice(0, 7);
      (g[m] = g[m] || []).push(r);
    });
    return g;
  }, [rows, search]);

  const create = async () => {
    if (!form.date || !form.name.trim()) {
      toast.error("Date and name are required");
      return;
    }
    try {
      await api.post("/holidays", form);
      toast.success("Holiday added");
      setForm({ date: "", name: "", kind: "company", recurring: false, description: "" });
      load();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Failed to add");
    }
  };

  // e.g. 1st and 4th Saturday of every month as company holidays (paid days off).
  const addSaturdays = async () => {
    const v = await askForm({
      title: `Saturday holidays for ${year}`,
      body: "Adds the chosen Saturdays of every month as company holidays. Dates already added are skipped; you can still delete any single day afterwards.",
      fields: [
        { name: "which", label: "Which Saturdays (comma separated: 1, 2, 3, 4, 5)", required: true, defaultValue: "1, 4" },
        { name: "from", label: "Starting from", type: "date", defaultValue: `${year}-01-01` },
      ],
      confirmLabel: "Add Saturdays",
    });
    if (!v) return;
    const nths = [...new Set(String(v.which).split(/[^1-5]+/).filter(Boolean).map(Number))];
    if (!nths.length) { toast.error("Enter Saturday numbers between 1 and 5"); return; }
    const from = v.from || `${year}-01-01`;
    const existing = new Set(rows.map((r) => r.date));
    const label = (n) => ["1st", "2nd", "3rd", "4th", "5th"][n - 1];
    const dates = [];
    for (let m = 0; m < 12; m += 1) {
      let nth = 0;
      for (let d = 1; d <= 31; d += 1) {
        const dt = new Date(Date.UTC(year, m, d));
        if (dt.getUTCMonth() !== m) break;
        if (dt.getUTCDay() !== 6) continue;
        nth += 1;
        const iso = dt.toISOString().slice(0, 10);
        if (nths.includes(nth) && iso >= from && !existing.has(iso)) dates.push([iso, nth]);
      }
    }
    let added = 0;
    for (const [date, nth] of dates) {
      try {
        await api.post("/holidays", { date, name: `${label(nth)} Saturday`, kind: "company" });
        added += 1;
      } catch (e) {
        if (e?.response?.status !== 409) { toast.error(e?.response?.data?.detail || `Could not add ${date}`); break; }
      }
    }
    toast.success(added ? `Added ${added} Saturday holiday${added === 1 ? "" : "s"}` : "Those Saturdays were already added");
    load();
  };

  const edit = async (h) => {
    const v = await askForm({
      title: `Edit ${h.name}`,
      body: "Changes apply immediately to attendance and payroll for this date.",
      fields: [
        { name: "date", label: "Date", type: "date", required: true, defaultValue: h.date },
        { name: "name", label: "Holiday name", required: true, defaultValue: h.name },
        { name: "kind", label: "Type", type: "select", defaultValue: h.kind || "company",
          options: KINDS.map((k) => ({ value: k.id, label: k.label })) },
        { name: "description", label: "Notes (optional)", defaultValue: h.description || "" },
      ],
      confirmLabel: "Save changes",
    });
    if (!v) return;
    try {
      await api.patch(`/holidays/${h.id}`, {
        date: v.date, name: String(v.name || "").trim(), kind: v.kind, description: v.description || "",
      });
      toast.success("Holiday updated");
      load();
    } catch (e) {
      toast.error(errText(e, "Could not update holiday"));
    }
  };

  const del = async (id) => {
    if (!await confirmAction("Delete this holiday?")) return;
    try {
      await api.delete(`/holidays/${id}`);
      toast.success("Deleted");
      load();
    } catch (e) {
      toast.error(errText(e, "Could not delete holiday"));
    }
  };

  return (
    <div className="space-y-6" data-testid="holidays-page">
      <PageHero title="Holidays" kicker="Company holidays, weekly offs and festival days. Applied automatically to attendance and payroll.">
        <div className="flex flex-wrap items-center gap-2">
          <label className="overline">YEAR</label>
          <input placeholder="0"
            type="number" min="2000" max="2100" value={year} aria-label="Year"
            data-testid="holiday-year-input"
            onChange={(e) => setYear(Number(e.target.value) || currentYear)}
            className="border border-[var(--line)] rounded-md w-24 text-sm px-2 py-1"
          />
          {canCreate && (
            <button className="btn-ghost text-xs" onClick={addSaturdays} data-testid="holiday-saturdays">
              <Calendar size={14} /> Add Saturdays
            </button>
          )}
        </div>
      </PageHero>

      {canCreate && <div className="card-flat" data-testid="holiday-add">
        <div className="overline mb-2">ADD HOLIDAY</div>
        <div className="grid grid-cols-1 md:grid-cols-6 gap-2">
          <input
            type="date" value={form.date} aria-label="Holiday date"
            onChange={(e) => setForm({ ...form, date: e.target.value })}
            className="input-flat md:col-span-1"
            data-testid="holiday-date-input"
          />
          <input
            type="text" placeholder="Holiday name (e.g., Republic Day)" aria-label="Holiday name"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            className="input-flat md:col-span-2"
            data-testid="holiday-name-input"
          />
          <select aria-label="Holiday type"
            value={form.kind}
            onChange={(e) => setForm({ ...form, kind: e.target.value })}
            className="input-flat"
            data-testid="holiday-kind-select"
          >
            {KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
          </select>
          <label className="flex items-center gap-1 text-xs">
            <input
              type="checkbox" checked={form.recurring}
              onChange={(e) => setForm({ ...form, recurring: e.target.checked })}
              data-testid="holiday-recurring-checkbox"
            />
            Every year
          </label>
          <button
            className="btn-primary text-sm flex items-center gap-1 justify-center"
            onClick={create}
            data-testid="holiday-add-btn"
          >
            <Plus size={14} /> Add
          </button>
        </div>
      </div>}

      <div className="flex flex-wrap items-center gap-2">
        {KINDS.map((k) => {
          const cnt = rows.filter((r) => r.kind === k.id).length;
          return (
            <span key={k.id} className="text-xs px-2.5 py-1 rounded-full border border-[var(--line)] bg-white" style={{ color: k.color }}>
              {k.label}: <b>{cnt}</b>
            </span>
          );
        })}
        <input className="input-flat ml-auto min-w-[200px]" placeholder="Search holidays…"
          value={search} onChange={(e) => setSearch(e.target.value)} data-testid="holiday-search" />
      </div>

      {loading && <div className="overline">LOADING…</div>}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {Object.keys(grouped).sort().map((m) => (
          <div key={m} className="card-flat">
            <div className="overline mb-2">
              {new Date(m + "-01").toLocaleDateString("en-IN", { month: "long", year: "numeric" })}
            </div>
            <div className="overflow-x-auto"><table className="w-full text-sm">
              <tbody>
                {grouped[m].sort((a, b) => a.date.localeCompare(b.date)).map((h) => {
                  const meta = kindMeta(h.kind);
                  return (
                    <tr key={h.id + h.date} className="border-b border-[var(--hover)]" data-testid="holiday-row">
                      <td className="py-1.5 font-mono text-xs w-16">{h.date.slice(-2)}</td>
                      <td className="py-1.5">
                        <div className="font-medium">{h.name}</div>
                        <span className="text-xs" style={{ color: meta.color }}>{meta.label}{h.recurring && " · recurring"}</span>
                      </td>
                      <td className="py-1.5 text-right">
                        <RowActions label={h.name} testid={`holiday-actions-${h.id}`} actions={[
                          { label: "Edit", icon: PencilSimple, onSelect: () => edit(h), testid: `holiday-edit-${h.id}`,
                            hidden: !(canUpdate && !h.materialized_from_recurring) },
                          { label: "Delete", icon: Trash, danger: true, onSelect: () => del(h.id), testid: `holiday-delete-${h.id}`,
                            hidden: !(canDelete && !h.materialized_from_recurring) },
                        ]} />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table></div>
          </div>
        ))}
        {rows.length === 0 && !loading && (
          <div className="col-span-full text-sm text-[var(--ink-3)] italic">
            No holidays configured for {year}. Add company + festival days above.
          </div>
        )}
      </div>

      {offs.length > 0 && (
        <div className="card-flat">
          <div className="overline mb-2">WEEKLY-OFF SUMMARY ({offs.length} DAYS IN {year})</div>
          <div className="text-xs text-[var(--ink-2)]">
            Based on the attendance policy (Sunday by default). Adjust weekly-off days from Attendance → Policy.
          </div>
        </div>
      )}
    </div>
  );
}
