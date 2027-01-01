// Shared constants & helpers for the FF&E Schedule & Project Roadmap module.

export const FFE_STATUSES = [
  "Selection Req.",
  "Pending",
  "Approved",
  "To Order",
  "Ordered",
  "In Production",
  "In Progress",
  "Delivered",
  "Completed",
  "On Hold",
];

export const FFE_UNITS = ["Nos", "Lot", "Set", "Sq.Ft.", "R.Ft.", "Pair", "Mtr", "Box"];
export const FFE_DIM_UNITS = ["in", "mm", "cm", "ft"];
export const FFE_PRIORITIES = ["low", "medium", "high", "urgent"];

export const STATUS_STYLE = {
  "Selection Req.": { bg: "bg-[#FFF4E5]", text: "text-[#8A5314]", border: "border-[#F1D5AE]", dot: "bg-[#D97706]" },
  Pending:          { bg: "bg-[#F5F4F0]", text: "text-[#5C584F]", border: "border-[#DFDBD2]", dot: "bg-[#9C968A]" },
  Approved:         { bg: "bg-[#EFF7EF]", text: "text-[#1D633E]", border: "border-[#C4E0C8]", dot: "bg-[#1D633E]" },
  "To Order":       { bg: "bg-[#F3F4F6]", text: "text-[#374151]", border: "border-[#D1D5DB]", dot: "bg-[#6B7280]" },
  Ordered:          { bg: "bg-[#EAEFFC]", text: "text-[#1E40AF]", border: "border-[#C7D7FE]", dot: "bg-[#2563EB]" },
  "In Production":  { bg: "bg-[#EEF2FF]", text: "text-[#3730A3]", border: "border-[#C7D2FE]", dot: "bg-[#4F46E5]" },
  "In Progress":    { bg: "bg-[#FDF2EC]", text: "text-[#A63D19]", border: "border-[#F2CEBE]", dot: "bg-[#C2410C]" },
  Delivered:        { bg: "bg-[#ECFEFF]", text: "text-[#155E75]", border: "border-[#A5F3FC]", dot: "bg-[#0891B2]" },
  Completed:        { bg: "bg-[#E6F4EC]", text: "text-[#14532D]", border: "border-[#B5DEC5]", dot: "bg-[#15803D]" },
  "On Hold":        { bg: "bg-[#FCEEEC]", text: "text-[#9F241C]", border: "border-[#F2CBC6]", dot: "bg-[#B22B22]" },
  "Partially Ordered": { bg: "bg-[#EAEFFC]", text: "text-[#1E40AF]", border: "border-[#C7D7FE]", dot: "bg-[#2563EB]" },
  Planned:          { bg: "bg-[#F5F4F0]", text: "text-[#6E6A63]", border: "border-[#E8E6E1]", dot: "bg-[#B8B3A8]" },
};

export function statusMeta(status) {
  return STATUS_STYLE[status] || STATUS_STYLE.Pending;
}

export const ITEM_TYPE_LABEL = {
  product: "FF&E Item",
  site_work: "Site Work",
  swatch: "Swatch / Finish",
};

export const PARTY_ROLE_LABEL = {
  agency: "Site Agency",
  vendor: "Vendor / Supplier",
  consultant: "Consultant",
  internal: "Internal Team",
};

export function buildTree(items = []) {
  const byParent = new Map();
  const idSet = new Set(items.map((i) => i.id));
  for (const item of items) {
    const p = item.parent_item_id && idSet.has(item.parent_item_id) ? item.parent_item_id : "__root__";
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p).push(item);
  }
  const flatten = (parentId = "__root__", depth = 0) => {
    const out = [];
    for (const node of byParent.get(parentId) || []) {
      const children = byParent.get(node.id) || [];
      out.push({ item: node, depth, childCount: children.length });
      out.push(...flatten(node.id, depth + 1));
    }
    return out;
  };
  return { byParent, flatten };
}

export function fmtQty(item) {
  if (item.quantity === null || item.quantity === undefined || item.quantity === "") return "—";
  const q = Number(item.quantity);
  const qText = Number.isFinite(q) ? String(Number(q.toFixed(2))) : String(item.quantity);
  return item.unit ? `${qText} ${item.unit}` : qText;
}

export function partiesText(item) {
  const list = (item.parties || []).map((p) => p?.name).filter(Boolean);
  return list.join(" / ");
}

export const FFE_DONE_STATUSES = new Set(["Completed", "Delivered"]);
export const isItemDone = (item) => FFE_DONE_STATUSES.has(item?.status);

export function partyKey(party) {
  if (!party) return "";
  if (party.vendor_id) return `vid:${party.vendor_id}`;
  const nm = String(party.name || "").trim().toLowerCase();
  return nm ? `name:${nm}` : "";
}

export function buildAgencyOptions(items = []) {
  const map = new Map();
  for (const it of items) {
    for (const p of it.parties || []) {
      const k = partyKey(p);
      if (!k || map.has(k)) continue;
      map.set(k, {
        key: k,
        name: String(p.name || "").trim(),
        role: p.role || "agency",
      });
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function buildAssigneeOptions(items = []) {
  const map = new Map();
  for (const it of items) {
    const k = it.assignee_id ? `uid:${it.assignee_id}` : (it.assignee_name ? `name:${it.assignee_name.trim().toLowerCase()}` : "");
    if (!k || map.has(k)) continue;
    map.set(k, { key: k, name: it.assignee_name || it.assignee_id });
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function remainingByRoom(items = [], areas = []) {
  const areaMap = new Map(areas.map((a) => [a.id, a]));
  const buckets = new Map();
  for (const it of items) {
    const area = areaMap.get(it.area_id);
    const topId = area?.parent_area_id || area?.id || "__none__";
    const top = areaMap.get(topId) || area;
    const b = buckets.get(topId) || {
      area_id: topId,
      code: top?.code || "—",
      name: top?.name || "Unassigned Area",
      total: 0,
      done: 0,
      remaining: 0,
    };
    b.total += 1;
    if (isItemDone(it)) b.done += 1;
    else b.remaining += 1;
    buckets.set(topId, b);
  }
  return [...buckets.values()].sort((a, b) => b.remaining - a.remaining || a.name.localeCompare(b.name));
}
