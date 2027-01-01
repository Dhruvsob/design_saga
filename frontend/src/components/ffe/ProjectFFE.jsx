import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import {
  Plus, MagnifyingGlass, CaretDown, CaretRight, ArrowSquareOut,
  CheckSquare, Sparkle, X, Trash, BookmarkSimple, Stack,
  ListBullets, FilePdf, PencilSimple, WarningCircle, Copy, DownloadSimple,
} from "@phosphor-icons/react";
import { downloadCsv } from "../../lib/csv";
import api, { optionalList } from "../../lib/api";
import { useAuth } from "../../context/AuthContext";
import { confirmAction } from "../../lib/confirm";
import { safeExternalUrl } from "../../lib/url";
import {
  FFE_STATUSES, FFE_UNITS, FFE_DIM_UNITS, ITEM_TYPE_LABEL,
  statusMeta, buildTree, fmtQty, partiesText,
  isItemDone, partyKey, buildAgencyOptions, buildAssigneeOptions, remainingByRoom,
} from "./ffeConstants";
import FFEThumb from "./FFEThumb";
import FFEItemDrawer from "./FFEItemDrawer";
import FFEPreview from "./FFEPreview";

const EMPTY_ITEM = {
  area_id: "",
  parent_item_id: "",
  item_type: "product",
  title: "",
  description: "",
  category_id: "",
  category_name: "",
  quantity: 1,
  unit: "Nos",
  brand: "",
  color: "",
  material: "",
  finish: "",
  dim_length: "",
  dim_width: "",
  dim_height: "",
  dim_depth: "",
  dim_unit: "in",
  lead_time: "",
  status: "Selection Req.",
  party_name: "",
  party_vendor_id: "",
  party_role: "agency",
  product_url: "",
  external_image_url: "",
  remarks: "",
  save_to_library: false,
};

export default function ProjectFFE({ projectId, initialMode = "tracker", onTasksChanged }) {
  const navigate = useNavigate();
  const { hasPerm } = useAuth();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [mode, setMode] = useState(initialMode); // tracker | preview
  const [showSummaryTable, setShowSummaryTable] = useState(true);
  const [search, setSearch] = useState("");
  const [filterChip, setFilterChip] = useState("all");
  const [areaFilter, setAreaFilter] = useState("all");
  const [catFilter, setCatFilter] = useState("all");
  const [agencyFilter, setAgencyFilter] = useState("all");
  const [assigneeFilter, setAssigneeFilter] = useState("all");
  const [collapsedAreas, setCollapsedAreas] = useState({});
  const [collapsedItems, setCollapsedItems] = useState({});

  // Supporting lookup lists
  const [vendors, setVendors] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [library, setLibrary] = useState([]);

  // Modals & Drawer
  const [selectedItemId, setSelectedItemId] = useState(null);
  const [areaModal, setAreaModal] = useState(null); // null | {edit?: area, parent_area_id?: string}
  const [areaForm, setAreaForm] = useState({ name: "", code: "", area_sqft: "", parent_area_id: "", notes: "" });
  const [itemModal, setItemModal] = useState(null); // null | {area_id, parent_item}
  const [itemForm, setItemForm] = useState(EMPTY_ITEM);
  const [uploadFile, setUploadFile] = useState(null);
  const [extracting, setExtracting] = useState(false);
  const [showNewCat, setShowNewCat] = useState(false);
  const [newCatName, setNewCatName] = useState("");
  const [libModal, setLibModal] = useState(false);
  const [libTargetArea, setLibTargetArea] = useState("");
  const [libSearch, setLibSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [seeding, setSeeding] = useState(false);

  const load = useCallback(async () => {
    try {
      const { data: d } = await api.get(`/projects/${projectId}/ffe`);
      setData(d);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not load FF&E Schedule");
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (initialMode === "preview" || initialMode === "tracker") setMode(initialMode); }, [initialMode]);

  const ensureLookups = useCallback(async () => {
    if (!vendors.length) {
      const { data: v } = await optionalList(hasPerm("vendors.read"), "/vendors");
      setVendors(Array.isArray(v) ? v : v?.items || v?.vendors || []);
    }
    if (!employees.length) {
      const { data: e } = await optionalList(hasPerm("employees.read"), "/employees");
      const list = Array.isArray(e) ? e : e?.employees || [];
      setEmployees(list.filter((x) => x.employment_status !== "terminated"));
    }
  }, [hasPerm, vendors.length, employees.length]);

  const openLibraryImport = async (areaId = "") => {
    const canLib = hasPerm("quotations.read") || hasPerm("vendors.read") || hasPerm("purchase_orders.read");
    if (canLib && !library.length) {
      const { data: p } = await optionalList(true, "/products", { params: { page_size: 100 } });
      setLibrary(Array.isArray(p) ? p : p?.items || []);
    }
    setLibTargetArea(areaId || data?.areas?.[0]?.id || "");
    setLibSearch("");
    setLibModal(true);
  };

  const openAreaModal = (opts = {}) => {
    const edit = opts.edit;
    setAreaForm(
      edit
        ? {
            name: edit.name || "",
            code: edit.code || "",
            area_sqft: edit.area_sqft ?? "",
            parent_area_id: edit.parent_area_id || "",
            notes: edit.notes || "",
          }
        : { name: "", code: "", area_sqft: "", parent_area_id: opts.parent_area_id || "", notes: "" }
    );
    setAreaModal(opts);
  };

  const saveArea = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const body = {
        name: areaForm.name.trim(),
        code: areaForm.code.trim() || null,
        area_sqft: areaForm.area_sqft === "" ? null : Number(areaForm.area_sqft),
        parent_area_id: areaForm.parent_area_id || null,
        notes: areaForm.notes.trim() || null,
      };
      if (areaModal?.edit) {
        await api.patch(`/ffe/areas/${areaModal.edit.id}`, body);
        toast.success("Area updated");
      } else {
        await api.post(`/projects/${projectId}/ffe/areas`, body);
        toast.success(`Area "${body.name}" added`);
      }
      setAreaModal(null);
      await load();
    } catch (ex) {
      toast.error(ex?.response?.data?.detail || "Could not save area");
    } finally {
      setSaving(false);
    }
  };

  const deleteArea = async (area) => {
    if (!await confirmAction(`Delete area “${area.name}” and all items inside it?`)) return;
    try {
      await api.delete(`/ffe/areas/${area.id}`);
      toast.success("Area removed");
      await load();
      onTasksChanged?.();
    } catch (ex) {
      toast.error(ex?.response?.data?.detail || "Could not remove area");
    }
  };

  const openItemModal = async (areaId = "", parentItem = null) => {
    await ensureLookups();
    setUploadFile(null);
    setShowNewCat(false);
    setNewCatName("");
    setItemForm({
      ...EMPTY_ITEM,
      area_id: parentItem?.area_id || areaId || data?.areas?.[0]?.id || "",
      parent_item_id: parentItem?.id || "",
    });
    setItemModal({ area_id: areaId, parent_item: parentItem });
  };

  const extractInModal = async () => {
    const u = itemForm.product_url.trim();
    if (!u) return;
    setExtracting(true);
    try {
      const { data: ex } = await api.post("/ffe/extract-url", { url: u });
      if (!ex.ok) {
        toast.warning(ex.message || "Could not auto-extract from that link — enter details manually.");
        return;
      }
      setItemForm((prev) => ({
        ...prev,
        product_url: ex.url || prev.product_url,
        title: prev.title || ex.title || "",
        description: prev.description || ex.description || "",
        brand: prev.brand || ex.brand || "",
        color: prev.color || ex.color || "",
        material: prev.material || ex.material || "",
        external_image_url: ex.image_url || prev.external_image_url,
      }));
      toast.success("Details & image extracted from URL!");
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not fetch URL");
    } finally {
      setExtracting(false);
    }
  };

  const createInlineCategory = async () => {
    const nm = newCatName.trim();
    if (!nm) return;
    try {
      const { data: cat } = await api.post("/ffe/categories", { name: nm });
      setData((prev) => ({
        ...prev,
        categories: prev.categories.some((c) => c.id === cat.id) ? prev.categories : [...prev.categories, cat],
      }));
      setItemForm((prev) => ({ ...prev, category_id: cat.id, category_name: cat.name }));
      setNewCatName("");
      setShowNewCat(false);
      toast.success(`Category "${cat.name}" added`);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not add category");
    }
  };

  const saveNewItem = async (e) => {
    e.preventDefault();
    if (!itemForm.area_id) {
      toast.error("Select or create an area first");
      return;
    }
    setSaving(true);
    try {
      const parties = [];
      if (itemForm.party_vendor_id) {
        const v = vendors.find((x) => x.id === itemForm.party_vendor_id);
        if (v) parties.push({ vendor_id: v.id, name: v.name, role: itemForm.party_role });
      } else if (itemForm.party_name.trim()) {
        parties.push({ vendor_id: null, name: itemForm.party_name.trim(), role: itemForm.party_role });
      }
      const cat = (data?.categories || []).find((c) => c.id === itemForm.category_id);
      const { data: created } = await api.post(`/projects/${projectId}/ffe/items`, {
        area_id: itemForm.area_id,
        parent_item_id: itemForm.parent_item_id || null,
        item_type: itemForm.item_type,
        title: itemForm.title.trim(),
        description: itemForm.description.trim() || null,
        category_id: itemForm.category_id || null,
        category_name: cat?.name || itemForm.category_name || null,
        quantity: itemForm.quantity === "" ? 1 : Number(itemForm.quantity),
        unit: itemForm.unit || "Nos",
        brand: itemForm.brand.trim() || null,
        color: itemForm.color.trim() || null,
        material: itemForm.material.trim() || null,
        finish: itemForm.finish.trim() || null,
        dim_length: itemForm.dim_length.trim() || null,
        dim_width: itemForm.dim_width.trim() || null,
        dim_height: itemForm.dim_height.trim() || null,
        dim_depth: itemForm.dim_depth.trim() || null,
        dim_unit: itemForm.dim_unit || "in",
        lead_time: itemForm.lead_time.trim() || null,
        status: itemForm.status || "Pending",
        parties,
        product_url: itemForm.product_url.trim() || null,
        external_image_url: uploadFile ? null : (itemForm.external_image_url.trim() || null),
        remarks: itemForm.remarks.trim() || null,
        save_to_library: Boolean(itemForm.save_to_library),
      });

      if (uploadFile && created?.id) {
        const body = new FormData();
        body.append("kind", itemForm.item_type === "swatch" ? "swatch" : "image");
        body.append("set_primary", "true");
        body.append("upload", uploadFile);
        await api.post(`/ffe/items/${created.id}/media`, body);
      }
      toast.success(`Added ${created.code} — ${created.title}`);
      setItemModal(null);
      await load();
    } catch (ex) {
      toast.error(ex?.response?.data?.detail || "Could not add item");
    } finally {
      setSaving(false);
    }
  };

  const inlineUpdate = async (itemId, patch) => {
    try {
      await api.patch(`/ffe/items/${itemId}`, patch);
      await load();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Update failed");
    }
  };

  const duplicateItem = async (item) => {
    try {
      await api.post(`/ffe/items/${item.id}/duplicate`, {});
      toast.success("Item duplicated");
      await load();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not duplicate item");
    }
  };

  const seedTemplate = async (template) => {
    setSeeding(true);
    try {
      const { data: res } = await api.post(`/projects/${projectId}/ffe/seed-template`, { template });
      toast.success(
        template === "oeuvre2_sample"
          ? `Loaded ${res.areas_created} zones & ${res.items_created} items`
          : `Created ${res.areas_created} starter project areas`
      );
      await load();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not load template");
    } finally {
      setSeeding(false);
    }
  };

  const importLibraryProduct = async (product) => {
    if (!libTargetArea) {
      toast.error("Select a target area first");
      return;
    }
    try {
      await api.post(`/projects/${projectId}/ffe/items/from-library`, {
        product_id: product.id,
        area_id: libTargetArea,
        quantity: 1,
      });
      toast.success(`Added "${product.name}" from Library`);
      setLibModal(false);
      await load();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not import product");
    }
  };

  const openDrawer = async (item) => {
    await ensureLookups();
    setSelectedItemId(item.id);
  };

  // Filtered items — agency & assignee match exact linked vendor/name keys (not fuzzy text)
  const matchesParty = useCallback((it) => {
    if (agencyFilter === "all") return true;
    const list = it.parties || [];
    if (agencyFilter === "__none__") return list.length === 0;
    return list.some((p) => partyKey(p) === agencyFilter);
  }, [agencyFilter]);

  const matchesAssignee = useCallback((it) => {
    if (assigneeFilter === "all") return true;
    if (assigneeFilter === "__none__") return !it.assignee_id && !it.assignee_name;
    const k = it.assignee_id ? `uid:${it.assignee_id}` : `name:${String(it.assignee_name || "").trim().toLowerCase()}`;
    return k === assigneeFilter;
  }, [assigneeFilter]);

  const filteredItems = useMemo(() => {
    const items = data?.items || [];
    const q = search.trim().toLowerCase();
    return items.filter((it) => {
      if (areaFilter !== "all" && it.area_id !== areaFilter) {
        const sub = (data?.areas || []).find((a) => a.id === it.area_id);
        if (!sub || sub.parent_area_id !== areaFilter) return false;
      }
      if (catFilter !== "all" && (it.category_name || "") !== catFilter) return false;
      if (!matchesParty(it)) return false;
      if (!matchesAssignee(it)) return false;
      if (filterChip === "remaining" && isItemDone(it)) return false;
      if (filterChip === "selection" && it.status !== "Selection Req.") return false;
      if (filterChip === "pending" && it.status !== "Pending") return false;
      if (filterChip === "order" && !["To Order", "Ordered"].includes(it.status)) return false;
      if (filterChip === "progress" && !["In Progress", "In Production"].includes(it.status)) return false;
      if (filterChip === "done" && !isItemDone(it)) return false;
      if (filterChip === "no_agency" && (it.parties || []).length > 0) return false;
      if (filterChip === "linked" && !it.linked_task_id) return false;
      if (q) {
        const hay = [
          it.code, it.title, it.description, it.category_name, it.brand,
          it.material, it.finish, it.color, it.remarks, it.assignee_name, partiesText(it),
        ].filter(Boolean).join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data, search, filterChip, areaFilter, catFilter, matchesParty, matchesAssignee]);

  // All-room breakdown for the selected agency / assignee (ignores areaFilter so every room shows!)
  const partyScopedItems = useMemo(() => (data?.items || []).filter((it) => matchesParty(it) && matchesAssignee(it)), [data, matchesParty, matchesAssignee]);
  const agencyOptions = useMemo(() => buildAgencyOptions(data?.items || []), [data]);
  const assigneeOptions = useMemo(() => buildAssigneeOptions(data?.items || []), [data]);
  const roomBreakdown = useMemo(
    () => (agencyFilter !== "all" || assigneeFilter !== "all") ? remainingByRoom(partyScopedItems, data?.areas || []) : [],
    [agencyFilter, assigneeFilter, partyScopedItems, data],
  );
  const partyLabel = useMemo(() => {
    const parts = [];
    if (agencyFilter !== "all") {
      parts.push(agencyFilter === "__none__" ? "No Agency" : (agencyOptions.find((o) => o.key === agencyFilter)?.name || "Agency"));
    }
    if (assigneeFilter !== "all") {
      parts.push(assigneeFilter === "__none__" ? "Unassigned" : (assigneeOptions.find((o) => o.key === assigneeFilter)?.name || "Member"));
    }
    return parts.join(" · ");
  }, [agencyFilter, assigneeFilter, agencyOptions, assigneeOptions]);

  const copyPendingForWhatsapp = async () => {
    const areaMap = new Map((data?.areas || []).map((a) => [a.id, a]));
    const pending = partyScopedItems.filter((it) => !isItemDone(it));
    if (!pending.length) { toast.info("No remaining items to share!"); return; }
    const groups = new Map();
    for (const it of pending) {
      const area = areaMap.get(it.area_id);
      const top = areaMap.get(area?.parent_area_id || area?.id);
      const roomName = top?.name || area?.name || "General";
      if (!groups.has(roomName)) groups.set(roomName, []);
      groups.get(roomName).push(it);
    }
    const lines = [`*${data?.project?.name || "Project"} — Pending FF&E (${partyLabel || "Filtered"})*`, `Total remaining: ${pending.length} item(s)`, ""];
    for (const [room, list] of groups.entries()) {
      lines.push(`*${room} (${list.length} remaining):*`);
      for (const it of list) {
        lines.push(`- ${it.code || ""} ${it.title} [${it.status}] · Qty: ${fmtQty(it)}${it.remarks ? ` — ${it.remarks}` : ""}`.trim());
      }
      lines.push("");
    }
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      toast.success("Pending room-by-room list copied for WhatsApp");
    } catch {
      toast.error("Could not copy to clipboard");
    }
  };

  const exportFilteredCsv = () => {
    const areaMap = new Map((data?.areas || []).map((a) => [a.id, a]));
    downloadCsv(
      `ffe-${(data?.project?.name || projectId).replace(/[^A-Za-z0-9_-]+/g, "_")}-filtered.csv`,
      ["Room", "Code", "Item", "Category", "Qty", "Status", "Remaining", "Agencies / Vendors", "Assignee", "Lead Time", "Remarks"],
      filteredItems.map((it) => {
        const area = areaMap.get(it.area_id);
        const top = areaMap.get(area?.parent_area_id || area?.id);
        return [
          top?.name || area?.name || "", it.code || "", it.title || "", it.category_name || "",
          fmtQty(it), it.status || "", isItemDone(it) ? "No" : "Yes",
          partiesText(it), it.assignee_name || "", it.lead_time || "", it.remarks || "",
        ];
      }),
    );
  };

  if (loading || !data) {
    return <div className="overline py-8">LOADING FF&amp;E SCHEDULE…</div>;
  }

  const { project, areas, items, summary, categories, settings, project_tasks, can_edit, can_view_cost, can_create_task } = data;
  const topAreas = areas.filter((a) => !a.parent_area_id);
  const selectedItem = items.find((i) => i.id === selectedItemId) || null;
  const filteredIds = new Set(filteredItems.map((i) => i.id));
  const usedCats = [...new Set(items.map((i) => i.category_name).filter(Boolean))].sort();

  const toggleArea = (id) => setCollapsedAreas((p) => ({ ...p, [id]: !p[id] }));
  const toggleItem = (id) => setCollapsedItems((p) => ({ ...p, [id]: !p[id] }));

  return (
    <div className="space-y-5" data-testid="project-ffe">
      {/* Header Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="font-display font-bold text-2xl tracking-tight">FF&amp;E Schedule &amp; Roadmap</h2>
            <span className="font-mono text-[10px] px-2 py-0.5 rounded-full bg-[var(--surface-2)] border border-[var(--line-strong)] text-[var(--ink-2)]">
              {settings?.revision_code || "Rev A"}
            </span>
          </div>
          <p className="text-xs text-[var(--ink-2)] mt-0.5">
            Plan rooms, items, swatches &amp; site works before creating tasks — linked live with Tasks, Library &amp; Client Portal.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Tracker / Preview toggle */}
          <div className="inline-flex rounded-lg border border-[var(--line-strong)] bg-[var(--surface-2)] p-0.5">
            <button
              type="button"
              onClick={() => setMode("tracker")}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition ${
                mode === "tracker" ? "bg-white text-[var(--ink)] shadow-sm" : "text-[var(--ink-2)] hover:text-[var(--ink)]"
              }`}
              data-testid="ffe-mode-tracker"
            >
              <ListBullets size={13} /> Tracker
            </button>
            <button
              type="button"
              onClick={() => setMode("preview")}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition ${
                mode === "preview" ? "bg-white text-[var(--ink)] shadow-sm" : "text-[var(--ink-2)] hover:text-[var(--ink)]"
              }`}
              data-testid="ffe-mode-preview"
            >
              <FilePdf size={13} /> Preview &amp; Export
            </button>
          </div>

          {can_edit && areas.length > 0 && (
            <>
              <button type="button" onClick={() => openLibraryImport()} className="btn-ghost text-xs">
                <BookmarkSimple size={13} /> From Library
              </button>
              <button type="button" onClick={() => openAreaModal()} className="btn-ghost text-xs" data-testid="ffe-add-area-btn">
                <Plus size={13} /> Add Area
              </button>
              <button type="button" onClick={() => openItemModal()} className="btn-primary text-xs" data-testid="ffe-add-item-btn">
                <Plus size={13} /> Add Item
              </button>
            </>
          )}
        </div>
      </div>

      {/* Empty State Starter */}
      {areas.length === 0 ? (
        <div className="bg-white border border-dashed border-[var(--line-strong)] rounded-xl p-10 text-center space-y-5">
          <div className="w-12 h-12 rounded-full bg-[var(--accent-soft)] text-[var(--accent-strong)] flex items-center justify-center mx-auto">
            <Stack size={24} />
          </div>
          <div className="max-w-lg mx-auto">
            <h3 className="font-display font-bold text-2xl">Start your project FF&amp;E Roadmap</h3>
            <p className="text-sm text-[var(--ink-2)] mt-1.5">
              Organize every area (Master Bedroom, Kitchen, Foyer, Pooja Room…), add hierarchical items &amp; swatches,
              paste product links, assign agencies, and share a live schedule with your client.
            </p>
          </div>
          {can_edit && (
            <div className="flex flex-wrap justify-center gap-3 pt-1">
              <button type="button" onClick={() => seedTemplate("oeuvre2_sample")} disabled={seeding} className="btn-primary text-xs">
                <Sparkle size={14} /> {seeding ? "Loading…" : "Load D_1101 Sample Roadmap"}
              </button>
              <button type="button" onClick={() => seedTemplate("residential_blank")} disabled={seeding} className="btn-ghost text-xs">
                <Plus size={14} /> Load Residential Zones
              </button>
              <button type="button" onClick={() => openAreaModal()} className="btn-ghost text-xs">
                + Add Custom Area
              </button>
            </div>
          )}
        </div>
      ) : mode === "preview" ? (
        <FFEPreview
          project={project}
          areas={areas}
          items={items}
          summary={summary}
          settings={settings}
          canEdit={can_edit}
          canViewCost={can_view_cost}
          onSettingsSaved={(s) => setData((prev) => ({ ...prev, settings: s }))}
          onInlineUpdate={inlineUpdate}
          onOpenItem={openDrawer}
        />
      ) : (
        <>
          {/* Overall Roadmap Progress Strip */}
          <div className="bg-white border border-[var(--line)] rounded-xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-xs">
                <div>
                  <div className="overline">AREAS / ZONES</div>
                  <div className="font-display font-bold text-xl">{summary.total_zones}</div>
                </div>
                <div>
                  <div className="overline">TOTAL SQ. FT.</div>
                  <div className="font-display font-bold text-xl">{summary.total_sqft ? Number(summary.total_sqft).toLocaleString() : "—"}</div>
                </div>
                <div>
                  <div className="overline">PLANNED ITEMS</div>
                  <div className="font-display font-bold text-xl">{summary.total_items}</div>
                </div>
                <div>
                  <div className="overline">SELECTION REQ.</div>
                  <div className="font-display font-bold text-xl text-[#8A5314]">{summary.selection_req}</div>
                </div>
                <div>
                  <div className="overline">IN PROGRESS</div>
                  <div className="font-display font-bold text-xl text-[#A63D19]">{summary.ongoing}</div>
                </div>
                <div>
                  <div className="overline">COMPLETED</div>
                  <div className="font-display font-bold text-xl text-[#1D633E]">{summary.done}</div>
                </div>
              </div>
              <div className="min-w-[180px] text-right">
                <div className="flex items-center justify-between text-xs mb-1">
                  <span className="text-[var(--ink-2)]">Overall Progress</span>
                  <span className="font-mono font-bold text-[var(--ink)]">{summary.progress_pct}%</span>
                </div>
                <div className="h-2 rounded-full bg-[var(--surface-2)] overflow-hidden flex border border-[var(--line)]">
                  <div className="bg-[#1D633E] transition-all" style={{ width: `${summary.total_items ? (summary.done / summary.total_items) * 100 : 0}%` }} />
                  <div className="bg-[#C2410C] transition-all" style={{ width: `${summary.total_items ? (summary.ongoing / summary.total_items) * 100 : 0}%` }} />
                </div>
                <div className="text-[10px] text-[var(--ink-3)] mt-1">
                  {summary.linked_tasks} task-linked · {summary.upcoming} upcoming
                </div>
              </div>
            </div>

            {/* Area-Wise Summary Toggle (mirrors Page 1 of D_1101 PDF) */}
            <div className="pt-2 border-t border-[var(--line-soft)]">
              <button
                type="button"
                onClick={() => setShowSummaryTable((v) => !v)}
                className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-2)] hover:text-[var(--ink)]"
              >
                {showSummaryTable ? <CaretDown size={12} /> : <CaretRight size={12} />}
                1. Area-Wise Roadmap Summary ({topAreas.length} zones)
              </button>
              {showSummaryTable && (
                <div className="mt-2.5 overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs min-w-[680px]">
                    <thead>
                      <tr className="bg-[var(--surface-2)] border-y border-[var(--line)] text-[10px] uppercase tracking-wider text-[var(--ink-3)]">
                        <th className="py-1.5 px-2.5 w-14">Code</th>
                        <th className="py-1.5 px-2.5">Project Zone / Area</th>
                        <th className="py-1.5 px-2.5 w-24">Sq. Ft.</th>
                        <th className="py-1.5 px-2.5 w-20 text-center">Items</th>
                        <th className="py-1.5 px-2.5 w-36">Progress</th>
                        <th className="py-1.5 px-2.5">Key Agencies / Vendors</th>
                        <th className="py-1.5 px-2.5 w-32">Zone Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--line-soft)]">
                      {topAreas.map((a) => {
                        const sm = statusMeta(a.zone_status);
                        return (
                          <tr
                            key={a.id}
                            onClick={() => {
                              setAreaFilter(areaFilter === a.id ? "all" : a.id);
                              setCollapsedAreas((p) => ({ ...p, [a.id]: false }));
                            }}
                            className={`cursor-pointer transition hover:bg-[var(--surface-2)] ${areaFilter === a.id ? "bg-[var(--accent-soft)]" : ""}`}
                          >
                            <td className="py-2 px-2.5 font-mono font-semibold">{a.code}</td>
                            <td className="py-2 px-2.5 font-semibold">{a.name}</td>
                            <td className="py-2 px-2.5 text-[var(--ink-2)] tabular-nums">{a.area_sqft ? `${Number(a.area_sqft).toLocaleString()}` : "—"}</td>
                            <td className="py-2 px-2.5 text-center tabular-nums">{a.item_count}</td>
                            <td className="py-2 px-2.5">
                              <div className="flex items-center gap-2">
                                <div className="flex-1 h-1.5 rounded-full bg-[var(--line-soft)] overflow-hidden flex">
                                  <div className="bg-[#1D633E]" style={{ width: `${a.item_count ? (a.done_count / a.item_count) * 100 : 0}%` }} />
                                  <div className="bg-[#C2410C]" style={{ width: `${a.item_count ? (a.ongoing_count / a.item_count) * 100 : 0}%` }} />
                                </div>
                                <span className="font-mono text-[10px] text-[var(--ink-3)] w-8 text-right">{a.progress_pct}%</span>
                              </div>
                            </td>
                            <td className="py-2 px-2.5 text-[var(--ink-2)] truncate max-w-[260px]">{(a.agencies || []).join(", ") || "—"}</td>
                            <td className="py-2 px-2.5">
                              <span className={`inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full border ${sm.bg} ${sm.text} ${sm.border}`}>
                                {a.zone_status}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>

          {/* Search, Attention Chips & Dropdown Filters (Programa-style top bar) */}
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[220px]">
                <MagnifyingGlass size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--ink-3)]" />
                <input
                  className="input-flat w-full pl-8 text-xs bg-white"
                  placeholder="Search items, codes, brands, materials, agencies or notes..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <select aria-label="Filter by area" className="input-flat text-xs bg-white" value={areaFilter} onChange={(e) => setAreaFilter(e.target.value)}>
                <option value="all">All Areas</option>
                {topAreas.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
              </select>
              <select aria-label="Filter by category" className="input-flat text-xs bg-white" value={catFilter} onChange={(e) => setCatFilter(e.target.value)}>
                <option value="all">All Categories</option>
                {usedCats.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <select aria-label="Filter by agency or vendor" className="input-flat text-xs bg-white" value={agencyFilter}
                onChange={(e) => setAgencyFilter(e.target.value)} data-testid="ffe-agency-filter">
                <option value="all">All Agencies / Vendors</option>
                {agencyOptions.map((o) => <option key={o.key} value={o.key}>{o.name}</option>)}
                <option value="__none__">No agency assigned</option>
              </select>
              <select aria-label="Filter by team member" className="input-flat text-xs bg-white" value={assigneeFilter}
                onChange={(e) => setAssigneeFilter(e.target.value)} data-testid="ffe-assignee-filter">
                <option value="all">All Assignees</option>
                {assigneeOptions.map((o) => <option key={o.key} value={o.key}>{o.name}</option>)}
                <option value="__none__">Unassigned</option>
              </select>
              {(search || areaFilter !== "all" || catFilter !== "all" || agencyFilter !== "all" || assigneeFilter !== "all" || filterChip !== "all") && (
                <button type="button" className="btn-ghost text-xs" data-testid="ffe-clear-filters"
                  onClick={() => { setSearch(""); setAreaFilter("all"); setCatFilter("all"); setAgencyFilter("all"); setAssigneeFilter("all"); setFilterChip("all"); }}>
                  <X size={12} /> Clear
                </button>
              )}
              <button type="button" className="btn-ghost text-xs" onClick={exportFilteredCsv} title="Export current filtered list to CSV" data-testid="ffe-export-csv">
                <DownloadSimple size={13} /> CSV
              </button>
            </div>

            {/* Live Room-by-Room Remaining Breakdown when an Agency / Vendor or Assignee is selected */}
            {roomBreakdown.length > 0 && (
              <div className="bg-[#FAF8F4] border border-[var(--accent)]/40 rounded-lg p-3 space-y-2" data-testid="ffe-agency-room-summary">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs">
                    <span className="overline mr-2">REMAINING BY ROOM · {partyLabel}</span>
                    <strong className="font-mono text-[var(--ink)]">
                      {partyScopedItems.filter((it) => !isItemDone(it)).length} remaining
                    </strong>
                    <span className="text-[var(--ink-2)]">
                      {" "}of {partyScopedItems.length} item(s) · {partyScopedItems.filter(isItemDone).length} done · {roomBreakdown.length} room(s)
                    </span>
                  </div>
                  <button type="button" className="btn-ghost text-xs" onClick={copyPendingForWhatsapp} data-testid="ffe-copy-whatsapp">
                    <Copy size={13} /> Copy pending list
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {roomBreakdown.map((rb) => (
                    <button key={rb.area_id} type="button"
                      onClick={() => { setAreaFilter(areaFilter === rb.area_id ? "all" : rb.area_id); setCollapsedAreas((p) => ({ ...p, [rb.area_id]: false })); }}
                      className={`px-2.5 py-1 rounded-md border text-[11px] transition ${
                        areaFilter === rb.area_id
                          ? "bg-[var(--ink)] text-white border-[var(--ink)]"
                          : rb.remaining > 0
                            ? "bg-white border-[#F1D5AE] text-[#8A5314] hover:border-[var(--ink)]"
                            : "bg-[#E6F4EC] border-[#B5DEC5] text-[#14532D]"
                      }`}>
                      <strong>{rb.name}:</strong> {rb.remaining > 0 ? `${rb.remaining} left / ${rb.total}` : `All ${rb.total} done`}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-1.5">
              {[
                ["all", `All (${summary.total_items})`],
                ["remaining", `Remaining (${items.filter((it) => !isItemDone(it)).length})`],
                ["selection", `Selection Req. (${summary.selection_req})`],
                ["pending", `Pending (${summary.pending})`],
                ["order", `To Order / Ordered (${summary.to_order + summary.ordered})`],
                ["progress", `In Progress (${summary.ongoing})`],
                ["done", `Completed (${summary.done})`],
                ["no_agency", `No Agency (${summary.unassigned_parties})`],
                ["linked", `Task Linked (${summary.linked_tasks})`],
              ].map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setFilterChip(k)}
                  className={`px-2.5 py-1 text-[11px] rounded-full border transition ${
                    filterChip === k
                      ? "bg-[var(--ink)] text-white border-[var(--ink)]"
                      : "bg-white text-[var(--ink-2)] border-[var(--line)] hover:border-[var(--accent-strong)]"
                  }`}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>

          {/* Grouped Area Sections (Programa visual horizontal row cards) */}
          <div className="space-y-4">
            {topAreas
              .filter((a) => areaFilter === "all" || a.id === areaFilter)
              .map((area) => {
                const subAreas = areas.filter((sa) => sa.parent_area_id === area.id);
                const areaItems = filteredItems.filter((i) => i.area_id === area.id);
                const subHasItems = subAreas.some((sa) => filteredItems.some((i) => i.area_id === sa.id));
                const isFiltering = Boolean(search.trim() || filterChip !== "all" || catFilter !== "all" || agencyFilter !== "all" || assigneeFilter !== "all");
                if (isFiltering && !areaItems.length && !subHasItems) return null;

                const collapsed = Boolean(collapsedAreas[area.id]);
                const sm = statusMeta(area.zone_status);

                const renderItemsBlock = (blockItems, targetAreaId) => {
                  const { flatten } = buildTree(blockItems);
                  const rows = flatten();
                  if (!rows.length) {
                    return (
                      <div className="px-5 py-4 text-xs text-[var(--ink-3)] flex items-center justify-between">
                        <span>No items in this area yet.</span>
                        {can_edit && (
                          <button type="button" onClick={() => openItemModal(targetAreaId)} className="text-[var(--accent-strong)] font-semibold hover:underline">
                            + Add first item
                          </button>
                        )}
                      </div>
                    );
                  }

                  return (
                    <div className="divide-y divide-[var(--line-soft)]">
                      {rows.map(({ item, depth, childCount }) => {
                        // Respect parent collapse only when not actively searching/filtering
                        if (depth > 0 && collapsedItems[item.parent_item_id] && !isFiltering) return null;
                        if (!filteredIds.has(item.id) && childCount === 0) return null;
                        const ism = statusMeta(item.status);
                        const extUrl = safeExternalUrl(item.product_url);
                        const itemCollapsed = Boolean(collapsedItems[item.id]);

                        return (
                          <div
                            key={item.id}
                            className={`px-4 py-3 hover:bg-[var(--surface-2)]/65 transition flex flex-col xl:flex-row xl:items-center gap-3 ${
                              depth > 0 ? "bg-[#FCFBFA]" : "bg-white"
                            }`}
                            style={depth > 0 ? { paddingLeft: `${16 + depth * 28}px` } : undefined}
                            data-testid={`ffe-row-${item.code}`}
                          >
                            {/* Left: Collapse + Thumb + Code + Title */}
                            <div className="flex items-start gap-3 flex-1 min-w-[260px]">
                              <div className="w-4 flex items-center justify-center pt-4 shrink-0">
                                {childCount > 0 ? (
                                  <button type="button" onClick={() => toggleItem(item.id)} className="text-[var(--ink-3)] hover:text-[var(--ink)]" title={itemCollapsed ? "Expand sub-items" : "Collapse sub-items"}>
                                    {itemCollapsed ? <CaretRight size={13} /> : <CaretDown size={13} />}
                                  </button>
                                ) : depth > 0 ? (
                                  <span className="text-[var(--ink-4)] text-xs">└</span>
                                ) : null}
                              </div>
                              <button type="button" onClick={() => openDrawer(item)} className="shrink-0">
                                <FFEThumb item={item} size={depth > 0 ? "sm" : "md"} />
                              </button>
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <button type="button" onClick={() => openDrawer(item)} className="font-semibold text-sm text-left hover:text-[var(--accent-strong)] [overflow-wrap:anywhere]">
                                    {item.title}
                                  </button>
                                  {extUrl && (
                                    <a href={extUrl} target="_blank" rel="noreferrer" className="text-[var(--ink-3)] hover:text-[var(--ink)]" title="Open product URL">
                                      <ArrowSquareOut size={13} />
                                    </a>
                                  )}
                                  {childCount > 0 && (
                                    <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-[var(--surface-2)] border border-[var(--line)] text-[var(--ink-2)]">
                                      {childCount} sub
                                    </span>
                                  )}
                                  {item.item_type === "site_work" && (
                                    <span className="text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-[#F3EFE9] text-[#6E6043] font-medium">
                                      Site Work
                                    </span>
                                  )}
                                  {item.is_client_visible === false && (
                                    <span className="text-[9px] uppercase tracking-wider px-1.5 py-0.5 rounded bg-[var(--hover)] text-[var(--ink-3)]" title="Hidden from client portal">
                                      Internal
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mt-0.5 text-[11px] text-[var(--ink-2)]">
                                  <span className="font-mono font-semibold text-[var(--ink)]">{item.code}</span>
                                  {item.category_name && <span>· {item.category_name}</span>}
                                  {item.brand && <span>· {item.brand}</span>}
                                  {item.drawing_ref && <span className="font-mono text-[10px] text-[var(--ink-3)]">· Dwg: {item.drawing_ref}</span>}
                                </div>
                                {(item.description || item.remarks) && (
                                  <div className="text-[11px] text-[var(--ink-3)] mt-0.5 line-clamp-1">
                                    {item.description || item.remarks}
                                  </div>
                                )}
                              </div>
                            </div>

                            {/* Middle: Programa-style Two-line Spec Micro-Columns */}
                            <div className="grid grid-cols-2 sm:grid-cols-4 xl:flex xl:items-center gap-x-5 gap-y-2 text-[11px] shrink-0">
                              <div className="xl:w-32 min-w-0">
                                <div className="font-medium text-[var(--ink)] truncate">{item.material || item.finish || "—"}</div>
                                <div className="text-[9px] uppercase tracking-wider text-[var(--ink-3)]">Material / Finish</div>
                                <div className="text-[11px] text-[var(--ink-2)] truncate mt-0.5">{item.color || item.dimensions_text || "—"}</div>
                                <div className="text-[9px] uppercase tracking-wider text-[var(--ink-3)]">{item.color ? "Color" : "Dimensions"}</div>
                              </div>
                              <div className="xl:w-20">
                                <div className="font-medium text-[var(--ink)] tabular-nums">{fmtQty(item)}</div>
                                <div className="text-[9px] uppercase tracking-wider text-[var(--ink-3)]">Qty</div>
                                <div className="text-[11px] text-[var(--ink-2)] mt-0.5">{item.lead_time || "—"}</div>
                                <div className="text-[9px] uppercase tracking-wider text-[var(--ink-3)]">Lead Time</div>
                              </div>
                              <div className="xl:w-36 min-w-0">
                                <div className="font-medium text-[var(--ink)] truncate" title={partiesText(item)}>
                                  {partiesText(item) || <span className="text-[var(--ink-3)] italic">Unassigned</span>}
                                </div>
                                <div className="text-[9px] uppercase tracking-wider text-[var(--ink-3)]">Agency / Vendor</div>
                                <div className="text-[11px] text-[var(--ink-2)] truncate mt-0.5">{item.assignee_name || "—"}</div>
                                <div className="text-[9px] uppercase tracking-wider text-[var(--ink-3)]">Owner</div>
                              </div>
                              <div className="xl:w-36 flex flex-col gap-1">
                                {can_edit ? (
                                  <select
                                    aria-label={`Status for ${item.title}`}
                                    value={item.status}
                                    onChange={(e) => inlineUpdate(item.id, { status: e.target.value })}
                                    className={`text-[11px] font-semibold px-2.5 py-1 rounded-full border cursor-pointer focus:outline-none ${ism.bg} ${ism.text} ${ism.border}`}
                                    data-testid={`ffe-status-${item.code}`}
                                  >
                                    {FFE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                                  </select>
                                ) : (
                                  <span className={`inline-flex items-center justify-center text-[11px] font-semibold px-2.5 py-1 rounded-full border ${ism.bg} ${ism.text} ${ism.border}`}>
                                    {item.status}
                                  </span>
                                )}
                                {item.linked_task ? (
                                  <button
                                    type="button"
                                    onClick={() => navigate(`/tasks/${item.linked_task.id}`)}
                                    className="inline-flex items-center gap-1 text-[10px] text-[var(--accent-strong)] hover:underline truncate"
                                    title={`Open linked task: ${item.linked_task.title}`}
                                  >
                                    <CheckSquare size={11} /> Task: {item.linked_task.status_detail || item.linked_task.status}
                                  </button>
                                ) : (
                                  <span className="text-[10px] text-[var(--ink-4)]">No task linked</span>
                                )}
                              </div>
                            </div>

                            {/* Right: Quick Action Buttons */}
                            <div className="flex items-center gap-1.5 shrink-0">
                              <button type="button" onClick={() => openDrawer(item)} className="btn-ghost text-xs py-1 px-2.5">
                                Details
                              </button>
                              {can_edit && (
                                <button type="button" onClick={() => openItemModal(item.area_id, item)} className="btn-ghost text-xs py-1 px-2" title="Add sub-item (e.g. Headboard, Woodwork, Fabric)">
                                  <Plus size={12} /> Sub
                                </button>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                };

                return (
                  <section key={area.id} className="bg-white border border-[var(--line)] rounded-xl overflow-hidden" data-testid={`ffe-area-${area.code}`}>
                    {/* Area Header */}
                    <div className="px-4 py-3 bg-[var(--surface-2)] border-b border-[var(--line)] flex flex-wrap items-center justify-between gap-2">
                      <button type="button" onClick={() => toggleArea(area.id)} className="flex items-center gap-2 text-left min-w-0">
                        {collapsed ? <CaretRight size={14} className="text-[var(--ink-2)]" /> : <CaretDown size={14} className="text-[var(--ink-2)]" />}
                        <span className="font-mono text-xs font-bold px-1.5 py-0.5 rounded bg-white border border-[var(--line-strong)]">
                          {area.code}
                        </span>
                        <h3 className="font-display font-bold text-lg truncate">{area.name}</h3>
                        <span className="text-[10px] font-mono px-2 py-0.5 rounded-full bg-white border border-[var(--line)] text-[var(--ink-2)]">
                          {area.item_count}
                        </span>
                        {area.area_sqft ? (
                          <span className="text-xs text-[var(--ink-3)]">{Number(area.area_sqft).toLocaleString()} Sq.Ft.</span>
                        ) : null}
                        <span className={`hidden sm:inline-flex items-center text-[10px] font-semibold px-2 py-0.5 rounded-full border ${sm.bg} ${sm.text} ${sm.border}`}>
                          {area.zone_status}
                        </span>
                      </button>

                      {can_edit && (
                        <div className="flex items-center gap-1.5">
                          <button type="button" onClick={() => openAreaModal({ parent_area_id: area.id })} className="btn-ghost text-[11px] py-1 px-2" title="Add sub-area (e.g. Washyard, Pooja Room)">
                            + Sub-Area
                          </button>
                          <button type="button" onClick={() => openItemModal(area.id)} className="btn-ghost text-[11px] py-1 px-2.5 font-semibold text-[var(--ink)]">
                            <Plus size={12} /> Item
                          </button>
                          <button type="button" onClick={() => openAreaModal({ edit: area })} className="btn-ghost p-1 text-[var(--ink-3)] hover:text-[var(--ink)]" title="Edit area">
                            <PencilSimple size={13} />
                          </button>
                          <button type="button" onClick={() => deleteArea(area)} className="btn-ghost p-1 text-[var(--ink-3)] hover:text-[var(--danger)]" title="Delete area">
                            <Trash size={13} />
                          </button>
                        </div>
                      )}
                    </div>

                    {!collapsed && (
                      <div>
                        {renderItemsBlock(areaItems, area.id)}
                        {subAreas.map((sa) => {
                          const saItems = filteredItems.filter((i) => i.area_id === sa.id);
                          if (isFiltering && !saItems.length) return null;
                          return (
                            <div key={sa.id} className="border-t border-[var(--line)]">
                              <div className="px-5 py-2 bg-[#F2EFE9] flex items-center justify-between gap-2 text-xs">
                                <div className="font-semibold text-[var(--ink-2)]">
                                  Sub-Area: <span className="text-[var(--ink)]">{sa.name}</span>
                                  {sa.area_sqft ? <span className="ml-2 font-normal text-[var(--ink-3)]">({sa.area_sqft} Sq.Ft.)</span> : null}
                                  <span className="ml-2 font-mono text-[10px] text-[var(--ink-3)]">{saItems.length} items</span>
                                </div>
                                {can_edit && (
                                  <div className="flex items-center gap-1">
                                    <button type="button" onClick={() => openItemModal(sa.id)} className="text-[11px] font-semibold text-[var(--accent-strong)] hover:underline">
                                      + Item
                                    </button>
                                    <button type="button" onClick={() => openAreaModal({ edit: sa })} className="btn-ghost p-1"><PencilSimple size={12} /></button>
                                    <button type="button" onClick={() => deleteArea(sa)} className="btn-ghost p-1 text-[var(--danger)]"><Trash size={12} /></button>
                                  </div>
                                )}
                              </div>
                              {renderItemsBlock(saItems, sa.id)}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                );
              })}

            {filteredItems.length === 0 && items.length > 0 && (
              <div className="bg-white border border-dashed border-[var(--line)] rounded-xl p-8 text-center text-sm text-[var(--ink-2)]">
                <WarningCircle size={20} className="mx-auto mb-1 text-[var(--ink-3)]" />
                No items match your current filter.{" "}
                <button type="button" onClick={() => { setSearch(""); setFilterChip("all"); setAreaFilter("all"); setCatFilter("all"); }} className="text-[var(--accent-strong)] font-semibold hover:underline">
                  Reset filters
                </button>
              </div>
            )}
          </div>
        </>
      )}

      {/* Details Slide-Over Drawer */}
      {selectedItem && (
        <FFEItemDrawer
          item={selectedItem}
          areas={areas}
          categories={categories}
          vendors={vendors}
          employees={employees}
          projectTasks={project_tasks || []}
          canEdit={can_edit}
          canViewCost={can_view_cost}
          canCreateTask={can_create_task}
          onClose={() => setSelectedItemId(null)}
          onSaved={load}
          onDeleted={() => { load(); onTasksChanged?.(); }}
          onTasksChanged={onTasksChanged}
          onDuplicate={duplicateItem}
          onAddSubItem={(parent) => {
            setSelectedItemId(null);
            openItemModal(parent.area_id, parent);
          }}
          onCategoryCreated={(cat) => setData((prev) => ({
            ...prev,
            categories: prev.categories.some((c) => c.id === cat.id) ? prev.categories : [...prev.categories, cat],
          }))}
        />
      )}

      {/* Add / Edit Area Modal */}
      {areaModal && (
        <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) setAreaModal(null); }}>
          <form onSubmit={saveArea} className="bg-white border border-[var(--ink)] rounded-xl w-full max-w-md p-6 space-y-3" data-testid="ffe-area-modal">
            <div className="flex items-center justify-between">
              <div className="overline">{areaModal.edit ? "EDIT AREA" : areaModal.parent_area_id ? "NEW SUB-AREA" : "NEW PROJECT AREA"}</div>
              <button type="button" onClick={() => setAreaModal(null)} className="btn-ghost p-1"><X size={14} /></button>
            </div>
            <label className="block text-xs text-[var(--ink-2)]">Area Name *
              <input required className="input-flat w-full mt-1" placeholder="e.g. Master Bedroom, Foyer, Pooja Room"
                value={areaForm.name} onChange={(e) => setAreaForm({ ...areaForm, name: e.target.value })} />
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="text-xs text-[var(--ink-2)]">Zone Code (auto if blank)
                <input className="input-flat w-full mt-1 font-mono uppercase" maxLength={12} placeholder="e.g. MB"
                  value={areaForm.code} onChange={(e) => setAreaForm({ ...areaForm, code: e.target.value })} />
              </label>
              <label className="text-xs text-[var(--ink-2)]">Area (Sq. Ft.)
                <input type="number" step="any" min="0" className="input-flat w-full mt-1" placeholder="e.g. 320"
                  value={areaForm.area_sqft} onChange={(e) => setAreaForm({ ...areaForm, area_sqft: e.target.value })} />
              </label>
            </div>
            {!areaModal.edit && (
              <label className="block text-xs text-[var(--ink-2)]">Parent Zone (optional, makes this a Sub-Area)
                <select className="input-flat w-full mt-1" value={areaForm.parent_area_id} onChange={(e) => setAreaForm({ ...areaForm, parent_area_id: e.target.value })}>
                  <option value="">None (Primary Zone)</option>
                  {topAreas.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name}</option>)}
                </select>
              </label>
            )}
            <label className="block text-xs text-[var(--ink-2)]">Notes
              <input className="input-flat w-full mt-1" placeholder="Optional zone note"
                value={areaForm.notes} onChange={(e) => setAreaForm({ ...areaForm, notes: e.target.value })} />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setAreaModal(null)} className="btn-ghost text-xs">Cancel</button>
              <button type="submit" disabled={saving} className="btn-primary text-xs">{saving ? "Saving…" : "Save Area"}</button>
            </div>
          </form>
        </div>
      )}

      {/* Quick Add Item / Sub-Item Modal */}
      {itemModal && (
        <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) setItemModal(null); }}>
          <form onSubmit={saveNewItem} className="bg-white border border-[var(--ink)] rounded-xl w-full max-w-2xl p-6 space-y-4 max-h-[90vh] overflow-y-auto" data-testid="ffe-item-modal">
            <div className="flex items-center justify-between">
              <div>
                <div className="overline">{itemModal.parent_item ? `NEW SUB-ITEM UNDER ${itemModal.parent_item.code}` : "ADD FF&E ITEM / SITE WORK"}</div>
                {itemModal.parent_item && <div className="text-xs text-[var(--ink-2)]">{itemModal.parent_item.title}</div>}
              </div>
              <button type="button" onClick={() => setItemModal(null)} className="btn-ghost p-1"><X size={14} /></button>
            </div>

            {/* Paste Product URL Auto-Extractor */}
            <div className="bg-[var(--surface-2)] border border-[var(--line)] rounded-lg p-3 space-y-2">
              <div className="text-[11px] font-semibold text-[var(--ink-2)]">Paste a product link (optional) — auto-extracts photo, name &amp; brand</div>
              <div className="flex gap-2">
                <input
                  className="input-flat flex-1 text-xs bg-white"
                  placeholder="https://..."
                  value={itemForm.product_url}
                  onChange={(e) => setItemForm({ ...itemForm, product_url: e.target.value })}
                />
                <button type="button" onClick={extractInModal} disabled={extracting || !itemForm.product_url} className="btn-ghost text-xs shrink-0">
                  <Sparkle size={13} /> {extracting ? "Extracting…" : "Extract Details"}
                </button>
              </div>
              {itemForm.external_image_url && (
                <div className="flex items-center gap-2 text-[11px] text-[var(--success)]">
                  <img src={safeExternalUrl(itemForm.external_image_url) || ""} alt="" className="w-9 h-9 rounded object-cover border border-[var(--line)] bg-white" />
                  <span>Preview image extracted!</span>
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="text-xs text-[var(--ink-2)] sm:col-span-2">Item / Work Name *
                <input required className="input-flat w-full mt-1" placeholder="e.g. King Bed, Headboard Fabric, Island Stone Work"
                  value={itemForm.title} onChange={(e) => setItemForm({ ...itemForm, title: e.target.value })} />
              </label>

              <label className="text-xs text-[var(--ink-2)]">Area / Zone *
                <select required className="input-flat w-full mt-1" value={itemForm.area_id} disabled={Boolean(itemModal.parent_item)} onChange={(e) => setItemForm({ ...itemForm, area_id: e.target.value })}>
                  {areas.map((a) => (
                    <option key={a.id} value={a.id}>{a.parent_area_id ? `↳ ${a.name}` : `${a.code} — ${a.name}`}</option>
                  ))}
                </select>
              </label>

              <div className="text-xs text-[var(--ink-2)]">
                <div className="flex items-center justify-between">
                  <span>FF&amp;E Category</span>
                  <button type="button" onClick={() => setShowNewCat((v) => !v)} className="text-[10px] font-semibold text-[var(--accent-strong)] hover:underline">
                    + New category
                  </button>
                </div>
                {showNewCat ? (
                  <div className="flex gap-1.5 mt-1">
                    <input className="input-flat flex-1 text-xs" placeholder="Custom category..." value={newCatName} onChange={(e) => setNewCatName(e.target.value)} />
                    <button type="button" onClick={createInlineCategory} className="btn-primary text-xs px-2.5">Add</button>
                  </div>
                ) : (
                  <select className="input-flat w-full mt-1" value={itemForm.category_id} onChange={(e) => {
                    const c = categories.find((x) => x.id === e.target.value);
                    setItemForm({ ...itemForm, category_id: e.target.value, category_name: c?.name || "" });
                  }}>
                    <option value="">Choose category...</option>
                    {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <label className="text-xs text-[var(--ink-2)]">Type
                  <select className="input-flat w-full mt-1" value={itemForm.item_type} onChange={(e) => setItemForm({ ...itemForm, item_type: e.target.value })}>
                    {Object.entries(ITEM_TYPE_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                  </select>
                </label>
                <label className="text-xs text-[var(--ink-2)]">Status
                  <select className="input-flat w-full mt-1" value={itemForm.status} onChange={(e) => setItemForm({ ...itemForm, status: e.target.value })}>
                    {FFE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <label className="text-xs text-[var(--ink-2)]">Quantity
                  <input type="number" step="any" min="0" className="input-flat w-full mt-1" value={itemForm.quantity} onChange={(e) => setItemForm({ ...itemForm, quantity: e.target.value })} />
                </label>
                <label className="text-xs text-[var(--ink-2)]">Unit
                  <select className="input-flat w-full mt-1" value={itemForm.unit} onChange={(e) => setItemForm({ ...itemForm, unit: e.target.value })}>
                    {FFE_UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
                  </select>
                </label>
              </div>

              <label className="text-xs text-[var(--ink-2)] sm:col-span-2">Description / Scope
                <textarea rows={2} className="input-flat w-full mt-1" placeholder="Short specification or site execution scope"
                  value={itemForm.description} onChange={(e) => setItemForm({ ...itemForm, description: e.target.value })} />
              </label>

              <label className="text-xs text-[var(--ink-2)]">Brand
                <input className="input-flat w-full mt-1" value={itemForm.brand} onChange={(e) => setItemForm({ ...itemForm, brand: e.target.value })} />
              </label>
              <label className="text-xs text-[var(--ink-2)]">Material / Finish
                <input className="input-flat w-full mt-1" placeholder="e.g. Veneer, PU, Solid Brass" value={itemForm.material} onChange={(e) => setItemForm({ ...itemForm, material: e.target.value })} />
              </label>

              <div className="sm:col-span-2 grid grid-cols-5 gap-2">
                {[["dim_length", "L"], ["dim_width", "W"], ["dim_height", "H"], ["dim_depth", "D"]].map(([k, lbl]) => (
                  <label key={k} className="text-xs text-[var(--ink-2)]">{lbl}
                    <input className="input-flat w-full mt-1" value={itemForm[k]} onChange={(e) => setItemForm({ ...itemForm, [k]: e.target.value })} />
                  </label>
                ))}
                <label className="text-xs text-[var(--ink-2)]">Unit
                  <select className="input-flat w-full mt-1" value={itemForm.dim_unit} onChange={(e) => setItemForm({ ...itemForm, dim_unit: e.target.value })}>
                    {FFE_DIM_UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
                  </select>
                </label>
              </div>

              <label className="text-xs text-[var(--ink-2)]">Agency / Vendor
                <select className="input-flat w-full mt-1" value={itemForm.party_vendor_id} onChange={(e) => setItemForm({ ...itemForm, party_vendor_id: e.target.value })}>
                  <option value="">Type agency name →</option>
                  {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                </select>
              </label>
              {!itemForm.party_vendor_id ? (
                <label className="text-xs text-[var(--ink-2)]">Or Type Name (e.g. Ramubhai)
                  <input className="input-flat w-full mt-1" placeholder="Agency or vendor name"
                    value={itemForm.party_name} onChange={(e) => setItemForm({ ...itemForm, party_name: e.target.value })} />
                </label>
              ) : (
                <label className="text-xs text-[var(--ink-2)]">Role
                  <select className="input-flat w-full mt-1" value={itemForm.party_role} onChange={(e) => setItemForm({ ...itemForm, party_role: e.target.value })}>
                    <option value="agency">Site Agency</option>
                    <option value="vendor">Vendor</option>
                    <option value="consultant">Consultant</option>
                  </select>
                </label>
              )}

              <label className="text-xs text-[var(--ink-2)]">Upload Image / Swatch (PNG/JPG/WebP)
                <input type="file" accept="image/png,image/jpeg,image/webp" className="input-flat w-full mt-1 text-xs"
                  onChange={(e) => setUploadFile(e.target.files?.[0] || null)} />
              </label>
              <label className="text-xs text-[var(--ink-2)]">Lead Time
                <input className="input-flat w-full mt-1" placeholder="e.g. 6-8 wks" value={itemForm.lead_time} onChange={(e) => setItemForm({ ...itemForm, lead_time: e.target.value })} />
              </label>

              <label className="text-xs text-[var(--ink-2)] sm:col-span-2">Remarks / Site Notes
                <input className="input-flat w-full mt-1" value={itemForm.remarks} onChange={(e) => setItemForm({ ...itemForm, remarks: e.target.value })} />
              </label>
              <label className="sm:col-span-2 flex items-center gap-2 text-xs text-[var(--ink-2)]">
                <input type="checkbox" checked={itemForm.save_to_library} onChange={(e) => setItemForm({ ...itemForm, save_to_library: e.target.checked })} />
                Also save this product to the Studio Product Library for reuse on future projects
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-[var(--line-soft)]">
              <button type="button" onClick={() => setItemModal(null)} className="btn-ghost text-xs">Cancel</button>
              <button type="submit" disabled={saving} className="btn-primary text-xs">{saving ? "Adding…" : "Add to Schedule"}</button>
            </div>
          </form>
        </div>
      )}

      {/* Import From Studio Library Modal */}
      {libModal && (
        <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) setLibModal(false); }}>
          <div className="bg-white border border-[var(--ink)] rounded-xl w-full max-w-xl p-6 space-y-3 max-h-[80vh] flex flex-col">
            <div className="flex items-center justify-between">
              <div className="overline">IMPORT FROM STUDIO LIBRARY</div>
              <button type="button" onClick={() => setLibModal(false)} className="btn-ghost p-1"><X size={14} /></button>
            </div>
            <div className="flex gap-2">
              <select className="input-flat text-xs w-48" value={libTargetArea} onChange={(e) => setLibTargetArea(e.target.value)}>
                {areas.map((a) => <option key={a.id} value={a.id}>{a.parent_area_id ? `↳ ${a.name}` : `${a.code} — ${a.name}`}</option>)}
              </select>
              <input className="input-flat text-xs flex-1" placeholder="Search library products..." value={libSearch} onChange={(e) => setLibSearch(e.target.value)} />
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-[var(--line-soft)] border border-[var(--line)] rounded-lg">
              {library
                .filter((p) => !libSearch.trim() || `${p.name} ${p.brand} ${p.category}`.toLowerCase().includes(libSearch.toLowerCase()))
                .map((p) => (
                  <div key={p.id} className="px-3 py-2.5 flex items-center justify-between gap-2 hover:bg-[var(--surface-2)]">
                    <div className="min-w-0">
                      <div className="font-semibold text-xs truncate">{p.name}</div>
                      <div className="text-[11px] text-[var(--ink-3)] truncate">{[p.brand, p.category, p.finish, p.dimensions].filter(Boolean).join(" · ") || "—"}</div>
                    </div>
                    <button type="button" onClick={() => importLibraryProduct(p)} className="btn-primary text-[11px] py-1 px-2.5 shrink-0">
                      Add
                    </button>
                  </div>
                ))}
              {library.length === 0 && <div className="p-6 text-center text-xs text-[var(--ink-3)]">No library products found. Add products in Procurement → Library first.</div>}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
