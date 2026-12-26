import mongoose from 'mongoose';
import { Organization } from '../modules/organizations/organization.model';
import { WorkspaceSettings } from '../modules/platformSettings/workspaceSettings.model';
import { PlatformSettings } from '../modules/platformSettings/platformSettings.model';
import { PlatformModuleSettings, PLATFORM_MODULE_SETTINGS_KEY } from '../modules/core/models/platformModuleSettings.model';
import { Currency } from '../modules/core/models/currency.model';

const MARKER = 'workspace-settings-aut191';

/**
 * AUT-191, once: two-factor, the idle timeout, the default role, the module switches and the active currencies used
 * to be one record for the whole server. Every existing workspace gets a copy of today's values, so nothing changes
 * for anyone until a workspace changes its own. Workspaces made later follow the server's defaults.
 */
export async function migrateWorkspaceSettingsIfNeeded(): Promise<{ workspaces: number }> {
  const done = mongoose.connection.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return { workspaces: 0 };
  const [settings, modules, currencies] = await Promise.all([
    PlatformSettings.findOne({ key: 'default' }).lean(),
    PlatformModuleSettings.findOne({ key: PLATFORM_MODULE_SETTINGS_KEY }).lean(),
    Currency.find({}).select('code isActive').lean(),
  ]);
  const enabled = modules?.enabledModules instanceof Map ? Object.fromEntries(modules.enabledModules.entries()) : { ...((modules?.enabledModules as Record<string, boolean> | undefined) ?? {}) };
  const copy = {
    requireTwoFactor: Boolean(settings?.requireTwoFactor),
    sessionIdleHours: settings?.sessionIdleHours ?? 24,
    defaultRoleId: settings?.defaultRoleId ?? null,
    enabledModules: enabled,
    currencies: Object.fromEntries(currencies.map((c) => [c.code, c.isActive !== false])),
  };
  let workspaces = 0;
  for await (const org of Organization.find({}).select('_id').lean().cursor()) {
    const res = await WorkspaceSettings.updateOne({ organizationId: org._id }, { $setOnInsert: { organizationId: org._id, ...copy } }, { upsert: true });
    if (res.upsertedCount) workspaces++;
  }
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), workspaces } }, { upsert: true });
  if (workspaces) console.log(`[migrate] workspace settings: ${workspaces} workspace(s) keep today's two-factor, idle timeout, default role, modules and currencies`);
  return { workspaces };
}
