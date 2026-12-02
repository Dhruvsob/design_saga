import { useState } from "react";
import { toast } from "sonner";
import api from "../lib/api";
import { askForm } from "../lib/confirm";
import { errText } from "../lib/errors";
import { CalendarCheck, Clock, Stack, MapPin, Check, X } from "@phosphor-icons/react";

// Items come from GET /attendance/approval-inbox. Each kind is decided through
// the same endpoint the Attendance page uses, so the rules (leave fills the
// calendar, late approval waives the fine, corrections apply the times) are
// applied in one place on the server.
const KIND_META = {
  leave: { label: "Leave", Icon: CalendarCheck, tone: "bg-[#F5EEF7] text-[#5B2A83]" },
  late: { label: "Late arrival", Icon: Clock, tone: "bg-[var(--warning-soft)] text-[var(--warning)]" },
  correction: { label: "Correction", Icon: Stack, tone: "bg-[var(--info-soft)] text-[var(--accent-strong)]" },
  attendance: { label: "Site check-in", Icon: MapPin, tone: "bg-[var(--info-soft)] text-[var(--accent-strong)]" },
};

function decide(item, approve, remarks) {
  const action = approve ? "approve" : "reject";
  if (item.kind === "leave") return api.post(`/leaves/${item.id}/action`, { action, remarks });
  if (item.kind === "attendance") return api.post(`/attendance/${item.id}/approve`, { action, remarks });
  const status = approve ? "approved" : "rejected";
  if (item.kind === "late") return api.put(`/attendance/${item.id}/late-review`, { status, review_notes: remarks });
  return api.put(`/attendance/corrections/${item.id}/review`, { status, review_notes: remarks });
}

const keyOf = (item) => `${item.kind}-${item.id}`;

/**
 * Approve or reject items waiting for the signed-in approver.
 * `items` is the list from the inbox endpoint; `onDecided(item)` runs after a
 * decision is saved so the parent can refresh its counts.
 */
export default function ApprovalInbox({ items = [], onDecided, limit = Infinity }) {
  const [busy, setBusy] = useState("");
  const shown = items.slice(0, limit);

  const act = async (item, approve) => {
    let remarks = "";
    if (!approve) {
      const label = KIND_META[item.kind]?.label.toLowerCase() || "request";
      const v = await askForm({
        title: `Reject ${label} from ${item.employee_name}?`,
        body: `${item.title} · ${item.detail}. The reason is sent to the employee.`,
        fields: [{ name: "remarks", label: "Reason", required: true, multiline: true }],
        confirmLabel: "Reject",
        danger: true,
      });
      if (!v) return;
      remarks = (v.remarks || "").trim();
    }
    setBusy(keyOf(item));
    try {
      await decide(item, approve, remarks);
      toast.success(approve ? `Approved · ${item.employee_name}` : `Rejected · ${item.employee_name}`);
      onDecided?.(item);
    } catch (err) {
      toast.error(errText(err, "Could not save the decision. Please try again."));
    } finally {
      setBusy("");
    }
  };

  if (!shown.length) {
    return (
      <div className="py-6 text-center text-sm text-[var(--ink-3)]" data-testid="approval-inbox-empty">
        <div className="font-semibold text-[var(--ink)]">Nothing waiting for your decision</div>
        <p className="mt-1 max-w-md mx-auto">Leave requests, late arrivals, site check-ins and attendance corrections appear here when someone sends one for you to approve.</p>
      </div>
    );
  }

  return (
    <ul className="divide-y divide-[var(--line-soft)]" data-testid="approval-inbox">
      {shown.map((item) => {
        const key = keyOf(item);
        const meta = KIND_META[item.kind] || KIND_META.leave;
        const Icon = meta.Icon;
        const working = busy === key;
        return (
          <li key={key} className="py-3 flex flex-col sm:flex-row sm:items-center gap-3"
            data-testid={`approval-item-${key}`}>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className={`inline-flex items-center gap-1 text-[10px] font-mono uppercase px-1.5 py-0.5 rounded ${meta.tone}`}>
                  <Icon size={10} /> {meta.label}
                </span>
                <span className="text-sm font-semibold truncate">{item.employee_name}</span>
              </div>
              <div className="text-xs text-[var(--ink-2)] mt-1">
                {item.title} · {item.detail}
              </div>
              {item.reason && (
                <div className="text-xs text-[var(--ink-3)] mt-0.5 truncate" title={item.reason}>
                  “{item.reason}”
                </div>
              )}
            </div>
            <div className="flex gap-2 shrink-0">
              <button type="button" className="btn-ghost text-xs" disabled={working}
                onClick={() => act(item, false)} data-testid={`approval-reject-${key}`}>
                <X size={12} /> Reject
              </button>
              <button type="button" className="btn-primary text-xs" disabled={working}
                onClick={() => act(item, true)} data-testid={`approval-approve-${key}`}>
                <Check size={12} /> {working ? "Saving…" : "Approve"}
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}
