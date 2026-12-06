import type { PermissionItem } from '../lib/api';

export function titleCase(s: string): string {
  return s
    .split(/[_-]/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ');
}

/** Resource path under a module, e.g. taskflow.accounts.invoice.list → Invoice */
export function permissionResourceLabel(code: string): string {
  const parts = code.split('.');
  if (parts.length < 2) return code;
  const resourceParts = parts.slice(0, -1).filter((p) => p !== 'taskflow');
  if (resourceParts.length === 0) return 'General';
  const withoutModule =
    resourceParts.length > 1 ? resourceParts.slice(1) : resourceParts;
  return withoutModule.map(titleCase).join(' · ') || 'General';
}

export function permissionActionLabel(perm: PermissionItem): string {
  const parts = perm.code.split('.');
  const action = parts[parts.length - 1] ?? '';
  const actionLabels: Record<string, string> = {
    create: 'Create',
    read: 'Read',
    update: 'Update',
    delete: 'Delete',
    list: 'List',
    manage: 'Manage',
    view: 'View',
  };
  return actionLabels[action] ?? (titleCase(action) || perm.label);
}

export type PermissionModuleGroup = {
  module: string;
  resources: { resource: string; perms: PermissionItem[] }[];
};

export function groupPermissionsByModule(
  permissions: PermissionItem[]
): PermissionModuleGroup[] {
  const map = new Map<string, Map<string, PermissionItem[]>>();
  for (const p of permissions) {
    const module = p.group ?? 'Other';
    const resource = permissionResourceLabel(p.code);
    if (!map.has(module)) map.set(module, new Map());
    const resources = map.get(module)!;
    const list = resources.get(resource) ?? [];
    list.push(p);
    resources.set(resource, list);
  }
  return [...map.entries()]
    .map(([module, resources]) => ({
      module,
      resources: [...resources.entries()]
        .map(([resource, perms]) => ({
          resource,
          perms: [...perms].sort((a, b) => a.code.localeCompare(b.code)),
        }))
        .sort((a, b) => a.resource.localeCompare(b.resource)),
    }))
    .sort((a, b) => a.module.localeCompare(b.module));
}
