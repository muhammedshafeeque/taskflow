import { useEffect, useState, useMemo } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { adminSystemApi, usersApi, rolesApi, type User, type UserLicense, type Role, type UpdateUserBody, type AccountRequest, type InviteEmployeeChoice } from '../lib/api';
import { formatDateDDMMYYYY } from '../lib/dateFormat';
import { EditIcon, RolesIcon } from '../components/icons/NavigationIcons';
import { userHasPermission } from '../utils/permissions';
import { TASK_FLOW_PERMISSIONS } from '@shared/constants/permissions';
import { ModuleLoader } from '../components/loaders/ModuleLoader';
import { useLoad } from '../lib/useLoad';
import { grantCodes, permissionsHref } from '../lib/grantPermission';

function getInitials(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase();
}

function formatDate(iso?: string): string {
  if (!iso) return '—';
  return formatDateDDMMYYYY(iso);
}

function getRoleName(u: User): string {
  if (u.roleId && typeof u.roleId === 'object' && 'name' in u.roleId) {
    return (u.roleId as { name: string }).name;
  }
  return (u as { role?: string }).role ?? '—';
}

function getRoleId(u: User): string | null {
  if (u.roleId && typeof u.roleId === 'object' && '_id' in u.roleId) {
    return (u.roleId as { _id: string })._id;
  }
  return null;
}

export default function Users() {
  const { token, user: currentUser, refreshUser } = useAuth();
  const workspaceKey = currentUser?.activeOrganizationId ?? '';
  const [users, setUsers] = useState<User[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [showInvite, setShowInvite] = useState(false);
  const emptyForm = { name: '', email: '', roleId: '', applyRole: false, employeeMode: 'auto' as 'auto' | 'create' | 'none' | 'link', employeeId: '', department: '', designation: '' };
  const [form, setForm] = useState(emptyForm);
  const [inviteNotice, setInviteNotice] = useState<{ tone: 'ok' | 'warn'; lines: string[] } | null>(null);
  const [requests, setRequests] = useState<AccountRequest[]>([]);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [search, setSearch] = useState('');
  const [params] = useSearchParams();
  /** Permissions a setup item sent us here to give someone (AUT-281). */
  const grant = useMemo(() => grantCodes(params.get('grant')), [params]);
  const [roleFilter, setRoleFilter] = useState<string>('');
  const [editUser, setEditUser] = useState<User | null>(null);
  const [editForm, setEditForm] = useState<{ name: string; roleId: string; enabled: boolean; role: 'user' | 'admin' }>({
    name: '',
    roleId: '',
    enabled: true,
    role: 'user',
  });
  const [editError, setEditError] = useState('');
  const [editSubmitting, setEditSubmitting] = useState(false);
  const [license, setLicense] = useState<UserLicense | null>(null);

  const tfPerms = currentUser?.permissions ?? [];
  const canEditUsers = userHasPermission(tfPerms, TASK_FLOW_PERMISSIONS.AUTH.USER.UPDATE);
  const canExplainAccess =
    userHasPermission(tfPerms, TASK_FLOW_PERMISSIONS.AUTH.USER.READ) &&
    (userHasPermission(tfPerms, TASK_FLOW_PERMISSIONS.AUTH.ROLE.READ) || userHasPermission(tfPerms, TASK_FLOW_PERMISSIONS.AUTH.ROLE.MANAGE_ALL));
  const canInvite = userHasPermission(tfPerms, TASK_FLOW_PERMISSIONS.AUTH.USER.CREATE);
  const canListRoles = userHasPermission(tfPerms, TASK_FLOW_PERMISSIONS.AUTH.ROLE.MANAGE_ALL);
  const canSetAccountType = currentUser?.role === 'admin' && editUser?._id !== currentUser?.id;
  const canViewLicense = userHasPermission(tfPerms, TASK_FLOW_PERMISSIONS.TASKFLOW.LICENSE.VIEW);
  // The server refuses new accounts at the limit too; this only warns before the form is filled in (AUT-83).
  const atLicenseLimit = license != null && license.maxUsers != null && license.userCount >= license.maxUsers;

  function loadLicense() {
    if (!token || !canViewLicense) return;
    void adminSystemApi.getLicense(token).then((res) => res.success && res.data && setLicense(res.data));
  }

  useEffect(loadLicense, [token, workspaceKey, canViewLicense]);

  function loadRequests() {
    if (!token || !canInvite) return;
    void usersApi.accountRequests(token).then((r) => r.success && r.data && setRequests(r.data));
  }

  useEffect(loadRequests, [token, workspaceKey, canInvite]);

  function inviteFor(r: AccountRequest) {
    setError('');
    setForm({ ...emptyForm, name: r.name, email: r.email ?? '', roleId: r.roleId ?? '', employeeMode: 'link', employeeId: r.employeeId });
    setShowInvite(true);
  }

  function loadUsers() {
    if (!token) return;
    usersApi.list(1, 200, token).then((res) => {
      if (res.success && res.data) {
        const d = res.data as { data?: User[] };
        setUsers(d.data ?? []);
      }
    });
  }

  const { loading } = useLoad(!token ? null : `${token}|${workspaceKey}`, async (active) => {
    if (!token) return;
    await usersApi.list(1, 200, token).then((res) => {
      if (!active()) return;
      if (res.success && res.data) {
        const d = res.data as { data?: User[] };
        setUsers(d.data ?? []);
      }
    });
  });

  useEffect(() => {
    // GET /roles needs role management; without it the filter falls back to the roles seen on users.
    if (!token || !canListRoles) return;
    rolesApi.list(token).then((rRes) => {
      if (rRes.success && rRes.data) setRoles(Array.isArray(rRes.data) ? rRes.data : []);
    });
  }, [token, workspaceKey, canListRoles]);

  const roleOptions = useMemo<Array<{ _id: string; name: string }>>(() => {
    if (canListRoles) return roles;
    const seen = new Map<string, string>();
    for (const u of users) {
      const id = getRoleId(u);
      if (id) seen.set(id, getRoleName(u));
    }
    return [...seen].map(([_id, name]) => ({ _id, name }));
  }, [canListRoles, roles, users]);

  const filteredUsers = useMemo(() => {
    let list = users;
    const q = search.trim().toLowerCase();
    if (q) {
      list = list.filter(
        (u) =>
          u.name.toLowerCase().includes(q) ||
          u.email.toLowerCase().includes(q) ||
          getRoleName(u).toLowerCase().includes(q)
      );
    }
    if (roleFilter) {
      list = list.filter((u) => {
        const rn = getRoleName(u);
        const rid = u.roleId && typeof u.roleId === 'object' ? (u.roleId as { _id: string })._id : null;
        return rn === roleFilter || rid === roleFilter;
      });
    }
    return list;
  }, [users, search, roleFilter]);

  async function handleInvite(e: React.FormEvent) {
    e.preventDefault();
    if (!token) return;
    if (!form.roleId.trim()) {
      setError('Please select a role');
      return;
    }
    setSubmitting(true);
    setError('');
    const employee: InviteEmployeeChoice =
      form.employeeMode === 'link'
        ? { mode: 'link', employeeId: form.employeeId }
        : form.employeeMode === 'create'
          ? { mode: 'create', department: form.department.trim() || undefined, designation: form.designation.trim() || undefined }
          : { mode: form.employeeMode };
    const res = await usersApi.invite(
      {
        name: form.name.trim(),
        email: form.email.trim(),
        roleId: form.roleId,
        applyRole: form.applyRole || undefined,
        employee,
      },
      token
    );
    setSubmitting(false);
    if (res.success) {
      setShowInvite(false);
      setForm(emptyForm);
      // Say what happened: the role (an existing account keeps its own unless asked) and the HR record.
      const lines: string[] = [res.inviteKind === 'workspace_join' ? `${form.name.trim()} already had an account and was added to this workspace.` : `Invite sent to ${form.email.trim()}.`];
      if (res.role?.message) lines.push(res.role.message);
      const emp = res.employee;
      if (emp?.status === 'linked' || emp?.status === 'already_linked') lines.push('Linked to their employee record in HR.');
      else if (emp?.status === 'created') lines.push('Employee record created in HR and linked.');
      else if (emp?.message) lines.push(emp.message);
      setInviteNotice({ tone: res.role?.applied === false || emp?.status === 'failed' || emp?.status === 'match_found' ? 'warn' : 'ok', lines });
      loadUsers();
      loadLicense();
      loadRequests();
      // if (token && (userHasPermission(tfPerms, TASK_FLOW_PERMISSIONS.TASKFLOW.LICENSE.VIEW) || currentUser?.role === 'admin')) {
      //   adminApi.getLicense(token).then((r) => r.success && r.data && setLicense(r.data));
      // }
    } else {
      setError((res as { message?: string }).message ?? 'Invite failed');
    }
  }

  function openEditModal(u: User) {
    setEditUser(u);
    setEditForm({
      name: u.name,
      roleId: getRoleId(u) ?? '',
      enabled: u.enabled !== false,
      role: u.role === 'admin' ? 'admin' : 'user',
    });
    setEditError('');
  }

  async function handleEditSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!token || !editUser) return;
    if (!editForm.roleId.trim()) {
      setEditError('Please select a role');
      return;
    }
    setEditSubmitting(true);
    setEditError('');
    const body: UpdateUserBody = {
      name: editForm.name.trim(),
      roleId: editForm.roleId || null,
      enabled: editForm.enabled,
    };
    if (canSetAccountType && editForm.role !== (editUser.role === 'admin' ? 'admin' : 'user')) body.role = editForm.role;
    if (!editForm.enabled && editUser.enabled !== false && window.confirm(`Also end ${editUser.name}'s open bookings in Resources? Past days are kept.`)) body.endBookings = true;
    const res = await usersApi.update(editUser._id, body, token);
    setEditSubmitting(false);
    if (res.success) {
      if (currentUser?.id === editUser._id) {
        await refreshUser();
      }
      setEditUser(null);
      loadUsers();
    } else {
      setEditError((res as { message?: string }).message ?? 'Update failed');
    }
  }

  async function handleToggleEnabled(u: User, enabled: boolean) {
    if (!token || !canEditUsers) return;
    if (u._id === currentUser?.id) return; // cannot disable self
    // Disabling can also end their open bookings, so they stop counting in Resources (AUT-378).
    const endBookings = !enabled && window.confirm(`Also end ${u.name}'s open bookings in Resources? Past days are kept.`);
    setEditSubmitting(true);
    const res = await usersApi.update(u._id, { enabled, ...(endBookings ? { endBookings: true } : {}) }, token);
    setEditSubmitting(false);
    if (res.success) loadUsers();
  }

  if (loading) {
    return <ModuleLoader label="Loading users…" />;
  }

  return (
    <div className="w-full p-6 lg:p-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-[color:var(--text-primary)]">Users</h1>
          <p className="text-sm text-[color:var(--text-muted)] mt-1">
            Manage team members. Invite users and assign roles.
          </p>
          {grant.length > 0 && (
            <div role="note" className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-[color:var(--text-primary)]">
              <p>
                To add a reviewer, give {grant.length === 1 ? 'this permission' : 'these permissions'} to another person:{' '}
                {grant.map((c, i) => (
                  <span key={c}>
                    {i > 0 && ', '}
                    <code className="rounded bg-[color:var(--bg-page)] px-1 text-[12px]">{c}</code>
                  </span>
                ))}
                .
              </p>
              <p className="mt-1 text-[color:var(--text-muted)]">
                {canEditUsers
                  ? 'Open Manage permissions for that person: the list opens filtered to it. To give it to everyone in a role, add it to the role in '
                  : 'You can’t change people’s permissions. Ask someone who manages users to grant it, or to add it to a role in '}
                <Link to="/roles" className="text-[color:var(--accent)] hover:underline">
                  Roles
                </Link>
                .
              </p>
            </div>
          )}
        </div>
        <div className="flex items-center gap-3 shrink-0">
          {license?.workspace && (
            <span className="text-sm text-[color:var(--text-muted)]" title="People in this workspace, counting pending invitations">
              {license.workspace.used}{license.workspace.limit != null ? ` / ${license.workspace.limit}` : ''} in this workspace
            </span>
          )}
          {license != null && license.maxUsers != null && (
            <span className={`text-sm ${atLicenseLimit ? 'text-amber-600 font-medium' : 'text-[color:var(--text-muted)]'}`}>
              {license.userCount} of {license.maxUsers} users{atLicenseLimit ? ' · User limit reached' : ''}
            </span>
          )}
          {canInvite && (
            <button
              type="button"
              onClick={() => {
                setShowInvite(true);
                setError('');
                setForm(emptyForm);
              }}
              disabled={atLicenseLimit}
              title={atLicenseLimit ? 'User limit reached' : undefined}
              className="btn-primary px-4 py-2 rounded-lg text-sm disabled:opacity-50 disabled:cursor-not-allowed"
            >
              Add user
            </button>
          )}
        </div>
      </div>

      {inviteNotice && (
        <div
          role="status"
          className={`flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm ${inviteNotice.tone === 'warn' ? 'border-amber-500/40 bg-amber-500/5' : 'border-emerald-500/40 bg-emerald-500/5'}`}
        >
          <div className="space-y-1">{inviteNotice.lines.map((l, i) => <p key={i}>{l}</p>)}</div>
          <button type="button" className="text-xs text-[color:var(--text-muted)] hover:underline" onClick={() => setInviteNotice(null)}>Dismiss</button>
        </div>
      )}

      {canInvite && requests.length > 0 && (
        <section aria-label="Accounts requested for new hires" className="rounded-xl border border-[color:var(--accent)]/30 bg-[color:var(--accent)]/5 px-4 py-3 space-y-2">
          <p className="text-sm font-semibold">New hires waiting for an account</p>
          <ul className="divide-y divide-[color:var(--border-subtle)]">
            {requests.map((r) => (
              <li key={r.employeeId} className="py-2 flex flex-wrap items-center justify-between gap-2 text-sm">
                <div className="min-w-0">
                  <p className="font-medium">{r.name} <span className="text-[color:var(--text-muted)] font-normal">{r.email}</span></p>
                  <p className="text-[12px] text-[color:var(--text-muted)]">
                    {[r.designation, r.department, r.roleName ? `suggested role ${r.roleName}` : null, r.requestedBy ? `asked by ${r.requestedBy}` : null].filter(Boolean).join(' · ')}
                  </p>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    className="btn-primary px-3 py-1.5 rounded-lg text-xs disabled:opacity-50 disabled:cursor-not-allowed"
                    onClick={() => inviteFor(r)}
                    disabled={atLicenseLimit}
                    title={atLicenseLimit ? 'User limit reached' : undefined}
                  >
                    Create account
                  </button>
                  <button
                    type="button"
                    className="px-3 py-1.5 rounded-lg border border-[color:var(--border-subtle)] text-xs"
                    onClick={async () => {
                      if (!token) return;
                      await usersApi.dismissAccountRequest(r.employeeId, token);
                      loadRequests();
                    }}
                  >
                    Dismiss
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="flex flex-col sm:flex-row gap-3">
        <input
          type="search"
          placeholder="Search by name, email, or role…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="flex-1 min-w-0 px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm text-[color:var(--text-primary)] placeholder-[color:var(--text-muted)] focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40"
        />
        <select
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
          className="px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm text-[color:var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40 min-w-[140px]"
        >
          <option value="">All roles</option>
          {roleOptions.map((r) => (
            <option key={r._id} value={r.name}>
              {r.name}
            </option>
          ))}
        </select>
      </div>

      <div className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] overflow-hidden">
        <table className="w-full text-sm table-fixed">
          <colgroup>
            <col style={{ width: '25%' }} />
            <col style={{ width: '25%' }} />
            <col style={{ width: '15%' }} />
            <col style={{ width: '10%' }} />
            <col style={{ width: '10%' }} />
            <col style={{ width: '8%' }} />
            <col style={{ width: '7%' }} />
          </colgroup>
          <thead>
            <tr className="border-b border-[color:var(--border-subtle)] bg-[color:var(--bg-page)]/50">
              <th className="text-left px-6 py-4 text-sm font-medium text-[color:var(--text-muted)]">User</th>
              <th className="text-left px-6 py-4 text-sm font-medium text-[color:var(--text-muted)]">Email</th>
              <th className="text-left px-6 py-4 text-sm font-medium text-[color:var(--text-muted)]">Role</th>
              <th className="text-left px-6 py-4 text-sm font-medium text-[color:var(--text-muted)]">Projects</th>
              <th className="text-left px-6 py-4 text-sm font-medium text-[color:var(--text-muted)] whitespace-nowrap">Member since</th>
              <th className="text-left px-6 py-4 text-sm font-medium text-[color:var(--text-muted)]">Status</th>
              <th className="text-right px-6 py-4 text-sm font-medium text-[color:var(--text-muted)]">Actions</th>
            </tr>
          </thead>
            <tbody>
              {filteredUsers.map((u) => (
                <tr
                  key={u._id}
                  className="border-b border-[color:var(--border-subtle)]/60 last:border-b-0 hover:bg-[color:var(--bg-page)]/30 transition-colors"
                >
                  <td className="px-6 py-4">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-8 h-8 rounded-full bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] flex items-center justify-center text-xs font-medium text-[color:var(--text-muted)] shrink-0">
                        {getInitials(u.name)}
                      </div>
                      <span className="font-medium text-[color:var(--text-primary)] truncate">{u.name}</span>
                    </div>
                  </td>
                  <td className="px-6 py-4 text-[color:var(--text-muted)]">
                    <span className="block truncate" title={u.email}>{u.email}</span>
                  </td>
                  <td className="px-6 py-4">
                    <span className="px-2 py-0.5 rounded-md bg-[color:var(--bg-page)] text-xs text-[color:var(--text-primary)] whitespace-nowrap">
                      {getRoleName(u)}
                    </span>
                  </td>
                  <td className="px-6 py-4 text-[color:var(--text-muted)] whitespace-nowrap">
                    {typeof u.projectCount === 'number' ? u.projectCount : '—'}
                  </td>
                  <td className="px-6 py-4 text-[color:var(--text-muted)] text-xs whitespace-nowrap">
                    {formatDate(u.createdAt)}
                  </td>
                  <td className="px-6 py-4">
                    {currentUser?.id === u._id ? (
                      <span
                        className={`inline-flex px-2 py-0.5 rounded-md text-xs font-medium ${
                          u.enabled !== false
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : 'bg-red-500/15 text-red-400'
                        }`}
                      >
                        {u.enabled !== false ? 'Enabled' : 'Disabled'}
                      </span>
                    ) : canEditUsers ? (
                      <button
                        type="button"
                        onClick={() => handleToggleEnabled(u, u.enabled === false)}
                        disabled={editSubmitting}
                        className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40 focus:ring-offset-2 focus:ring-offset-[color:var(--bg-elevated)] disabled:cursor-not-allowed disabled:opacity-50 ${
                          u.enabled !== false
                            ? 'bg-emerald-500'
                            : 'bg-[color:var(--border-subtle)]'
                        }`}
                        role="switch"
                        aria-checked={u.enabled !== false}
                        title={u.enabled !== false ? 'Click to disable' : 'Click to enable'}
                      >
                        <span
                          className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition ${
                            u.enabled !== false ? 'translate-x-5' : 'translate-x-0.5'
                          }`}
                        />
                      </button>
                    ) : (
                      <span
                        className={`inline-flex px-2 py-0.5 rounded-md text-xs font-medium ${
                          u.enabled !== false
                            ? 'bg-emerald-500/15 text-emerald-400'
                            : 'bg-red-500/15 text-red-400'
                        }`}
                      >
                        {u.enabled !== false ? 'Enabled' : 'Disabled'}
                      </span>
                    )}
                  </td>
                  <td className="px-6 py-4 text-right">
                    {currentUser?.id === u._id ? (
                      <Link
                        to="/profile"
                        className="text-sm text-[color:var(--accent)] hover:underline"
                      >
                        View profile
                      </Link>
                    ) : canEditUsers ? (
                      <div className="inline-flex items-center gap-1 justify-end">
                        <Link
                          to={permissionsHref(u._id, grant)}
                          className="p-1.5 rounded-lg text-[color:var(--text-muted)] hover:text-[color:var(--accent)] hover:bg-[color:var(--bg-page)] transition-colors"
                          title="Manage permissions"
                          aria-label="Manage permissions"
                        >
                          <RolesIcon className="w-4 h-4" />
                        </Link>
                        <button
                          type="button"
                          onClick={() => openEditModal(u)}
                          disabled={editSubmitting}
                          className="p-1.5 rounded-lg text-[color:var(--text-muted)] hover:text-[color:var(--accent)] hover:bg-[color:var(--bg-page)] transition-colors disabled:opacity-50"
                          title="Edit"
                        >
                          <EditIcon className="w-4 h-4" />
                        </button>
                      </div>
                    ) : canExplainAccess ? (
                      <Link to={`/users/${u._id}/permissions?tab=access`} className="text-sm text-[color:var(--accent)] hover:underline">
                        View access
                      </Link>
                    ) : (
                      <span className="text-xs text-[color:var(--text-muted)]">—</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        {filteredUsers.length === 0 && (
          <div className="px-6 py-12 text-center">
            <p className="text-sm text-[color:var(--text-muted)]">
              {users.length === 0
                ? 'No users yet. Invite team members to get started.'
                : 'No users match your search or filters.'}
            </p>
            {users.length === 0 && canInvite && (
              <button
                type="button"
                onClick={() => {
                  setShowInvite(true);
                  setError('');
                  setForm(emptyForm);
                }}
                className="btn-primary mt-4 px-4 py-2 rounded-lg text-sm"
              >
                Add user
              </button>
            )}
          </div>
        )}
      </div>

      {showInvite && createPortal(
        <div
          className="fixed inset-0 z-50 grid place-items-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in"
          onClick={() => setShowInvite(false)}
        >
          <div
            className="bg-[color:var(--bg-elevated)] border border-[color:var(--border-subtle)] rounded-2xl shadow-xl max-w-md w-full animate-scale-in"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-6 lg:p-8">
              <h2 className="text-lg font-semibold text-[color:var(--text-primary)] mb-2">Invite user</h2>
              <p className="text-sm text-[color:var(--text-muted)] mb-6">
                If this email is not registered yet, they get an email with a link to set their password. If they already have
                an account, they are added to this workspace and notified; no new password is sent, and they keep their own
                role unless you change it below (a role applies in every workspace).
              </p>
              <form onSubmit={handleInvite} className="space-y-4">
                {error && (
                  <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-red-400 text-sm">
                    {error}
                  </div>
                )}
                <div>
                  <label className="block text-sm font-medium text-[color:var(--text-primary)] mb-1.5">Name</label>
                  <input
                    type="text"
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    required
                    className="w-full px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-sm focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40"
                    placeholder="Full name"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-[color:var(--text-primary)] mb-1.5">Email</label>
                  <input
                    type="email"
                    value={form.email}
                    onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
                    required
                    className="w-full px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-sm focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40"
                    placeholder="email@example.com"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-[color:var(--text-primary)] mb-1.5">Role *</label>
                  <select
                    value={form.roleId}
                    onChange={(e) => setForm((f) => ({ ...f, roleId: e.target.value }))}
                    required
                    className="w-full px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-sm focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40"
                  >
                    <option value="">— Select —</option>
                    {roleOptions.map((r) => (
                      <option key={r._id} value={r._id}>
                        {r.name}
                      </option>
                    ))}
                  </select>
                </div>
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" className="mt-0.5" checked={form.applyRole} onChange={(e) => setForm((f) => ({ ...f, applyRole: e.target.checked }))} />
                  <span>
                    If they already have an account, change their role to this one too
                    <span className="block text-[12px] text-[color:var(--text-muted)]">Their role applies in every workspace they belong to.</span>
                  </span>
                </label>
                <div>
                  <label className="block text-sm font-medium text-[color:var(--text-primary)] mb-1.5">Employee record in HR</label>
                  {form.employeeMode === 'link' ? (
                    <p className="text-sm text-[color:var(--text-muted)]">
                      Links to the new hire's employee record.{' '}
                      <button type="button" className="text-[color:var(--accent)] hover:underline" onClick={() => setForm((f) => ({ ...f, employeeMode: 'auto', employeeId: '' }))}>Change</button>
                    </p>
                  ) : (
                    <select
                      value={form.employeeMode}
                      onChange={(e) => setForm((f) => ({ ...f, employeeMode: e.target.value as typeof f.employeeMode }))}
                      className="w-full px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-sm focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40"
                    >
                      <option value="auto">Link the employee with this email, if there is one</option>
                      <option value="create">Create an employee record for them</option>
                      <option value="none">Don't connect to HR</option>
                    </select>
                  )}
                  {form.employeeMode === 'create' && (
                    <div className="grid grid-cols-2 gap-2 mt-2">
                      <input value={form.department} onChange={(e) => setForm((f) => ({ ...f, department: e.target.value }))} placeholder="Department" aria-label="Department" className="px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm" />
                      <input value={form.designation} onChange={(e) => setForm((f) => ({ ...f, designation: e.target.value }))} placeholder="Designation" aria-label="Designation" className="px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-sm" />
                    </div>
                  )}
                </div>
                <div className="flex gap-3 pt-2">
                  <button
                    type="submit"
                    disabled={submitting}
                    className="btn-primary px-4 py-2 rounded-lg text-sm disabled:opacity-50"
                  >
                    {submitting ? 'Sending invite…' : 'Invite'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowInvite(false)}
                    className="px-4 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm text-[color:var(--text-muted)] hover:bg-[color:var(--bg-page)]"
                  >
                    Cancel
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>,
        document.body
      )}

      {editUser && createPortal(
        <div
          className="fixed inset-0 z-50 grid place-items-center p-4 bg-black/60 backdrop-blur-sm animate-fade-in"
          onClick={() => !editSubmitting && setEditUser(null)}
        >
          <div
            className="bg-[color:var(--bg-elevated)] border border-[color:var(--border-subtle)] rounded-2xl shadow-xl w-full max-w-lg flex flex-col max-h-[90vh] animate-scale-in"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-6 pt-6 pb-0 shrink-0">
              <h2 className="text-lg font-semibold text-[color:var(--text-primary)]">Edit user</h2>
              <p className="text-sm text-[color:var(--text-muted)] mt-0.5">{editUser.email}</p>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-5">
              <form id="edit-details-form" onSubmit={handleEditSubmit} className="space-y-4">
                {editError && (
                  <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-red-400 text-sm">
                    {editError}
                  </div>
                )}
                <div>
                  <label className="block text-sm font-medium text-[color:var(--text-primary)] mb-1.5">Name</label>
                  <input
                    type="text"
                    value={editForm.name}
                    onChange={(e) => setEditForm((f) => ({ ...f, name: e.target.value }))}
                    required
                    className="w-full px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-sm focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40"
                    placeholder="Full name"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-[color:var(--text-primary)] mb-1.5">Role</label>
                  <select
                    value={editForm.roleId}
                    onChange={(e) => setEditForm((f) => ({ ...f, roleId: e.target.value }))}
                    required
                    className="w-full px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-sm focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40"
                  >
                    <option value="">— Select —</option>
                    {roleOptions.map((r) => (
                      <option key={r._id} value={r._id}>{r.name}</option>
                    ))}
                  </select>
                </div>
                {canSetAccountType && (
                  <div>
                    <label htmlFor="edit-account-type" className="block text-sm font-medium text-[color:var(--text-primary)] mb-1.5">
                      Account type
                    </label>
                    <select
                      id="edit-account-type"
                      value={editForm.role}
                      onChange={(e) => setEditForm((f) => ({ ...f, role: e.target.value as 'user' | 'admin' }))}
                      className="w-full px-3 py-2 rounded-lg bg-[color:var(--bg-page)] border border-[color:var(--border-subtle)] text-[color:var(--text-primary)] text-sm focus:outline-none focus:ring-2 focus:ring-[color:var(--accent)]/40"
                    >
                      <option value="user">Standard: only what their role allows</option>
                      <option value="admin">Administrator: full access to everything, including payroll</option>
                    </select>
                  </div>
                )}
                {editUser._id !== currentUser?.id && (
                  <div className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      id="edit-enabled"
                      checked={editForm.enabled}
                      onChange={(e) => setEditForm((f) => ({ ...f, enabled: e.target.checked }))}
                      className="w-4 h-4 rounded border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] text-[color:var(--accent)] focus:ring-[color:var(--accent)]/40"
                    />
                    <label htmlFor="edit-enabled" className="text-sm text-[color:var(--text-primary)]">
                      User enabled (disabled users cannot log in)
                    </label>
                  </div>
                )}
                <p className="text-xs text-[color:var(--text-muted)]">
                  To override role permissions,{' '}
                  <Link
                    to={permissionsHref(editUser._id, grant)}
                    className="text-[color:var(--accent)] hover:underline"
                    onClick={() => setEditUser(null)}
                  >
                    open the permissions page
                  </Link>
                  .
                </p>
              </form>
            </div>

            <div className="px-6 pb-6 pt-4 border-t border-[color:var(--border-subtle)] shrink-0 flex gap-3">
              <button
                type="submit"
                form="edit-details-form"
                disabled={editSubmitting}
                className="btn-primary px-4 py-2 rounded-lg text-sm disabled:opacity-50"
              >
                {editSubmitting ? 'Saving…' : 'Save'}
              </button>
              <button
                type="button"
                onClick={() => !editSubmitting && setEditUser(null)}
                disabled={editSubmitting}
                className="px-4 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm text-[color:var(--text-muted)] hover:bg-[color:var(--bg-page)] disabled:opacity-50"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
