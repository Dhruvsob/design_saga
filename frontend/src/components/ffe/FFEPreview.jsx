import { Fragment, useState } from "react";
import { toast } from "sonner";
import {
  FilePdf, Copy, Eye, EyeSlash, ArrowSquareOut, Check, FloppyDisk,
} from "@phosphor-icons/react";
import api from "../../lib/api";
import { formatDate, formatINR } from "../../lib/format";
import { safeExternalUrl } from "../../lib/url";
import { FFE_STATUSES, statusMeta, fmtQty, partiesText, buildTree, isItemDone, partyKey, buildAgencyOptions } from "./ffeConstants";
import FFEThumb from "./FFEThumb";

/**
 * Editable Schedule Preview & PDF Export view (inspired by Design Saga D_1101 PDF + Rosco + Programa).
 * Staff can edit status, quantity, remarks, revision metadata inline, toggle client visibility columns,
 * copy the live Client Portal link, and export branded landscape A4 PDFs.
 */
export default function FFEPreview({
  project,
  areas,
  items,
  summary,
  settings,
  canEdit,
  canViewCost,
  onSettingsSaved,
  onInlineUpdate,
  onOpenItem,
}) {
  const [pdfMode, setPdfMode] = useState("client"); // client | internal | site
  const [showCost, setShowCost] = useState(Boolean(settings?.client_show_cost));
  const [showVendor, setShowVendor] = useState(settings?.client_show_vendor !== false);
  const [showRemarks, setShowRemarks] = useState(settings?.client_show_remarks !== false);
  const [showDims, setShowDims] = useState(settings?.client_show_dimensions !== false);
  const [revCode, setRevCode] = useState(settings?.revision_code || "Rev A");
  const [issueDate, setIssueDate] = useState(settings?.issue_date || "");
  const [generalNotes, setGeneralNotes] = useState(settings?.general_notes || "");
  const [portalEnabled, setPortalEnabled] = useState(settings?.client_portal_enabled !== false);
  const [agencyFilter, setAgencyFilter] = useState("all");
  const [remainingOnly, setRemainingOnly] = useState(false);
  const [saving, setSaving] = useState(false);
  const agencyOptions = buildAgencyOptions(items);

  const topAreas = areas.filter((a) => !a.parent_area_id);
  const itemsByArea = new Map();
  for (const it of items) {
    if (pdfMode === "client") {
      if (it.is_client_visible === false) continue;
      if (settings?.client_show_site_work === false && it.item_type === "site_work") continue;
      if (settings?.client_show_sub_items === false && it.parent_item_id) continue;
    }
    if (agencyFilter !== "all") {
      const list = it.parties || [];
      if (agencyFilter === "__none__" ? list.length > 0 : !list.some((p) => partyKey(p) === agencyFilter)) continue;
    }
    if (remainingOnly && isItemDone(it)) continue;
    if (!itemsByArea.has(it.area_id)) itemsByArea.set(it.area_id, []);
    itemsByArea.get(it.area_id).push(it);
  }
  const visibleTopAreas = topAreas.filter((area) => {
    if (pdfMode !== "client" && agencyFilter === "all" && !remainingOnly) return true;
    const subAreas = areas.filter((sa) => sa.parent_area_id === area.id);
    return (itemsByArea.get(area.id) || []).length > 0 || subAreas.some((sa) => (itemsByArea.get(sa.id) || []).length > 0);
  });
  const scheduledTopAreas = visibleTopAreas.filter((area) => {
    const subAreas = areas.filter((sa) => sa.parent_area_id === area.id);
    return (itemsByArea.get(area.id) || []).length > 0 || subAreas.some((sa) => (itemsByArea.get(sa.id) || []).length > 0);
  });
  const visibleItemCount = Array.from(itemsByArea.values()).reduce((sum, list) => sum + list.length, 0);

  const saveSettings = async () => {
    setSaving(true);
    try {
      const { data } = await api.patch(`/projects/${project.id}/ffe/settings`, {
        revision_code: revCode.trim() || "Rev A",
        issue_date: issueDate || null,
        general_notes: generalNotes,
        client_portal_enabled: portalEnabled,
        client_show_cost: canViewCost ? showCost : false,
        client_show_vendor: showVendor,
        client_show_remarks: showRemarks,
        client_show_dimensions: showDims,
      });
      onSettingsSaved?.(data);
      toast.success("Schedule settings & client portal view saved");
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not save settings");
    } finally {
      setSaving(false);
    }
  };

  const downloadPdf = async (mode = pdfMode) => {
    try {
      const params = new URLSearchParams({
        mode,
        show_cost: String(canViewCost && showCost),
        show_vendor: String(showVendor),
        show_remarks: String(showRemarks),
      });
      const res = await api.get(`/projects/${project.id}/ffe/pdf?${params.toString()}`, { responseType: "blob" });
      const blob = new Blob([res.data], { type: "application/pdf" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${(project.name || "project").replace(/[^A-Za-z0-9_-]+/g, "_")}_FFE_Schedule.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success("PDF schedule downloaded");
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not export PDF");
    }
  };

  const copyPortal = () => {
    if (!project.share_token) {
      toast.error("No client portal link configured yet");
      return;
    }
    const url = `${window.location.origin}/portal/${project.share_token}`;
    navigator.clipboard.writeText(url);
    toast.success("Live client portal link copied!");
  };

  return (
    <div className="space-y-4" data-testid="ffe-preview">
      {/* Control Toolbar */}
      <div className="bg-white border border-[var(--line)] rounded-xl p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="overline mr-2">VIEW PRESET</span>
            {[
              ["client", "Client Presentation"],
              ["site", "Site Execution Copy"],
              ["internal", "Internal Master"],
            ].map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setPdfMode(k);
                  if (k === "site") { setShowCost(false); setShowVendor(true); setShowRemarks(true); }
                  if (k === "internal") { setShowVendor(true); setShowRemarks(true); }
                }}
                className={`px-3 py-1.5 text-xs rounded-full border transition ${
                  pdfMode === k
                    ? "bg-[var(--ink)] text-white border-[var(--ink)]"
                    : "bg-white text-[var(--ink-2)] border-[var(--line)] hover:border-[var(--accent-strong)]"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {project.share_token && (
              <button type="button" onClick={copyPortal} className="btn-ghost text-xs">
                <Copy size={13} /> Copy Client Link
              </button>
            )}
            <button type="button" onClick={() => downloadPdf(pdfMode)} className="btn-primary text-xs" data-testid="ffe-export-pdf" title="Exports the full schedule preset PDF">
              <FilePdf size={14} /> Export PDF
            </button>
          </div>
        </div>
        {/* Preview Scope Filter (does not change full PDF preset) */}
        <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--line-soft)] text-xs text-[var(--ink-2)]">
          <span className="overline mr-1">PREVIEW FILTER</span>
          <select aria-label="Filter preview by agency or vendor" className="input-flat text-xs bg-white" value={agencyFilter}
            onChange={(e) => setAgencyFilter(e.target.value)} data-testid="ffe-preview-agency-filter">
            <option value="all">All Agencies / Vendors</option>
            {agencyOptions.map((o) => <option key={o.key} value={o.key}>{o.name}</option>)}
            <option value="__none__">No agency assigned</option>
          </select>
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={remainingOnly} onChange={(e) => setRemainingOnly(e.target.checked)} data-testid="ffe-preview-remaining-only" />
            Remaining work only
          </label>
          {(agencyFilter !== "all" || remainingOnly) && (
            <span className="text-[11px] text-[var(--ink-3)]">Showing {visibleItemCount} item(s) across {scheduledTopAreas.length} room(s) · PDF exports full preset</span>
          )}
        </div>

        {/* Column Visibility Toggles + Portal Publish */}
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 pt-2 border-t border-[var(--line-soft)] text-xs text-[var(--ink-2)]">
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={showVendor} onChange={(e) => setShowVendor(e.target.checked)} />
            Agency / Vendor
          </label>
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={showDims} onChange={(e) => setShowDims(e.target.checked)} />
            Dimensions & Specs
          </label>
          <label className="inline-flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={showRemarks} onChange={(e) => setShowRemarks(e.target.checked)} />
            Remarks / Site Notes
          </label>
          {canViewCost && (
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="checkbox" checked={showCost} onChange={(e) => setShowCost(e.target.checked)} />
              Pricing / Cost
            </label>
          )}
          <label className="inline-flex items-center gap-1.5 cursor-pointer sm:ml-auto font-medium text-[var(--ink)]">
            {portalEnabled ? <Eye size={13} className="text-[var(--success)]" /> : <EyeSlash size={13} className="text-[var(--ink-3)]" />}
            <input type="checkbox" checked={portalEnabled} onChange={(e) => setPortalEnabled(e.target.checked)} />
            Live on Client Portal
          </label>
          {canEdit && (
            <button type="button" onClick={saveSettings} disabled={saving} className="btn-ghost text-xs py-1 px-2.5">
              <FloppyDisk size={13} /> {saving ? "Saving…" : "Save Preset"}
            </button>
          )}
        </div>
      </div>

      {/* Printable Editorial Sheet */}
      <div className="bg-white border border-[var(--line-strong)] rounded-xl shadow-[var(--shadow-1)] p-6 sm:p-10 space-y-8 overflow-x-auto">
        {/* Header Block (Design Saga D_1101 + Rosco aesthetic) */}
        <div className="flex flex-wrap items-start justify-between gap-6 pb-5 border-b-2 border-[var(--ink)]">
          <div>
            <div className="text-[10px] font-semibold uppercase tracking-[0.22em] text-[var(--accent-strong)]">
              FF&amp;E Schedule &amp; Site Execution Roadmap
            </div>
            <h2 className="font-display font-bold text-3xl tracking-tight mt-1">
              {project.name} — Master FF&amp;E Schedule
            </h2>
            <div className="text-xs text-[var(--ink-2)] mt-1.5">
              {[project.client_name, project.site_address, project.stage ? `Stage: ${project.stage}` : null]
                .filter(Boolean).join("  ·  ")}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs min-w-[210px]">
            <span className="overline text-right self-center">REVISION</span>
            {canEdit ? (
              <input
                className="border-b border-[var(--line-strong)] text-right font-semibold text-xs py-0.5 focus:outline-none focus:border-[var(--ink)]"
                value={revCode}
                onChange={(e) => setRevCode(e.target.value)}
              />
            ) : (
              <span className="text-right font-semibold">{revCode}</span>
            )}
            <span className="overline text-right self-center">TOTAL AREAS</span>
            <span className="text-right font-semibold">{pdfMode === "client" ? visibleTopAreas.length : summary.total_zones} Primary Zones</span>
            <span className="overline text-right self-center">TOTAL ITEMS</span>
            <span className="text-right font-semibold">{pdfMode === "client" ? visibleItemCount : summary.total_items} Items ({summary.progress_pct}% done)</span>
            <span className="overline text-right self-center">ISSUE DATE</span>
            {canEdit ? (
              <input
                type="date"
                className="border-b border-[var(--line-strong)] text-right font-semibold text-xs py-0.5 focus:outline-none focus:border-[var(--ink)]"
                value={issueDate}
                onChange={(e) => setIssueDate(e.target.value)}
              />
            ) : (
              <span className="text-right font-semibold">{formatDate(issueDate)}</span>
            )}
          </div>
        </div>

        {/* Section 1: Area-Wise Roadmap Summary */}
        <div>
          <h3 className="font-display font-bold text-xl">1. Area-Wise Roadmap Summary</h3>
          <p className="text-xs text-[var(--ink-3)] mt-0.5 mb-3">
            Live overview of all project zones, square footage, item counts, and assigned agencies/vendors.
          </p>
          <table className="w-full text-left border-collapse text-xs min-w-[680px]">
            <thead>
              <tr className="bg-[var(--surface-2)] border-y border-[var(--line-strong)] text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-2)]">
                <th className="py-2 px-2.5 w-16">Code</th>
                <th className="py-2 px-2.5">Project Zone / Area</th>
                <th className="py-2 px-2.5 w-24">Sq. Ft.</th>
                <th className="py-2 px-2.5 w-20 text-center">Items</th>
                <th className="py-2 px-2.5 w-20 text-center">Done</th>
                {showVendor && <th className="py-2 px-2.5">Key Agencies / Vendors</th>}
                <th className="py-2 px-2.5 w-32">Zone Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--line-soft)]">
              {visibleTopAreas.map((a) => {
                const sm = statusMeta(a.zone_status);
                return (
                  <tr key={a.id} className="hover:bg-[var(--surface-2)]/60">
                    <td className="py-2.5 px-2.5 font-mono font-semibold">{a.code}</td>
                    <td className="py-2.5 px-2.5 font-semibold text-[var(--ink)]">{a.name}</td>
                    <td className="py-2.5 px-2.5 text-[var(--ink-2)] tabular-nums">
                      {a.area_sqft ? `${Number(a.area_sqft).toLocaleString()} Sq.Ft.` : "—"}
                    </td>
                    <td className="py-2.5 px-2.5 text-center tabular-nums">{a.item_count}</td>
                    <td className="py-2.5 px-2.5 text-center tabular-nums">{a.done_count}</td>
                    {showVendor && (
                      <td className="py-2.5 px-2.5 text-[var(--ink-2)]">{(a.agencies || []).join(", ") || "—"}</td>
                    )}
                    <td className="py-2.5 px-2.5">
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

        {/* Section 2: Detailed Schedule */}
        <div>
          <h3 className="font-display font-bold text-xl">2. Detailed FF&amp;E Schedule &amp; Execution Items</h3>
          <p className="text-xs text-[var(--ink-3)] mt-0.5 mb-3">
            {canEdit ? "Click any item title to open full details, or edit Status / Quantity / Remarks directly below." : "Read-only schedule preview."}
          </p>

          <table className="w-full text-left border-collapse text-xs min-w-[780px]">
            <thead>
              <tr className="bg-[var(--surface-2)] border-y border-[var(--ink)] text-[10px] font-semibold uppercase tracking-wider text-[var(--ink-2)]">
                <th className="py-2 px-2 w-20">Code</th>
                <th className="py-2 px-2 w-16">Img</th>
                <th className="py-2 px-2">Item / Specification</th>
                <th className="py-2 px-2 w-28">Category</th>
                <th className="py-2 px-2 w-20">Qty</th>
                {showVendor && <th className="py-2 px-2 w-40">Agency / Vendor</th>}
                {showCost && canViewCost && <th className="py-2 px-2 w-28 text-right">Est. Cost</th>}
                <th className="py-2 px-2 w-32">Status</th>
                {showRemarks && <th className="py-2 px-2 w-48">Remarks / Site Notes</th>}
              </tr>
            </thead>
            {scheduledTopAreas.map((area, zIdx) => {
              const subAreas = areas.filter((sa) => sa.parent_area_id === area.id);
              const rootItems = itemsByArea.get(area.id) || [];

              const renderGroupRows = (list) => {
                const { flatten } = buildTree(list);
                return flatten().map(({ item, depth }) => {
                  const sm = statusMeta(item.status);
                  const extUrl = safeExternalUrl(item.product_url);
                  const unitCost = pdfMode === "client" ? item.retail_cost : (item.retail_cost ?? item.trade_cost);
                  const extCost = unitCost !== null && unitCost !== undefined
                    ? Number(item.quantity || 0) * Number(unitCost)
                    : null;
                  return (
                    <tr key={item.id} className="border-b border-[var(--line-soft)] hover:bg-[var(--surface-2)]/50 align-top">
                      <td className="py-2.5 px-2 font-mono text-[11px] font-medium whitespace-nowrap" style={{ paddingLeft: `${8 + depth * 12}px` }}>
                        {depth > 0 && <span className="text-[var(--ink-4)] mr-1">└</span>}
                        {item.code}
                      </td>
                      <td className="py-2 px-2">
                        <FFEThumb item={item} size="sm" />
                      </td>
                      <td className="py-2.5 px-2">
                        <div className="flex items-start gap-1.5">
                          <button
                            type="button"
                            onClick={() => onOpenItem?.(item)}
                            className={`text-left hover:text-[var(--accent-strong)] ${depth === 0 ? "font-semibold" : "font-medium"}`}
                          >
                            {item.title}
                          </button>
                          {extUrl && (
                            <a href={extUrl} target="_blank" rel="noreferrer" className="text-[var(--ink-3)] hover:text-[var(--ink)] mt-0.5 shrink-0" title="Open product link">
                              <ArrowSquareOut size={12} />
                            </a>
                          )}
                        </div>
                        {item.description && <div className="text-[11px] text-[var(--ink-2)] mt-0.5">{item.description}</div>}
                        {showDims && (
                          <div className="text-[10px] text-[var(--ink-3)] mt-0.5">
                            {[item.brand, item.material, item.color, item.finish, item.dimensions_text, item.lead_time && `Lead: ${item.lead_time}`]
                              .filter(Boolean).join(" · ")}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-2 text-[var(--ink-2)]">{item.category_name || "—"}</td>
                      <td className="py-2.5 px-2 tabular-nums whitespace-nowrap">{fmtQty(item)}</td>
                      {showVendor && (
                        <td className="py-2.5 px-2 text-[var(--ink-2)]">{partiesText(item) || "—"}</td>
                      )}
                      {showCost && canViewCost && (
                        <td className="py-2.5 px-2 text-right font-mono tabular-nums whitespace-nowrap">
                          {extCost !== null ? formatINR(extCost) : "—"}
                        </td>
                      )}
                      <td className="py-2.5 px-2">
                        {canEdit ? (
                          <select
                            aria-label={`Status for ${item.title}`}
                            value={item.status}
                            onChange={(e) => onInlineUpdate?.(item.id, { status: e.target.value })}
                            className={`text-[10px] font-semibold px-2 py-1 rounded-full border cursor-pointer focus:outline-none ${sm.bg} ${sm.text} ${sm.border}`}
                          >
                            {FFE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                          </select>
                        ) : (
                          <span className={`inline-flex items-center text-[10px] font-semibold px-2 py-0.5 rounded-full border ${sm.bg} ${sm.text} ${sm.border}`}>
                            {item.status}
                          </span>
                        )}
                      </td>
                      {showRemarks && (
                        <td className="py-2.5 px-2">
                          {canEdit ? (
                            <input
                              defaultValue={item.remarks || ""}
                              placeholder="Add note..."
                              onBlur={(e) => {
                                if (e.target.value !== (item.remarks || "")) {
                                  onInlineUpdate?.(item.id, { remarks: e.target.value });
                                }
                              }}
                              className="w-full text-[11px] bg-transparent border-b border-transparent hover:border-[var(--line-strong)] focus:border-[var(--ink)] focus:outline-none py-0.5 text-[var(--ink-2)]"
                            />
                          ) : (
                            <span className="text-[11px] text-[var(--ink-2)]">{item.remarks || "—"}</span>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                });
              };

              const colSpan = 6 + (showVendor ? 1 : 0) + (showCost && canViewCost ? 1 : 0) + (showRemarks ? 1 : 0);
              return (
                <Fragment key={area.id}>
                  <tr className="bg-[#EDEAE3] border-y border-[var(--line-strong)]">
                    <td colSpan={colSpan} className="py-2 px-2.5 text-[11px] font-bold uppercase tracking-wider text-[var(--ink)]">
                      Zone {String(zIdx + 1).padStart(2, "0")} — {area.name}
                      {area.area_sqft ? <span className="ml-2 font-normal text-[var(--ink-2)]">({area.area_sqft} Sq.Ft.)</span> : null}
                    </td>
                  </tr>
                  {renderGroupRows(rootItems)}
                  {subAreas.map((sa) => {
                    const saItems = itemsByArea.get(sa.id) || [];
                    if (!saItems.length) return null;
                    return (
                      <Fragment key={sa.id}>
                        <tr className="bg-[var(--surface-2)] border-b border-[var(--line)]">
                          <td colSpan={colSpan} className="py-1.5 px-3 text-[11px] italic font-medium text-[var(--ink-2)]">
                            Sub-Area: {sa.name} {sa.area_sqft ? `(${sa.area_sqft} Sq.Ft.)` : ""}
                          </td>
                        </tr>
                        {renderGroupRows(saItems)}
                      </Fragment>
                    );
                  })}
                </Fragment>
              );
            })}
          </table>
        </div>

        {/* Footer Notes & Summary */}
        <div className="pt-4 border-t border-[var(--line-strong)] grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="md:col-span-2">
            <div className="overline mb-1.5">GENERAL NOTES &amp; COORDINATION</div>
            {canEdit ? (
              <textarea
                rows={3}
                className="input-flat w-full text-xs"
                value={generalNotes}
                onChange={(e) => setGeneralNotes(e.target.value)}
                placeholder="Assumptions, exclusions, site tolerances, and drawing coordination notes..."
              />
            ) : (
              <p className="text-xs text-[var(--ink-2)] whitespace-pre-line">{generalNotes || "—"}</p>
            )}
          </div>
          {showCost && canViewCost && (
            <div className="bg-[var(--surface-2)] border border-[var(--line)] rounded-lg p-4 space-y-1.5 text-xs">
              <div className="overline mb-2">COST SUMMARY</div>
              <div className="flex justify-between">
                <span className="text-[var(--ink-2)]">Est. Trade / Cost Total</span>
                <span className="font-mono font-semibold">{formatINR(summary.total_trade_cost || 0)}</span>
              </div>
              <div className="flex justify-between border-t border-[var(--line)] pt-1.5 mt-1.5">
                <span className="font-semibold">Retail / Client Total</span>
                <span className="font-mono font-bold text-sm">{formatINR(summary.total_retail_cost || summary.total_trade_cost || 0)}</span>
              </div>
            </div>
          )}
        </div>
        <div className="flex items-center justify-between text-[10px] text-[var(--ink-3)] pt-2">
          <span><Check size={11} className="inline mr-1" />Live-synced with Design Saga ERP</span>
          <span>Legend: IMG = Photo · URL = Product Link · SWATCH = Material Sample</span>
        </div>
      </div>
    </div>
  );
}
