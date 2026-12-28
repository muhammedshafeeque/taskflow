/**
 * Workspace setup check (AUT-97): settings that, left empty, make a module quietly skip work. Each module
 * registers its own checks in its `setupChecks.ts`; Core only collects them, so a new check needs nothing here
 * beyond listing a new module's file in `loadModuleChecks`.
 */
import { isModuleEnabled, type ModuleId } from '../../shared/constants/moduleAccess';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { getPlatformEnabledModules } from './core.service';

/** missing: something doesn't work until it is set. warning: it works, but probably not as intended. */
export type SetupStatus = 'ok' | 'missing' | 'warning';

export interface SetupResult {
  status: SetupStatus;
  /** What is wrong and what it causes; shown as it is. */
  message?: string;
  /** Page that fixes this result, when it isn't the check's usual one. */
  link?: string;
}

export interface SetupCheck {
  /** Unique, e.g. `service.default_sla`. */
  id: string;
  module: ModuleId;
  label: string;
  /** Page that fixes it; null when it is set outside the app. */
  link: string | null;
  /** Any of these lets someone fix it, so only they see the check. */
  permissions: readonly string[];
  run(orgId: string): Promise<SetupResult>;
}

export interface SetupItem {
  id: string;
  module: ModuleId;
  label: string;
  status: SetupStatus;
  message: string | null;
  link: string | null;
}

const checks = new Map<string, SetupCheck>();

export function registerSetupCheck(check: SetupCheck): void {
  checks.set(check.id, check);
}
export function unregisterSetupCheck(id: string): void {
  checks.delete(id);
}

let loaded: Promise<unknown> | null = null;
/** Loaded on first use: the modules import Core themselves. */
async function loadModuleChecks() {
  loaded ??= (async () => {
    await import('./setupChecks');
    await import('../service-desk/setupChecks');
    await import('../hrms/setupChecks');
    await import('../approvals/setupChecks');
    await import('../guard/setupChecks');
    await import('../ai/setupChecks');
    await import('../billing/setupChecks');
  })();
  await loaded;
}

/** The checks this person could act on, for the modules that are turned on. */
export async function setupStatus(orgId: string, permissions: string[]): Promise<{ items: SetupItem[]; open: number }> {
  await loadModuleChecks();
  const enabled = await getPlatformEnabledModules(orgId);
  const mine = [...checks.values()].filter((c) => isModuleEnabled(c.module, enabled) && c.permissions.some((p) => userHasPermission(permissions, p)));
  const items = await Promise.all(
    mine.map(async (c): Promise<SetupItem> => {
      let r: SetupResult;
      try {
        r = await c.run(orgId);
      } catch (err) {
        // One broken check must not hide the others, or look like all is well.
        console.error(`[setup] check ${c.id} failed:`, err);
        r = { status: 'warning', message: 'This could not be checked. Try again later.' };
      }
      return { id: c.id, module: c.module, label: c.label, status: r.status, message: r.message ?? null, link: r.link ?? c.link };
    })
  );
  return { items, open: items.filter((i) => i.status !== 'ok').length };
}
