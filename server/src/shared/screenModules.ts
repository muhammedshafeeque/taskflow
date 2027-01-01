import type { ModuleId } from './constants/moduleAccess';

/**
 * Which module an in-app screen belongs to, by the first segment of its path (AUT-383). Screens that belong to
 * no module (profile, settings, approvals) map to null; public and sign-in pages can't be pinned at all.
 * Shared by the server (to check a pinned screen) and the web app.
 */
const SCREEN_MODULES: Record<string, ModuleId | null> = {
  projects: 'pm',
  issues: 'pm',
  timesheet: 'pm',
  reports: 'pm',
  estimates: 'pm',
  workload: 'pm',
  radar: 'pm',
  portfolio: 'pm',
  'defect-metrics': 'pm',
  'performance-report': 'pm',
  'project-templates': 'pm',
  'project-designation-templates': 'pm',
  dashboard: 'pm',
  docs: 'pm',
  resources: 'resources',
  analytics: 'resources',
  crm: 'crm',
  contracts: 'contracts',
  billing: 'billing',
  accounts: 'accounts',
  'cost-usage': 'accounts',
  hrms: 'hrms',
  employees: 'hrms',
  users: 'auth',
  roles: 'auth',
  'audit-logs': 'auth',
  assets: 'assets',
  procurement: 'procurement',
  service: 'service',
  customers: 'portal-admin',
  calendar: 'calendar',
  meetings: 'calendar',
  documents: 'documents',
  monitor: 'monitor',
  inbox: 'inbox',
  core: 'core',
  admin: 'core',
  guard: 'core',
  // Signed-in screens outside any module.
  '': null,
  me: null,
  profile: null,
  'app-settings': null,
  approvals: null,
  ask: null,
  handovers: null,
  executive: null,
};

export const SCREEN_PATH_MAX = 500;

/** Query parameters that can carry a secret; never kept in a pinned path. */
const SECRET_PARAM = /token|secret|password|signature|sig$|^code$|^key$|^ws$|session|auth/i;

export type ScreenPath = { path: string; moduleId: ModuleId | null };

/**
 * A pinnable in-app path, cleaned: one leading slash, no scheme, no `//`, no `/api/`, no hash, no secret
 * parameters. Returns null for anything else, including public and sign-in pages.
 */
export function parseScreenPath(raw: unknown): ScreenPath | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > SCREEN_PATH_MAX) return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, 'https://app.invalid');
  } catch {
    return null;
  }
  if (url.origin !== 'https://app.invalid') return null;
  const pathname = url.pathname.replace(/\/{2,}/g, '/');
  const lower = pathname.toLowerCase();
  if (lower.includes('javascript:') || lower === '/api' || lower.startsWith('/api/')) return null;
  const first = lower.split('/')[1] ?? '';
  if (!(first in SCREEN_MODULES)) return null;
  for (const name of [...url.searchParams.keys()]) if (SECRET_PARAM.test(name)) url.searchParams.delete(name);
  const search = url.searchParams.toString();
  const path = `${pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname}${search ? `?${search}` : ''}`;
  if (path.length > SCREEN_PATH_MAX) return null;
  return { path, moduleId: SCREEN_MODULES[first] ?? null };
}
