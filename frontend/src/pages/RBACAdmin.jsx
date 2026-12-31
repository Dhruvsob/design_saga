import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import api from "../lib/api";
import { useAuth } from "../context/AuthContext";
import PageHero from "../components/PageHero";
import { formatDate } from "../lib/format";
import { formatDetail as fmtErr } from "../lib/errors";
import {
  ShieldCheck, CaretDown, Info, UserPlus, Key, Check, X, Warning,
  LockKeyOpen, FloppyDisk, ArrowCounterClockwise, Sliders, Copy, LinkSimple, Trash, DeviceMobile,
} from "@phosphor-icons/react";
import { confirmAction } from "../lib/confirm";
import useUnsavedWarning from "../lib/useUnsavedWarning";

const ROLE_DESCRIPTIONS = {
  Admin:          "Full system access. Can manage users and settings.",
  Director:       "All operational access + finance. Cannot manage RBAC.",
  ProjectManager: "Owns projects, tasks, leads. Reads finance.",
  Designer:       "Reads projects, owns tasks + files + quotation drafts.",
  Accountant:     "Owns invoices & finance. Read-only projects/leads.",
  HR:             "Reads users, updates non-role fields, dashboard.",
  Employee:       "Reads projects/tasks/clients. Updates own tasks.",
  Client:         "No studio panel access (portal-only via share link).",
};

export default function RBACAdmin() {
  const { user: me, refresh, isSuperAdmin } = useAuth();
  const [users, setUsers] = useState([]);
  const [pending, setPending] = useState([]);
  const [roles, setRoles] = useState([]);
  const [catalog, setCatalog] = useState({ modules: [] });
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState(null);
  const [error, setError] = useState("");
  const [expandedRole, setExpandedRole] = useState(null);
  const [showCreate, setShowCreate] = useState(false);
  const [showReset, setShowReset] = useState(null);   // user_id being reset

  const load = async () => {
    try {
      const [u, r, p] = await Promise.all([
        api.get("/rbac/users"),
        api.get("/rbac/roles"),
        api.get("/rbac/pending").catch(() => ({ data: [] })),
      ]);
      setUsers(u.data);
      setRoles(r.data.roles);
      setCatalog(r.data.catalog || { modules: [] });
      setPending(p.data);
      setError("");
    } catch (e) {
      setError(fmtErr(e?.response?.data?.detail, "Failed to load"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const changeRole = async (userId, newRole) => {
    setSavingId(userId);
    setError("");
    try {
      await api.patch(`/rbac/users/${userId}/role`, { role: newRole });
      await load();
      if (userId === me?.user_id) await refresh();
    } catch (e) {
      setError(fmtErr(e?.response?.data?.detail, "Failed to change role"));
    } finally { setSavingId(null); }
  };

  const decidePending = async (userId, decision, role) => {
    setSavingId(userId);
    try {
      await api.post(`/rbac/users/${userId}/approve`, { decision, role });
      await load();
    } catch (e) {
      setError(fmtErr(e?.response?.data?.detail, "Failed"));
    } finally { setSavingId(null); }
  };

  const deleteUser = async (u) => {
    const ok = await confirmAction(
      `Delete ${u.name || u.email} permanently? Their login is removed and cannot be restored. `
      + "The audit trail and any employee, attendance and payroll history stay for your records.");
    if (!ok) return;
    setSavingId(u.user_id);
    try {
      await api.delete(`/rbac/users/${u.user_id}`);
      toast.success(`${u.name || u.email} deleted`);
      await load();
    } catch (e) {
      toast.error(fmtErr(e?.response?.data?.detail, "Could not delete"));
    } finally { setSavingId(null); }
  };

  const unlockUser = async (userId) => {
    setSavingId(userId);
    try {
      await api.post(`/rbac/users/${userId}/unlock`);
      toast.success("Login unlocked — the user can sign in now");
      await load();
    } catch (e) {
      toast.error(fmtErr(e?.response?.data?.detail, "Failed to unlock"));
    } finally { setSavingId(null); }
  };

  // For someone who lost their phone and recovery codes (2026-12-04).
  const resetTwoStep = async (u) => {
    const who = u.name || u.email;
    const ok = await confirmAction(
      `Reset two-step sign-in for ${who}? They are signed out everywhere and can sign in with just `
      + "their password until they set it up again. Only do this when you are sure it is really them asking.");
    if (!ok) return;
    setSavingId(u.user_id);
    try {
      await api.post(`/rbac/users/${u.user_id}/two-factor/reset`);
      toast.success(`Two-step sign-in reset for ${who}`);
      await load();
    } catch (e) {
      toast.error(fmtErr(e?.response?.data?.detail, "Could not reset two-step sign-in"));
    } finally { setSavingId(null); }
  };

  if (loading) {
    return (
      <div className="space-y-4">
        <div className="skeleton h-16 w-72"></div>
        <div className="skeleton h-64 w-full"></div>
      </div>
    );
  }

  return (
    <div className="space-y-8" data-testid="rbac-page">
      <PageHero
        eyebrow="ADMIN / TEAM & ROLES"
        title="Team & roles"
        kicker="Role-based access control. Admin-only zone."
        count={users.length}
      >
        <Link to="/employees" className="btn-ghost" data-testid="employees-cross-link">
          Employees Directory
        </Link>
        <Link to="/settings/company" className="btn-ghost" data-testid="master-data-link">
          <Sliders size={14} /> Dropdown lists (Master Data)
        </Link>
        <button onClick={() => setShowCreate(!showCreate)} className="btn-primary" data-testid="create-user-btn">
          {showCreate ? "Cancel" : <><UserPlus size={14} /> Create user</>}
        </button>
      </PageHero>

      {error && (
        <div className="border border-[var(--danger)] bg-[var(--danger-soft)] p-4 text-sm text-[var(--danger)] flex items-center gap-2" data-testid="rbac-error">
          <Warning size={16} /> {error}
        </div>
      )}

      {showCreate && <CreateUserForm roles={roles} onDone={() => { setShowCreate(false); load(); }} />}

      {/* Pending approvals */}
      {pending.length > 0 && (
        <div className="card-flat p-0 overflow-hidden border-l-4 border-l-[var(--warning)]" data-testid="pending-section">
          <div className="p-6 pb-4 flex items-center justify-between">
            <div>
              <div className="overline text-[var(--warning)]">PENDING APPROVALS · {pending.length}</div>
              <div className="text-xs text-[var(--ink-2)] mt-1">
                New Google sign-ins waiting for you to grant access.
              </div>
            </div>
          </div>
          <div className="overflow-x-auto"><table className="w-full">
            <thead className="bg-[var(--warning-soft)] border-y border-[#F0DDB8] text-left">
              <tr><Th>Name</Th><Th>Email</Th><Th>Assign role</Th><Th className="text-right">Action</Th></tr>
            </thead>
            <tbody>
              {pending.map((u) => (
                <PendingRow key={u.user_id} u={u} roles={roles} onDecide={decidePending} savingId={savingId} />
              ))}
            </tbody>
          </table></div>
        </div>
      )}

      {/* Users table */}
      <div className="card-flat p-0 overflow-hidden">
        <div className="p-6 pb-4">
          <div className="overline">TEAM MEMBERS · {users.length}</div>
        </div>
        <div className="overflow-x-auto"><table className="w-full" data-testid="rbac-users-table">
          <thead className="bg-[var(--surface-2)] border-y border-[var(--line)]">
            <tr className="text-left">
              <Th>Name</Th><Th>Employee ID</Th><Th>Email</Th><Th>Role</Th>
              <Th>Status</Th><Th>Joined</Th><Th className="text-right">Actions</Th>
            </tr>
          </thead>
          <tbody>
            {users.map((u) => {
              const isMe = u.user_id === me?.user_id;
              const isSaving = savingId === u.user_id;
              return (
                <tr key={u.user_id} className="row-hover border-b border-[var(--line-soft)]">
                  <Td>
                    <div className="flex items-center gap-3">
                      {u.picture ? (
                        <img src={u.picture} alt="" className="w-8 h-8 object-cover ring-1 ring-[var(--line)] rounded-full" />
                      ) : (
                        <div className="w-8 h-8 bg-[var(--ink)] text-white flex items-center justify-center font-display font-bold text-xs rounded-full">
                          {(u.name || "?").slice(0, 1).toUpperCase()}
                        </div>
                      )}
                      <div className="min-w-0">
                        <div className="font-semibold text-sm truncate flex items-center gap-2">
                          {u.name || "—"}
                          {isMe && <span className="overline text-[10px] accent-blue">YOU</span>}
                        </div>
                      </div>
                    </div>
                  </Td>
                  <Td className="font-mono text-xs">{u.employee_id || "—"}</Td>
                  <Td className="font-mono text-xs">{u.email}</Td>
                  <Td>
                    <select aria-label="Role"
                      className="input-flat" style={{ padding: "6px 8px", width: 180 }}
                      value={u.role} disabled={isSaving}
                      onChange={(e) => changeRole(u.user_id, e.target.value)}
                      data-testid={`role-select-${u.user_id}`}
                    >
                      {roles.map((r) => <option key={r.name} value={r.name}>{r.name}</option>)}
                    </select>
                  </Td>
                  <Td>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <StatusPill status={u.approval_status || "approved"} active={u.is_active !== false} />
                      {u.is_locked && (
                        <span className="text-[10px] font-mono uppercase px-2 py-0.5 bg-[var(--warning-soft)] text-[var(--warning)]" data-testid={`locked-${u.user_id}`}>locked</span>
                      )}
                      {u.two_factor_enabled && (
                        <span className="text-[10px] font-mono uppercase whitespace-nowrap px-2 py-0.5 bg-[var(--success-soft)] text-[var(--success)]"
                              title="Signs in with a password and a code from an authenticator app"
                              data-testid={`two-step-${u.user_id}`}>2-step on</span>
                      )}
                    </div>
                  </Td>
                  <Td className="font-mono text-xs">{formatDate(u.created_at)}</Td>
                  <Td className="text-right">
                    {(u.role === "SuperAdmin" || u.is_super_admin) && !isSuperAdmin ? (
                      <span className="text-[10px] font-mono uppercase tracking-widest text-[var(--ink-3)]"
                            title="Platform accounts are managed by platform staff">Platform account</span>
                    ) : (
                    <div className="flex items-center justify-end gap-1">
                      <button
                        onClick={() => unlockUser(u.user_id)}
                        disabled={isSaving}
                        className={`btn-ghost text-xs ${u.is_locked ? "text-[var(--warning)]" : ""}`}
                        data-testid={`unlock-${u.user_id}`}
                        title="Clear login lockout"
                      ><LockKeyOpen size={12} /> Unlock</button>
                      <button
                        onClick={() => setShowReset(u.user_id)}
                        className="btn-ghost text-xs" data-testid={`reset-pwd-${u.user_id}`}
                      ><Key size={12} /> Reset password</button>
                      {u.two_factor_enabled && !isMe && (
                        <button onClick={() => resetTwoStep(u)} disabled={isSaving}
                          className="btn-ghost text-xs" data-testid={`reset-two-step-${u.user_id}`}
                          title="For someone who lost their phone and recovery codes"><DeviceMobile size={12} /> Reset 2-step</button>
                      )}
                      {(u.is_active === false || u.approval_status === "rejected") && u.user_id !== me?.user_id && (
                        <button onClick={() => deleteUser(u)} disabled={isSaving}
                          className="btn-ghost text-xs text-[var(--danger)]" data-testid={`delete-user-${u.user_id}`}
                          title="Delete this deactivated user"><Trash size={12} /> Delete</button>
                      )}
                    </div>
                    )}
                  </Td>
                </tr>
              );
            })}
            {users.length === 0 && (
              <tr><td colSpan={7} className="p-8 text-center text-[var(--ink-2)]">No users yet.</td></tr>
            )}
          </tbody>
        </table></div>
      </div>

      {showReset && (
        <ResetPasswordModal
          userId={showReset}
          user={users.find((u) => u.user_id === showReset)}
          onClose={() => setShowReset(null)}
        />
      )}

      {/* Roles & permissions — EDITABLE matrix */}
      <div className="card-flat" data-testid="permission-matrix">
        <div className="flex items-center justify-between mb-2">
          <div>
            <div className="overline">ROLES &amp; PERMISSIONS</div>
            <div className="text-xs text-[var(--ink-2)] mt-1">
              Choose exactly what each role can View, Create, Edit or Delete. Changes apply to your studio only.
            </div>
          </div>
          <span className="overline">{roles.length} ROLES</span>
        </div>
        <div className="border border-[var(--line)] divide-y divide-[var(--line-soft)]">
          {roles.map((r) => {
            const isOpen = expandedRole === r.name;
            return (
              <div key={r.name}>
                <button
                  onClick={() => setExpandedRole(isOpen ? null : r.name)}
                  className="w-full text-left p-4 hover:bg-[var(--surface-2)] transition flex items-center justify-between"
                  data-testid={`role-row-${r.name}`}
                >
                  <div className="flex items-center gap-4 min-w-0">
                    <div className="font-display font-bold tracking-tight text-lg w-40 flex-shrink-0">{r.name}</div>
                    <div className="text-sm text-[var(--ink-2)] truncate">{ROLE_DESCRIPTIONS[r.name] || "—"}</div>
                  </div>
                  <div className="flex items-center gap-3 flex-shrink-0">
                    {r.customized && (
                      <span className="text-[10px] font-mono uppercase px-2 py-0.5 bg-[#EAF1FF] text-[#2B5FB4]">customized</span>
                    )}
                    {!r.editable && (
                      <span className="text-[10px] font-mono uppercase px-2 py-0.5 bg-[var(--hover)] text-[#5F5A4B]">locked</span>
                    )}
                    <span className="font-mono text-xs tabular-nums text-[var(--ink-2)]">{r.permissions.length} grants</span>
                    <CaretDown size={14} className={`transition-transform ${isOpen ? "rotate-180" : ""}`} />
                  </div>
                </button>
                {isOpen && (
                  <div className="px-4 pb-4 pt-1 fade-up">
                    <RolePermissionEditor role={r} catalog={catalog} onSaved={load} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/* ---------- Editable permission matrix for one role ---------- */
const ACTION_COLS = [
  { key: "read", label: "View" },
  { key: "create", label: "Create" },
  { key: "update", label: "Edit" },
  { key: "delete", label: "Delete" },
  { key: "approve", label: "Approve" },
  { key: "use", label: "Use" },
];

function RolePermissionEditor({ role, catalog, onSaved }) {
  const [sel, setSel] = useState(() => new Set(role.permissions || []));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const modules = catalog?.modules || [];
  useUnsavedWarning(dirty);

  const has = (mod, action) => sel.has(`${mod.key}.*`) || sel.has(`${mod.key}.${action}`);
  const allOn = (mod) => sel.has(`${mod.key}.*`) || mod.actions.every((a) => sel.has(`${mod.key}.${a}`));

  const toggle = (mod, action) => {
    const next = new Set(sel);
    if (next.has(`${mod.key}.*`)) {
      next.delete(`${mod.key}.*`);
      mod.actions.forEach((a) => next.add(`${mod.key}.${a}`));
    }
    const key = `${mod.key}.${action}`;
    if (next.has(key)) next.delete(key); else next.add(key);
    setSel(next);
    setDirty(true);
  };

  const toggleAll = (mod) => {
    const next = new Set(sel);
    const on = allOn(mod);
    next.delete(`${mod.key}.*`);
    mod.actions.forEach((a) => next.delete(`${mod.key}.${a}`));
    if (!on) mod.actions.forEach((a) => next.add(`${mod.key}.${a}`));
    setSel(next);
    setDirty(true);
  };

  const buildPayload = () => {
    const out = [];
    for (const mod of modules) {
      const everyOn = mod.actions.every((a) => sel.has(`${mod.key}.*`) || sel.has(`${mod.key}.${a}`));
      if (everyOn && mod.actions.length > 0) out.push(`${mod.key}.*`);
      else mod.actions.forEach((a) => { if (sel.has(`${mod.key}.${a}`)) out.push(`${mod.key}.${a}`); });
    }
    return out;
  };

  const save = async () => {
    setBusy(true);
    try {
      await api.put(`/rbac/roles/${role.name}/permissions`, { permissions: buildPayload() });
      setDirty(false);
      toast.success(`${role.name} permissions updated`);
      onSaved && onSaved();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not save");
    } finally { setBusy(false); }
  };

  const reset = async () => {
    setBusy(true);
    try {
      await api.post(`/rbac/roles/${role.name}/reset-permissions`);
      setDirty(false);
      toast.success(`${role.name} reset to default`);
      onSaved && onSaved();
    } catch (e) {
      toast.error(e?.response?.data?.detail || "Could not reset");
    } finally { setBusy(false); }
  };

  if (!role.editable) {
    return (
      <div className="text-sm text-[var(--ink-2)] flex items-center gap-2">
        <ShieldCheck size={16} className="text-[var(--accent-strong)]" />
        This role has full, fixed access and cannot be edited.
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid={`perm-editor-${role.name}`}>
      <div className="overflow-x-auto border border-[var(--line)] rounded-md">
        <table className="w-full text-sm">
          <thead className="bg-[var(--surface-2)] text-[10px] font-mono uppercase tracking-wider text-[var(--ink-2)]">
            <tr>
              <th className="p-3 text-left">Module</th>
              {ACTION_COLS.map((c) => <th key={c.key} className="p-3 text-center w-16">{c.label}</th>)}
              <th className="p-3 text-center w-16">All</th>
            </tr>
          </thead>
          <tbody>
            {modules.map((mod) => (
              <tr key={mod.key} className="border-t border-[var(--line-soft)]">
                <td className="p-3 font-semibold">{mod.label}</td>
                {ACTION_COLS.map((c) => (
                  <td key={c.key} className="p-3 text-center">
                    {mod.actions.includes(c.key) ? (
                      <input
                        type="checkbox"
                        className="w-4 h-4 accent-[var(--accent)] cursor-pointer"
                        checked={has(mod, c.key)}
                        onChange={() => toggle(mod, c.key)}
                        data-testid={`perm-${role.name}-${mod.key}-${c.key}`}
                      />
                    ) : <span className="text-[#DADADA]">·</span>}
                  </td>
                ))}
                <td className="p-3 text-center">
                  <input
                    type="checkbox"
                    className="w-4 h-4 accent-[var(--ink)] cursor-pointer"
                    checked={allOn(mod)}
                    onChange={() => toggleAll(mod)}
                    data-testid={`perm-${role.name}-${mod.key}-all`}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="flex items-center justify-end gap-2">
        {dirty && <span className="mr-auto text-xs font-mono text-[var(--warning)]" data-testid={`perm-dirty-${role.name}`}>Unsaved changes</span>}
        <button onClick={reset} disabled={busy} className="btn-ghost text-sm" data-testid={`perm-reset-${role.name}`}>
          <ArrowCounterClockwise size={14} /> Reset to default
        </button>
        <button onClick={save} disabled={busy} className="btn-primary text-sm" data-testid={`perm-save-${role.name}`}>
          <FloppyDisk size={14} /> {busy ? "Saving…" : "Save permissions"}
        </button>
      </div>
    </div>
  );
}

/* ---------- Pending row (row-local role picker) ---------- */
function PendingRow({ u, roles, onDecide, savingId }) {
  const [role, setRole] = useState("Employee");
  const isSaving = savingId === u.user_id;
  return (
    <tr className="border-b border-[#F0DDB8]" data-testid={`pending-row-${u.user_id}`}>
      <Td>
        <div className="flex items-center gap-3">
          {u.picture ? (
            <img src={u.picture} alt="" className="w-8 h-8 object-cover ring-1 ring-[var(--line)] rounded-full" />
          ) : (
            <div className="w-8 h-8 bg-[var(--ink)] text-white flex items-center justify-center font-display font-bold text-xs rounded-full">
              {(u.name || "?").slice(0, 1).toUpperCase()}
            </div>
          )}
          <div className="font-semibold text-sm">{u.name || "—"}</div>
        </div>
      </Td>
      <Td className="font-mono text-xs">{u.email}</Td>
      <Td>
        <select aria-label="Role" className="input-flat" style={{ padding: "6px 8px", width: 180 }}
          value={role} onChange={(e) => setRole(e.target.value)}>
          {roles.map((r) => <option key={r.name} value={r.name}>{r.name}</option>)}
        </select>
      </Td>
      <Td className="text-right">
        <div className="flex items-center justify-end gap-2">
          <button
            disabled={isSaving} onClick={() => onDecide(u.user_id, "reject")}
            className="btn-ghost text-xs" data-testid={`reject-${u.user_id}`}
          ><X size={11} /> Reject</button>
          <button
            disabled={isSaving} onClick={() => onDecide(u.user_id, "approve", role)}
            className="btn-primary bg-[var(--success)] text-xs" data-testid={`approve-${u.user_id}`}
          ><Check size={11} /> Approve</button>
        </div>
      </Td>
    </tr>
  );
}

/* ---------- Status pill ---------- */
function StatusPill({ status, active }) {
  if (!active || status === "rejected") return (
    <span className="text-[10px] font-mono uppercase px-2 py-0.5 bg-[var(--danger-soft)] text-[var(--danger)]">deactivated</span>
  );
  if (status === "pending") return (
    <span className="text-[10px] font-mono uppercase px-2 py-0.5 bg-[var(--warning-soft)] text-[var(--warning)]">pending</span>
  );
  return (
    <span className="text-[10px] font-mono uppercase whitespace-nowrap px-2 py-0.5 bg-[var(--success-soft)] text-[var(--success)]">approved</span>
  );
}

/* ---------- Create-user form ---------- */
function CreateUserForm({ roles, onDone }) {
  const [f, setF] = useState({
    email: "", password: "", name: "", role: "Employee", phone: "", approve_immediately: true,
  });
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault(); setErr(""); setBusy(true);
    try {
      await api.post("/auth/register", f);
      onDone();
    } catch (ex) {
      setErr(fmtErr(ex?.response?.data?.detail, "Create failed"));
    } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit} className="card-flat space-y-3" data-testid="create-user-form">
      <div className="overline">CREATE NEW USER</div>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <input required data-testid="cu-name" className="input-flat" placeholder="Full name *"
          value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        <input required type="email" data-testid="cu-email" className="input-flat" placeholder="Email *"
          value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
        <input required data-testid="cu-password" type="password" minLength={8} maxLength={128}
          autoComplete="new-password" pattern="(?=.*[A-Za-z])(?=.*\d).{8,128}"
          title="Use at least 8 characters with at least one letter and one digit"
          className="input-flat" placeholder="Password (letters + digits, min 8) *"
          value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
        <input className="input-flat" placeholder="Phone"
          value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
        <select aria-label="Role" data-testid="cu-role" className="input-flat" value={f.role}
          onChange={(e) => setF({ ...f, role: e.target.value })}>
          {roles.map((r) => <option key={r.name} value={r.name}>{r.name}</option>)}
        </select>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={f.approve_immediately}
            onChange={(e) => setF({ ...f, approve_immediately: e.target.checked })} />
          Approve immediately
        </label>
      </div>
      {err && <div className="border border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)] text-xs px-3 py-2">{err}</div>}
      <button disabled={busy} className="btn-primary" data-testid="cu-submit">
        {busy ? "Creating…" : "Create user"}
      </button>
    </form>
  );
}

/* ---------- Reset-password modal ---------- */
function ResetPasswordModal({ userId, user, onClose }) {
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [link, setLink] = useState("");
  const submit = async (e) => {
    e.preventDefault(); setErr(""); setBusy(true);
    try {
      await api.post(`/auth/reset-password/${userId}`, { new_password: pw });
      onClose();
    } catch (ex) {
      setErr(fmtErr(ex?.response?.data?.detail, "Reset failed"));
    } finally { setBusy(false); }
  };
  const createLink = async () => {
    setErr(""); setBusy(true);
    try {
      const { data } = await api.post(`/auth/reset-link/${userId}`);
      setLink(`${window.location.origin}${data.invite_path}`);
    } catch (ex) {
      setErr(fmtErr(ex?.response?.data?.detail, "Could not create the link"));
    } finally { setBusy(false); }
  };
  const copyLink = async () => {
    try { await navigator.clipboard.writeText(link); toast.success("Link copied"); }
    catch { toast.error("Copy failed. Select the link and copy it manually."); }
  };
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" onClick={onClose}>
      <form onClick={(e) => e.stopPropagation()} onSubmit={submit}
        className="bg-white p-6 max-w-md w-full border border-[var(--line)] rounded-xl space-y-3" data-testid="reset-pwd-modal">
        <div className="overline">RESET PASSWORD</div>
        <div className="font-display font-bold tracking-tight text-2xl">{user?.name || "User"}</div>
        <div className="text-xs text-[var(--ink-2)]">{user?.email} · {user?.employee_id}</div>
        <input required minLength={8} maxLength={128} type="password" autoComplete="new-password"
          pattern="(?=.*[A-Za-z])(?=.*\d).{8,128}"
          title="Use at least 8 characters with at least one letter and one digit"
          data-testid="reset-pwd-input" className="input-flat w-full"
          placeholder="New password (letters + digits, min 8)"
          value={pw} onChange={(e) => setPw(e.target.value)} />
        <p className="text-xs text-[var(--ink-3)]">
          All active sessions will be logged out. An existing app PIN will also be cleared so the user can sign in and set a new one.
        </p>
        {err && <div className="border border-[var(--danger)] bg-[var(--danger-soft)] text-[var(--danger)] text-xs px-3 py-2">{err}</div>}
        <div className="border-t border-[var(--line-soft)] pt-3">
          {link ? (
            <div data-testid="reset-link-panel">
              <div className="text-xs text-[var(--ink-2)] mb-2">Send this one-time link to {user?.name || "the user"}:</div>
              <div className="flex gap-2">
                <input placeholder="One-time link" readOnly value={link} onFocus={(e) => e.target.select()} aria-label="One-time link"
                       className="input-flat flex-1 min-w-0 font-mono text-xs" />
                <button type="button" onClick={copyLink} className="btn-primary text-xs"><Copy size={12} /> Copy</button>
              </div>
              <div className="text-[10px] font-mono uppercase tracking-widest text-[var(--ink-3)] mt-1.5">
                Works once · expires in 72 hours
              </div>
            </div>
          ) : (
            <button type="button" onClick={createLink} disabled={busy || !user?.email}
                    className="btn-ghost text-xs w-full justify-center" data-testid="reset-link-create"
                    title={user?.email ? undefined : "This user has no email address"}>
              <LinkSimple size={12} /> Or create a link so they choose their own password
            </button>
          )}
        </div>
        <div className="flex gap-2 justify-end">
          <button type="button" onClick={onClose} className="btn-ghost">{link ? "Done" : "Cancel"}</button>
          <button disabled={busy} className="btn-primary" data-testid="reset-pwd-submit">
            <Key size={12} /> {busy ? "Resetting…" : "Reset password"}
          </button>
        </div>
      </form>
    </div>
  );
}

const Th = ({ children, className = "" }) => <th className={`px-4 py-3 overline ${className}`}>{children}</th>;
const Td = ({ children, className = "" }) => <td className={`px-4 py-3 text-sm ${className}`}>{children}</td>;
