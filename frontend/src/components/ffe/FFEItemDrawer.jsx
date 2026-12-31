import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import {
  X, Plus, Trash, Copy, UploadSimple, LinkSimple, Sparkle,
  ArrowSquareOut, BookmarkSimple, CheckSquare, FloppyDisk, Image as ImageIcon,
} from "@phosphor-icons/react";
import api from "../../lib/api";
import { confirmAction } from "../../lib/confirm";
import { useAuth } from "../../context/AuthContext";
import { formatDate, formatINR } from "../../lib/format";
import { safeExternalUrl } from "../../lib/url";
import {
  FFE_STATUSES, FFE_UNITS, FFE_DIM_UNITS, FFE_PRIORITIES,
  ITEM_TYPE_LABEL, PARTY_ROLE_LABEL, statusMeta,
} from "./ffeConstants";
import AuthImage from "../AuthImage";

/**
 * Slide-over Item Details & Editor Drawer.
 * Handles full specs, dimensions (L/W/H/D), multi-agency/vendor parties, internal vs client notes,
 * direct image/swatch uploads, paste-URL auto-extraction, Studio Library save-back,
 * and one-click Convert to Task / Link Existing Task.
 */
export default function FFEItemDrawer({
  item,
  areas,
  categories,
  vendors,
  employees,
  projectTasks,
  canEdit,
  canViewCost,
  canCreateTask,
  onClose,
  onSaved,
  onDeleted,
  onTasksChanged,
  onAddSubItem,
  onCategoryCreated,
  onDuplicate,
}) {
  const navigate = useNavigate();
  const { currentOrg } = useAuth();
  const isConsultancy = (currentOrg?.business_mode || "hybrid").toLowerCase() === "consultancy";
  const [f, setF] = useState({});
  const [parties, setParties] = useState([]);
  const [newPartyName, setNewPartyName] = useState("");
  const [newPartyRole, setNewPartyRole] = useState("agency");
  const [newPartyVendorId, setNewPartyVendorId] = useState("");
  const [newCatName, setNewCatName] = useState("");
  const [showNewCat, setShowNewCat] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [syncToTask, setSyncToTask] = useState(true);
  const [linkTaskId, setLinkTaskId] = useState("");
  const [creatingTask, setCreatingTask] = useState(false);

  useEffect(() => {
    if (!item) return;
    setF({
      area_id: item.area_id || "",
      code: item.code || "",
      item_type: item.item_type || "product",
      title: item.title || "",
      description: item.description || "",
      category_id: item.category_id || "",
      category_name: item.category_name || "",
      drawing_ref: item.drawing_ref || "",
      quantity: item.quantity ?? 1,
      unit: item.unit || "Nos",
      brand: item.brand || "",
      model_sku: item.model_sku || "",
      color: item.color || "",
      material: item.material || "",
      finish: item.finish || "",
      dim_length: item.dim_length || "",
      dim_width: item.dim_width || "",
      dim_height: item.dim_height || "",
      dim_depth: item.dim_depth || "",
      dim_unit: item.dim_unit || "in",
      lead_time: item.lead_time || "",
      target_date: item.target_date || "",
      status: item.status || "Pending",
      priority: item.priority || "medium",
      assignee_id: item.assignee_id || "",
      assignee_name: item.assignee_name || "",
      product_url: item.product_url || "",
      remarks: item.remarks || "",
      internal_notes: item.internal_notes || "",
      trade_cost: item.trade_cost ?? "",
      gst_pct: item.gst_pct ?? 18,
      retail_cost: item.retail_cost ?? "",
      is_client_visible: item.is_client_visible !== false,
    });
    setParties(item.parties || []);
    setLinkTaskId(item.linked_task_id || "");
  }, [item?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!item) return null;
  const sm = statusMeta(f.status || item.status);

  const set = (k) => (e) => setF((prev) => ({ ...prev, [k]: e?.target ? e.target.value : e }));

  const addCategory = async () => {
    const nm = newCatName.trim();
    if (!nm) return;
    try {
      const { data } = await api.post("/ffe/categories", { name: nm });
      onCategoryCreated?.(data);
      setF((prev) => ({ ...prev, category_id: data.id, category_name: data.name }));
      setNewCatName("");
      setShowNewCat(false);
      toast.success(`Category "${data.name}" added`);
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not create category");
    }
  };

  const addParty = () => {
    if (newPartyVendorId) {
      const v = vendors.find((x) => x.id === newPartyVendorId);
      if (v) {
        setParties((prev) => [...prev, { vendor_id: v.id, name: v.name, role: newPartyRole }]);
        setNewPartyVendorId("");
        setNewPartyName("");
        return;
      }
    }
    const nm = newPartyName.trim();
    if (!nm) return;
    setParties((prev) => [...prev, { vendor_id: null, name: nm, role: newPartyRole }]);
    setNewPartyName("");
  };

  const extractUrl = async () => {
    const u = (f.product_url || "").trim();
    if (!u) return;
    setExtracting(true);
    try {
      const { data } = await api.post("/ffe/extract-url", { url: u });
      if (!data.ok) {
        toast.warning(data.message || "Could not extract details automatically — please fill manually.");
        return;
      }
      setF((prev) => ({
        ...prev,
        product_url: data.url || prev.product_url,
        title: prev.title || data.title || "",
        description: prev.description || data.description || "",
        brand: prev.brand || data.brand || "",
        model_sku: prev.model_sku || data.model_sku || "",
        material: prev.material || data.material || "",
        color: prev.color || data.color || "",
        trade_cost: prev.trade_cost === "" && data.price ? data.price : prev.trade_cost,
      }));
      if (data.image_url) {
        await api.post(`/ffe/items/${item.id}/media-url`, {
          url: data.image_url,
          kind: f.item_type === "swatch" ? "swatch" : "image",
          caption: data.title || "Extracted product image",
          set_primary: true,
        });
      }
      onSaved?.();
      toast.success("Product details extracted!");
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not fetch product link");
    } finally {
      setExtracting(false);
    }
  };

  const uploadMedia = async (file, kind = "image") => {
    if (!file) return;
    setUploading(true);
    try {
      const body = new FormData();
      body.append("kind", kind);
      body.append("set_primary", "true");
      body.append("upload", file);
      await api.post(`/ffe/items/${item.id}/media`, body);
      onSaved?.();
      toast.success(kind === "swatch" ? "Swatch uploaded" : "Image uploaded");
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Upload failed");
    } finally {
      setUploading(false);
    }
  };

  const deleteMedia = async (mediaId) => {
    try {
      await api.delete(`/ffe/items/${item.id}/media/${mediaId}`);
      onSaved?.();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not remove image");
    }
  };

  const save = async (e) => {
    e?.preventDefault();
    setSaving(true);
    try {
      const cat = categories.find((c) => c.id === f.category_id);
      const body = {
        ...f,
        category_name: cat?.name || f.category_name || null,
        category_id: f.category_id || null,
        quantity: f.quantity === "" ? null : Number(f.quantity),
        target_date: f.target_date || null,
        product_url: f.product_url?.trim() || null,
        assignee_id: f.assignee_id || null,
        parties,
        sync_to_task: syncToTask && Boolean(item.linked_task_id),
      };
      if (canViewCost) {
        body.trade_cost = f.trade_cost === "" ? null : Number(f.trade_cost);
        body.gst_pct = f.gst_pct === "" ? 18 : Number(f.gst_pct);
        body.retail_cost = f.retail_cost === "" ? null : Number(f.retail_cost);
      } else {
        delete body.trade_cost;
        delete body.gst_pct;
        delete body.retail_cost;
      }
      await api.patch(`/ffe/items/${item.id}`, body);
      toast.success("Item saved");
      onSaved?.();
      if (body.sync_to_task) onTasksChanged?.();
      onClose?.();
    } catch (ex) {
      toast.error(ex?.response?.data?.detail || "Could not save item");
    } finally {
      setSaving(false);
    }
  };

  const createTask = async () => {
    setCreatingTask(true);
    try {
      const { data } = await api.post(`/ffe/items/${item.id}/create-task`, {
        task_type: parties.some((p) => p.role === "agency" || p.role === "vendor") ? "vendor" : "employee",
        assignee_id: f.assignee_id || null,
        assignee_name: f.assignee_name || null,
        due_date: f.target_date || null,
        priority: f.priority || "medium",
      });
      toast.success(`Task created & linked: ${data.task.title}`);
      onSaved?.();
      onTasksChanged?.();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not create task");
    } finally {
      setCreatingTask(false);
    }
  };

  const applyLinkTask = async (tid) => {
    try {
      await api.post(`/ffe/items/${item.id}/link-task`, { task_id: tid || null });
      setLinkTaskId(tid);
      toast.success(tid ? "Linked to existing task" : "Task unlinked");
      onSaved?.();
      onTasksChanged?.();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not link task");
    }
  };

  const saveToLibrary = async () => {
    try {
      const { data } = await api.post(`/ffe/items/${item.id}/save-to-library`, {});
      toast.success(`Saved "${data.name}" to Studio Library`);
      onSaved?.();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not save to library");
    }
  };

  const handleDelete = async () => {
    if (!await confirmAction(`Delete “${item.title}” and any sub-items underneath it?`)) return;
    try {
      await api.delete(`/ffe/items/${item.id}`);
      toast.success("Item removed");
      onDeleted?.();
      onClose?.();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not delete item");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/30 flex justify-end"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}
      data-testid="ffe-item-drawer"
    >
      <div className="bg-white w-full max-w-2xl h-full flex flex-col border-l border-[var(--line-strong)] shadow-2xl">
        {/* Drawer Header */}
        <div className="px-6 py-4 border-b border-[var(--line)] flex items-start justify-between gap-3 bg-[var(--surface-2)]">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs font-semibold px-2 py-0.5 rounded bg-white border border-[var(--line-strong)]">
                {item.code}
              </span>
              <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${sm.bg} ${sm.text} ${sm.border}`}>
                {f.status}
              </span>
              <span className="text-[10px] uppercase tracking-wider text-[var(--ink-3)] font-medium">
                {ITEM_TYPE_LABEL[f.item_type] || "Item"}
              </span>
            </div>
            <h2 className="font-display font-bold text-2xl mt-1 truncate">{item.title}</h2>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            {canEdit && (
              <button type="button" onClick={() => onAddSubItem?.(item)} className="btn-ghost text-xs py-1 px-2" title="Add sub-item inside this item">
                <Plus size={13} /> Sub-item
              </button>
            )}
            <button type="button" onClick={onClose} className="btn-ghost p-1.5" aria-label="Close">
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <form id="ffe-drawer-form" onSubmit={save} className="flex-1 overflow-y-auto px-6 py-5 space-y-6">
          {/* Media & Product URL */}
          <section className="space-y-3">
            <div className="flex items-center justify-between">
              <span className="overline">IMAGES &amp; SWATCHES</span>
              {canEdit && (
                <div className="flex items-center gap-2">
                  <label className="btn-ghost text-xs py-1 px-2 cursor-pointer">
                    <UploadSimple size={13} /> {uploading ? "Uploading…" : "Upload Photo"}
                    <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden"
                      onChange={(e) => uploadMedia(e.target.files?.[0], "image")} disabled={uploading} />
                  </label>
                  <label className="btn-ghost text-xs py-1 px-2 cursor-pointer">
                    <ImageIcon size={13} /> Swatch
                    <input type="file" accept="image/png,image/jpeg,image/webp" className="hidden"
                      onChange={(e) => uploadMedia(e.target.files?.[0], "swatch")} disabled={uploading} />
                  </label>
                </div>
              )}
            </div>
            {(item.media || []).length > 0 ? (
              <div className="flex flex-wrap gap-2.5">
                {item.media.map((m) => (
                  <div key={m.id} className="relative group w-20 h-20 rounded-lg overflow-hidden border border-[var(--line)] bg-[var(--surface-2)]">
                    {m.external ? (
                      <img src={safeExternalUrl(m.url) || ""} alt={m.name || ""} className="w-full h-full object-cover" />
                    ) : (
                      <AuthImage src={m.url} alt={m.name || ""} className="w-full h-full object-cover" />
                    )}
                    <span className="absolute bottom-0 inset-x-0 bg-black/55 text-white text-[8px] font-mono uppercase text-center py-0.5">
                      {m.kind === "swatch" ? "SWATCH" : m.is_primary ? "PRIMARY" : "IMG"}
                    </span>
                    {canEdit && (
                      <button
                        type="button"
                        onClick={() => deleteMedia(m.id)}
                        className="absolute top-1 right-1 bg-white/90 text-[var(--danger)] rounded p-0.5 opacity-0 group-hover:opacity-100 transition"
                        title="Remove"
                      >
                        <X size={11} />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="border border-dashed border-[var(--line-strong)] rounded-lg py-4 text-center text-xs text-[var(--ink-3)]">
                No images uploaded yet. Upload a photo/swatch or paste a product link below to auto-extract.
              </div>
            )}

            <div className="flex gap-2">
              <input
                className="input-flat flex-1 text-xs"
                placeholder="Paste product link (URL) to auto-extract title, brand, image, specs..."
                value={f.product_url || ""}
                onChange={set("product_url")}
                disabled={!canEdit}
              />
              {canEdit && (
                <button type="button" onClick={extractUrl} disabled={extracting || !f.product_url} className="btn-ghost text-xs shrink-0">
                  <Sparkle size={13} /> {extracting ? "Fetching…" : "Extract"}
                </button>
              )}
              {safeExternalUrl(f.product_url) && (
                <a href={safeExternalUrl(f.product_url)} target="_blank" rel="noreferrer" className="btn-ghost text-xs shrink-0 px-2" title="Open link">
                  <ArrowSquareOut size={14} />
                </a>
              )}
            </div>
          </section>

          {/* Core Identification */}
          <section className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-4 border-t border-[var(--line-soft)]">
            <label className="text-xs text-[var(--ink-2)] sm:col-span-2">Item Name *
              <input required className="input-flat w-full mt-1" value={f.title || ""} onChange={set("title")} disabled={!canEdit} />
            </label>
            <label className="text-xs text-[var(--ink-2)]">Area / Zone
              <select className="input-flat w-full mt-1" value={f.area_id || ""} onChange={set("area_id")} disabled={!canEdit}>
                {areas.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.parent_area_id ? `↳ ${a.name}` : `${a.code} — ${a.name}`}
                  </option>
                ))}
              </select>
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs text-[var(--ink-2)]">Item Code
                <input className="input-flat w-full mt-1 font-mono" value={f.code || ""} onChange={set("code")} disabled={!canEdit} />
              </label>
              <label className="text-xs text-[var(--ink-2)]">Type
                <select className="input-flat w-full mt-1" value={f.item_type || "product"} onChange={set("item_type")} disabled={!canEdit}>
                  <option value="product">FF&amp;E Item</option>
                  <option value="site_work">Site Work</option>
                  <option value="swatch">Swatch / Finish</option>
                </select>
              </label>
            </div>

            <div className="text-xs text-[var(--ink-2)]">
              <div className="flex items-center justify-between">
                <span>FF&amp;E Category</span>
                {canEdit && (
                  <button type="button" className="text-[10px] text-[var(--accent-strong)] font-semibold hover:underline" onClick={() => setShowNewCat((v) => !v)}>
                    + New category
                  </button>
                )}
              </div>
              {showNewCat ? (
                <div className="flex gap-1.5 mt-1">
                  <input className="input-flat flex-1 text-xs" placeholder="e.g. Pooja Inlay" value={newCatName} onChange={(e) => setNewCatName(e.target.value)} />
                  <button type="button" onClick={addCategory} className="btn-primary text-xs px-2.5">Add</button>
                </div>
              ) : (
                <select className="input-flat w-full mt-1" value={f.category_id || ""} onChange={(e) => {
                  const cat = categories.find((c) => c.id === e.target.value);
                  setF((prev) => ({ ...prev, category_id: e.target.value, category_name: cat?.name || "" }));
                }} disabled={!canEdit}>
                  <option value="">{f.category_name || "Select category"}</option>
                  {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs text-[var(--ink-2)]">Status
                <select className="input-flat w-full mt-1" value={f.status || "Pending"} onChange={set("status")} disabled={!canEdit}>
                  {FFE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </label>
              <label className="text-xs text-[var(--ink-2)]">Priority
                <select className="input-flat w-full mt-1" value={f.priority || "medium"} onChange={set("priority")} disabled={!canEdit}>
                  {FFE_PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
                </select>
              </label>
            </div>

            <label className="text-xs text-[var(--ink-2)] sm:col-span-2">Description / Work Scope
              <textarea rows={2} className="input-flat w-full mt-1" value={f.description || ""} onChange={set("description")} disabled={!canEdit} />
            </label>
          </section>

          {/* Specifications & Dimensions */}
          <section className="space-y-3 pt-4 border-t border-[var(--line-soft)]">
            <div className="overline">SPECIFICATIONS &amp; DIMENSIONS</div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <label className="text-xs text-[var(--ink-2)]">Quantity
                <input type="number" step="any" min="0" className="input-flat w-full mt-1" value={f.quantity ?? ""} onChange={set("quantity")} disabled={!canEdit} />
              </label>
              <label className="text-xs text-[var(--ink-2)]">Unit
                <select className="input-flat w-full mt-1" value={f.unit || "Nos"} onChange={set("unit")} disabled={!canEdit}>
                  {FFE_UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
                </select>
              </label>
              <label className="text-xs text-[var(--ink-2)]">Lead Time
                <input className="input-flat w-full mt-1" placeholder="e.g. 4-6 wks" value={f.lead_time || ""} onChange={set("lead_time")} disabled={!canEdit} />
              </label>
              <label className="text-xs text-[var(--ink-2)]">Target Date
                <input type="date" className="input-flat w-full mt-1" value={f.target_date || ""} onChange={set("target_date")} disabled={!canEdit} />
              </label>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
              <label className="text-xs text-[var(--ink-2)]">Brand
                <input className="input-flat w-full mt-1" value={f.brand || ""} onChange={set("brand")} disabled={!canEdit} />
              </label>
              <label className="text-xs text-[var(--ink-2)]">Model / SKU
                <input className="input-flat w-full mt-1" value={f.model_sku || ""} onChange={set("model_sku")} disabled={!canEdit} />
              </label>
              <label className="text-xs text-[var(--ink-2)]">Drawing Ref
                <input className="input-flat w-full mt-1" placeholder="e.g. ID-MB-02" value={f.drawing_ref || ""} onChange={set("drawing_ref")} disabled={!canEdit} />
              </label>
              <label className="text-xs text-[var(--ink-2)]">Color
                <input className="input-flat w-full mt-1" value={f.color || ""} onChange={set("color")} disabled={!canEdit} />
              </label>
              <label className="text-xs text-[var(--ink-2)]">Material
                <input className="input-flat w-full mt-1" value={f.material || ""} onChange={set("material")} disabled={!canEdit} />
              </label>
              <label className="text-xs text-[var(--ink-2)]">Finish
                <input className="input-flat w-full mt-1" value={f.finish || ""} onChange={set("finish")} disabled={!canEdit} />
              </label>
            </div>
            <div className="grid grid-cols-5 gap-2">
              {[["dim_length", "Length"], ["dim_width", "Width"], ["dim_height", "Height"], ["dim_depth", "Depth"]].map(([k, lbl]) => (
                <label key={k} className="text-xs text-[var(--ink-2)]">{lbl}
                  <input className="input-flat w-full mt-1" value={f[k] || ""} onChange={set(k)} disabled={!canEdit} />
                </label>
              ))}
              <label className="text-xs text-[var(--ink-2)]">Unit
                <select className="input-flat w-full mt-1" value={f.dim_unit || "in"} onChange={set("dim_unit")} disabled={!canEdit}>
                  {FFE_DIM_UNITS.map((u) => <option key={u} value={u}>{u}</option>)}
                </select>
              </label>
            </div>
          </section>

          {/* Assignments: Internal Member + Multi-Agency/Vendor */}
          <section className="space-y-3 pt-4 border-t border-[var(--line-soft)]">
            <div className="overline">ASSIGNMENTS (TEAM, AGENCIES &amp; VENDORS)</div>
            <label className="block text-xs text-[var(--ink-2)]">Internal Team Owner
              <select
                className="input-flat w-full mt-1"
                value={f.assignee_id || ""}
                onChange={(e) => {
                  const emp = employees.find((x) => x.id === e.target.value || x.user_id === e.target.value);
                  setF((prev) => ({
                    ...prev,
                    assignee_id: e.target.value,
                    assignee_name: emp ? (emp.name || emp.full_name || "") : prev.assignee_name,
                  }));
                }}
                disabled={!canEdit}
              >
                <option value="">{f.assignee_name || "Unassigned"}</option>
                {employees.map((emp) => (
                  <option key={emp.id} value={emp.user_id || emp.id}>{emp.name || emp.full_name}</option>
                ))}
              </select>
            </label>

            <div className="space-y-1.5">
              <div className="text-xs text-[var(--ink-2)]">Assigned Agencies / Vendors</div>
              <div className="flex flex-wrap gap-1.5">
                {parties.length === 0 && <span className="text-xs text-[var(--ink-3)]">None assigned yet.</span>}
                {parties.map((p, idx) => (
                  <span key={`${p.name}-${idx}`} className="inline-flex items-center gap-1.5 text-xs bg-[var(--surface-2)] border border-[var(--line-strong)] rounded-full px-2.5 py-1">
                    <span className="font-medium">{p.name}</span>
                    <span className="text-[10px] text-[var(--ink-3)]">({PARTY_ROLE_LABEL[p.role] || p.role})</span>
                    {canEdit && (
                      <button type="button" onClick={() => setParties((prev) => prev.filter((_, i) => i !== idx))} className="text-[var(--ink-3)] hover:text-[var(--danger)]">
                        <X size={11} />
                      </button>
                    )}
                  </span>
                ))}
              </div>
              {canEdit && (
                <div className="flex flex-wrap gap-2 mt-2">
                  <select className="input-flat text-xs w-44" value={newPartyVendorId} onChange={(e) => setNewPartyVendorId(e.target.value)}>
                    <option value="">Pick vendor or type →</option>
                    {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                  </select>
                  {!newPartyVendorId && (
                    <input className="input-flat text-xs flex-1 min-w-[140px]" placeholder="Agency / person name (e.g. Ramubhai)"
                      value={newPartyName} onChange={(e) => setNewPartyName(e.target.value)} />
                  )}
                  <select className="input-flat text-xs w-36" value={newPartyRole} onChange={(e) => setNewPartyRole(e.target.value)}>
                    <option value="agency">Site Agency</option>
                    <option value="vendor">Vendor</option>
                    <option value="consultant">Consultant</option>
                    <option value="internal">Internal</option>
                  </select>
                  <button type="button" onClick={addParty} className="btn-ghost text-xs px-2.5">
                    <Plus size={12} /> Add
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* Linked Task Sync */}
          <section className="space-y-2.5 pt-4 border-t border-[var(--line-soft)]">
            <div className="overline">LINKED ERP TASK</div>
            {item.linked_task ? (
              <div className="border border-[var(--line-strong)] bg-[var(--surface-2)] rounded-lg p-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <button type="button" onClick={() => navigate(`/tasks/${item.linked_task.id}`)}
                    className="font-semibold text-sm hover:text-[var(--accent-strong)] inline-flex items-center gap-1">
                    <CheckSquare size={14} /> {item.linked_task.title}
                  </button>
                  <div className="text-xs text-[var(--ink-2)] mt-0.5">
                    Status: <b>{item.linked_task.status_detail || item.linked_task.status}</b>
                    {item.linked_task.assignee_name ? ` · ${item.linked_task.assignee_name}` : ""}
                    {item.linked_task.due_date ? ` · Due ${formatDate(item.linked_task.due_date)}` : ""}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button type="button" onClick={() => navigate(`/tasks/${item.linked_task.id}`)} className="btn-ghost text-xs py-1">Open</button>
                  {canEdit && (
                    <button type="button" onClick={() => applyLinkTask("")} className="btn-ghost text-xs py-1 text-[var(--danger)]">Unlink</button>
                  )}
                </div>
                {canEdit && (
                  <label className="w-full flex items-center gap-2 text-xs text-[var(--ink-2)] pt-1 border-t border-[var(--line)]">
                    <input type="checkbox" checked={syncToTask} onChange={(e) => setSyncToTask(e.target.checked)} />
                    Sync status &amp; remarks updates back to this linked task when saving
                  </label>
                )}
              </div>
            ) : canEdit ? (
              <div className="flex flex-wrap items-center gap-2">
                {canCreateTask && (
                  <button type="button" onClick={createTask} disabled={creatingTask} className="btn-primary text-xs">
                    <Plus size={13} /> {creatingTask ? "Creating…" : "Create Task From This Item"}
                  </button>
                )}
                <select className="input-flat text-xs flex-1 min-w-[180px]" value={linkTaskId} onChange={(e) => applyLinkTask(e.target.value)}>
                  <option value="">Or link an existing project task...</option>
                  {projectTasks.map((t) => (
                    <option key={t.id} value={t.id}>{t.title} ({t.status_detail || t.status})</option>
                  ))}
                </select>
              </div>
            ) : (
              <p className="text-xs text-[var(--ink-3)]">No task linked.</p>
            )}
          </section>

          {/* Commercial / Pricing (role-gated) */}
          {canViewCost && (
            <section className="space-y-2.5 pt-4 border-t border-[var(--line-soft)]">
              <div className="overline">{isConsultancy ? "INDICATIVE BUDGET (INTERNAL)" : "PRICING & COST (INTERNAL)"}</div>
              <div className="grid grid-cols-3 gap-2.5">
                <label className="text-xs text-[var(--ink-2)]">{isConsultancy ? "Est. Vendor / Unit (₹)" : "Trade Cost / Unit (₹)"}
                  <input type="number" step="0.01" min="0" className="input-flat w-full mt-1" value={f.trade_cost ?? ""} onChange={set("trade_cost")} disabled={!canEdit} />
                </label>
                <label className="text-xs text-[var(--ink-2)]">GST %
                  <input type="number" step="0.1" min="0" max="100" className="input-flat w-full mt-1" value={f.gst_pct ?? 18} onChange={set("gst_pct")} disabled={!canEdit} />
                </label>
                <label className="text-xs text-[var(--ink-2)]">Client / Retail / Unit (₹)
                  <input type="number" step="0.01" min="0" className="input-flat w-full mt-1" value={f.retail_cost ?? ""} onChange={set("retail_cost")} disabled={!canEdit} />
                </label>
              </div>
              {(f.trade_cost !== "" || f.retail_cost !== "") && (
                <div className="text-xs text-[var(--ink-2)] font-mono bg-[var(--surface-2)] px-3 py-1.5 rounded">
                  Extended ({f.quantity || 0} {f.unit}):
                  {f.trade_cost !== "" && <> Trade <b>{formatINR(Number(f.quantity || 0) * Number(f.trade_cost || 0))}</b></>}
                  {f.retail_cost !== "" && <> · Retail <b>{formatINR(Number(f.quantity || 0) * Number(f.retail_cost || 0))}</b></>}
                </div>
              )}
            </section>
          )}

          {/* Remarks & Visibility */}
          <section className="space-y-3 pt-4 border-t border-[var(--line-soft)]">
            <label className="block text-xs text-[var(--ink-2)]">Remarks / Site Notes (shown in Schedule &amp; optionally to Client)
              <textarea rows={2} className="input-flat w-full mt-1" value={f.remarks || ""} onChange={set("remarks")} disabled={!canEdit} />
            </label>
            <label className="block text-xs text-[var(--ink-2)]">Internal Team Notes (never shown to clients)
              <textarea rows={2} className="input-flat w-full mt-1" value={f.internal_notes || ""} onChange={set("internal_notes")} disabled={!canEdit} />
            </label>
            <label className="inline-flex items-center gap-2 text-xs text-[var(--ink)]">
              <input type="checkbox" checked={Boolean(f.is_client_visible)} onChange={(e) => setF((prev) => ({ ...prev, is_client_visible: e.target.checked }))} disabled={!canEdit} />
              Show this item in Client Portal &amp; Client PDF exports
            </label>
          </section>
        </form>

        {/* Drawer Footer */}
        <div className="px-6 py-3.5 border-t border-[var(--line)] bg-[var(--surface-2)] flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            {canEdit && (
              <>
                <button type="button" onClick={saveToLibrary} className="btn-ghost text-xs py-1.5" title="Copy specs to Studio Product Library">
                  <BookmarkSimple size={13} /> Save to Library
                </button>
                <button type="button" onClick={() => onDuplicate?.(item)} className="btn-ghost text-xs py-1.5">
                  <Copy size={13} /> Duplicate
                </button>
                <button type="button" onClick={handleDelete} className="btn-ghost text-xs py-1.5 text-[var(--danger)]">
                  <Trash size={13} /> Delete
                </button>
              </>
            )}
          </div>
          {canEdit && (
            <button type="submit" form="ffe-drawer-form" disabled={saving} className="btn-primary text-xs">
              <FloppyDisk size={14} /> {saving ? "Saving…" : "Save Changes"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
