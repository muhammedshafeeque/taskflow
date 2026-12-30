import { useMemo, useState } from 'react';
import { Link, Navigate, useParams, useSearchParams } from 'react-router-dom';
import { useAuth } from '../contexts/useAuth';
import { usersApi, permissionsApi, accessApi, type User, type PermissionItem } from '../lib/api';
import { heldWithoutExceptions, type HeldWithoutExceptions } from '../lib/heldPermissions';
import {
  PermissionCatalogCards,
  type PermSource,
} from '../components/PermissionCatalogCards';
import DateInputDDMMYYYY from '../components/DateInputDDMMYYYY';
import { UserAccess } from '../components/UserAccess';
import { permissionToDot, userHasPermission } from '../utils/permissions';
import { TASK_FLOW_PERMISSIONS } from '@shared/constants/permissions';
import { ModuleLoader } from '../components/loaders/ModuleLoader';
import { useLoad } from '../lib/useLoad';

export default function UserPermissions() {
  const { userId } = useParams<{ userId: string }>();
  const { token, user: currentUser } = useAuth();
  const canEditUsers = userHasPermission(
    currentUser?.permissions ?? [],
    TASK_FLOW_PERMISSIONS.AUTH.USER.UPDATE
  );

  const perms = currentUser?.permissions ?? [];
  const AUTH = TASK_FLOW_PERMISSIONS.AUTH;
  const canExplain = userHasPermission(perms, AUTH.USER.READ) && (userHasPermission(perms, AUTH.ROLE.READ) || userHasPermission(perms, AUTH.ROLE.MANAGE_ALL));
  const [params, setParams] = useSearchParams();
  const showAccess = canExplain && (!canEditUsers || params.get('tab') === 'access');

  const isSelf = !!userId && currentUser?.id === userId;

  const [user, setUser] = useState<User | null>(null);
  const [allPermissions, setAllPermissions] = useState<PermissionItem[]>([]);
  const [loadError, setLoadError] = useState('');
  const [permGranted, setPermGranted] = useState<string[]>([]);
  const [permRevoked, setPermRevoked] = useState<string[]>([]);
  const [permSaving, setPermSaving] = useState(false);
  const [permError, setPermError] = useState('');
  const [permSaved, setPermSaved] = useState(false);
  const [reason, setReason] = useState('');
  const [lastDay, setLastDay] = useState('');
  /** What they hold from roles, the roles those build on and access rules, as enforced (AUT-226). Null when it can't be read. */
  const [held, setHeld] = useState<Map<string, HeldWithoutExceptions> | null>(null);
  const [permNote, setPermNote] = useState('');

  const { loading } = useLoad(token && userId ? `${token}|${userId}` : null, async (active) => {
    setLoadError('');
    setHeld(null);
    await Promise.all([
      usersApi.get(userId!, token!),
      permissionsApi.list(token!),
      canExplain ? accessApi.profile(userId!, '', token!) : Promise.resolve(null),
    ]).then(([uRes, pRes, aRes]) => {
      if (!active()) return;
      if (aRes?.success && aRes.data) setHeld(heldWithoutExceptions(aRes.data));
      if (!uRes.success || !uRes.data) {
        setLoadError((uRes as { message?: string }).message ?? 'User not found');
        return;
      }
      const u = uRes.data as User;
      setUser(u);
      setPermGranted(u.permissionOverrides?.granted ?? []);
      setPermRevoked(u.permissionOverrides?.revoked ?? []);
      if (pRes.success && pRes.data) {
        setAllPermissions(Array.isArray(pRes.data) ? pRes.data : []);
      }
    });
  });

  const rolePerms = useMemo(() => {
    if (user?.roleId && typeof user.roleId === 'object' && 'permissions' in user.roleId) {
      return (user.roleId as { permissions?: string[] }).permissions ?? [];
    }
    return [];
  }, [user]);

  const roleName =
    user?.roleId && typeof user.roleId === 'object' && 'name' in user.roleId
      ? (user.roleId as { name: string }).name
      : user?.role ?? '—';

  /**
   * Held without exceptions: from the role, the roles it builds on and access rules, as the server works it out.
   * Only the role's own list is known when the access profile can't be read.
   */
  function inBase(code: string): boolean {
    return held ? held.has(permissionToDot(code)) : rolePerms.includes(code);
  }

  function getEffectiveChecked(code: string): boolean {
    if (permRevoked.includes(code)) return false;
    if (permGranted.includes(code)) return true;
    return inBase(code);
  }

  function getSourceLabel(code: string): string | undefined {
    const entry = held?.get(permissionToDot(code));
    if (!entry) return undefined;
    const lines = entry.labels.join('; ');
    return permRevoked.includes(code) ? `Taken away. Otherwise from: ${lines}` : lines;
  }

  function getPermSource(code: string): PermSource {
    const inRole = inBase(code);
    if (permRevoked.includes(code)) return 'revoked';
    if (permGranted.includes(code)) return 'granted';
    if (inRole) return 'role';
    return 'none';
  }

  function togglePermission(code: string) {
    const inRole = inBase(code);
    const currentlyChecked = getEffectiveChecked(code);
    const entry = held?.get(permissionToDot(code));
    if (currentlyChecked && inRole && entry && !entry.removable && !permGranted.includes(code)) {
      // An exception can't take this one away: it would still be held (AUT-226).
      setPermNote(`This comes with something broader they hold (${entry.labels.join('; ')}). Take that away to remove it.`);
      return;
    }
    setPermNote('');

    if (currentlyChecked) {
      if (inRole) {
        setPermGranted((g) => g.filter((p) => p !== code));
        setPermRevoked((r) => [...r.filter((p) => p !== code), code]);
      } else {
        setPermGranted((g) => g.filter((p) => p !== code));
      }
    } else if (inRole && permRevoked.includes(code)) {
      setPermRevoked((r) => r.filter((p) => p !== code));
    } else {
      setPermRevoked((r) => r.filter((p) => p !== code));
      setPermGranted((g) => [...g.filter((p) => p !== code), code]);
    }
    setPermSaved(false);
  }

  function toggleModuleAll(modulePerms: PermissionItem[]) {
    const codes = modulePerms.map((p) => p.code);
    const allOn = codes.every((c) => getEffectiveChecked(c));

    let nextGranted = [...permGranted];
    let nextRevoked = [...permRevoked];

    for (const code of codes) {
      const inRole = inBase(code);
      // Kept when it can't be taken away by an exception (AUT-226).
      if (allOn && inRole && held?.get(permissionToDot(code))?.removable === false) continue;
      const checked = nextRevoked.includes(code)
        ? false
        : nextGranted.includes(code)
          ? true
          : inRole;

      if (allOn && checked) {
        if (inRole) {
          nextGranted = nextGranted.filter((p) => p !== code);
          if (!nextRevoked.includes(code)) nextRevoked = [...nextRevoked, code];
        } else {
          nextGranted = nextGranted.filter((p) => p !== code);
          nextRevoked = nextRevoked.filter((p) => p !== code);
        }
      } else if (!allOn && !checked) {
        if (inRole) {
          nextRevoked = nextRevoked.filter((p) => p !== code);
        } else {
          nextRevoked = nextRevoked.filter((p) => p !== code);
          if (!nextGranted.includes(code)) nextGranted = [...nextGranted, code];
        }
      }
    }

    setPermGranted(nextGranted);
    setPermRevoked(nextRevoked);
    setPermSaved(false);
  }

  const added =
    permGranted.filter((p) => !user?.permissionOverrides?.granted.includes(p)).length +
    permRevoked.filter((p) => !user?.permissionOverrides?.revoked.includes(p)).length;

  async function handleSave() {
    if (!token || !user) return;
    setPermSaving(true);
    setPermError('');
    setPermSaved(false);
    const res = await usersApi.updatePermissions(
      user._id,
      { granted: permGranted, revoked: permRevoked, ...(added ? { reason: reason.trim(), expiresAt: lastDay || null } : {}) },
      token
    );
    setPermSaving(false);
    if (res.success && res.data) {
      const updated = res.data as User;
      setUser(updated);
      setPermGranted(updated.permissionOverrides?.granted ?? []);
      setPermRevoked(updated.permissionOverrides?.revoked ?? []);
      setPermSaved(true);
      setReason('');
      setLastDay('');
    } else {
      setPermError((res as { message?: string }).message ?? 'Failed to save permissions');
    }
  }

  function handleReset() {
    if (!user) return;
    setPermGranted(user.permissionOverrides?.granted ?? []);
    setPermRevoked(user.permissionOverrides?.revoked ?? []);
    setPermError('');
    setPermSaved(false);
    setReason('');
    setLastDay('');
  }

  if (!canEditUsers && !canExplain) {
    return <Navigate to="/users" replace />;
  }

  if (loading) {
    return <ModuleLoader label="Loading permissions…" />;
  }

  if (loadError || !user) {
    return (
      <div className="p-6 lg:p-8 space-y-4">
        <p className="text-sm text-red-400">{loadError || 'User not found'}</p>
        <Link to="/users" className="text-sm text-[color:var(--accent)] hover:underline">
          Back to users
        </Link>
      </div>
    );
  }

  return (
    <div className="p-6 lg:p-8 w-full space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <Link
            to="/users"
            className="text-xs text-[color:var(--text-muted)] hover:text-[color:var(--accent)]"
          >
            ← Users
          </Link>
          <h1 className="text-xl font-semibold text-[color:var(--text-primary)] mt-1">
            Permissions
          </h1>
          <p className="text-sm text-[color:var(--text-muted)] mt-1">
            {user.name} · {user.email}
            <span className="mx-1.5 text-[color:var(--border-subtle)]">·</span>
            Role: {roleName}
          </p>
          <p className="text-xs text-[color:var(--text-muted)] mt-2">
            {showAccess
              ? 'Everything this person can do, and where each permission comes from.'
              : 'Ticked is what they hold now, from their role, the roles it builds on and access rules. Grant extras or take any of them away.'}
          </p>
        </div>
        <div className={showAccess ? 'hidden' : 'flex flex-wrap gap-2 shrink-0'}>
          <button
            type="button"
            onClick={handleSave}
            disabled={permSaving || isSelf || (added > 0 && !reason.trim())}
            className="btn-primary px-4 py-2 rounded-lg text-sm disabled:opacity-50"
          >
            {permSaving ? 'Saving…' : 'Save permissions'}
          </button>
          <button
            type="button"
            onClick={handleReset}
            disabled={permSaving}
            className="px-4 py-2 rounded-lg border border-[color:var(--border-subtle)] text-sm text-[color:var(--text-muted)] hover:bg-[color:var(--bg-page)] disabled:opacity-50"
          >
            Reset
          </button>
        </div>
      </div>

      {canEditUsers && canExplain && (
        <div role="tablist" className="flex gap-1 border-b border-[color:var(--border-subtle)]">
          {([['edit', 'Permissions'], ['access', 'Access']] as const).map(([key, label]) => {
            const on = (key === 'access') === showAccess;
            return (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={on}
                onClick={() => setParams(key === 'access' ? { tab: 'access' } : {}, { replace: true })}
                className={`-mb-px border-b-2 px-3 py-2 text-sm ${on ? 'border-[color:var(--accent)] font-semibold' : 'border-transparent text-[color:var(--text-muted)]'}`}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}
      {showAccess && <UserAccess key={user._id} userId={user._id} />}

      {!showAccess && isSelf && (
        <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-600 text-sm">
          You can’t change your own permissions. Ask another administrator.
        </div>
      )}
      {permError && (
        <div className="p-3 rounded-lg bg-red-500/10 border border-red-500/30 text-red-400 text-sm">
          {permError}
        </div>
      )}
      {!showAccess && permNote && (
        <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-600 text-sm">
          {permNote}
        </div>
      )}
      {permSaved && !permError && (
        <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-sm">
          Permissions saved.
        </div>
      )}

      {!showAccess && added > 0 && (
        <div className="sticky top-0 z-10 rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-elevated)] p-4">
          <p className="text-sm font-medium">
            {added} new exception{added === 1 ? '' : 's'} for {user.name}
          </p>
          <div className="mt-2 flex flex-col gap-3 sm:flex-row">
            <label className="flex-1 text-xs text-[color:var(--text-muted)]">
              Reason (required)
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={500}
                placeholder="e.g. Covers campaigns while Maya is on leave"
                className="mt-1 w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm text-[color:var(--text-primary)]"
              />
            </label>
            <label className="text-xs text-[color:var(--text-muted)]">
              Last day (empty = no end)
              <DateInputDDMMYYYY
                value={lastDay}
                onChange={setLastDay}
                allowEmpty
                className="mt-1 block w-full rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2 text-sm text-[color:var(--text-primary)]"
              />
            </label>
          </div>
        </div>
      )}
      {!showAccess && (
        <PermissionCatalogCards
          permissions={allPermissions}
          isChecked={getEffectiveChecked}
          onToggle={togglePermission}
          onToggleMany={toggleModuleAll}
          getSource={getPermSource}
          getSourceLabel={held ? getSourceLabel : undefined}
          showLegend
          initialFilter={params.get('filter') ?? ''}
        />
      )}
    </div>
  );
}
