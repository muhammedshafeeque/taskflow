/**
 * AUT-240: what new records start from in this workspace, loaded once after sign-in from `/core/defaults`. The
 * server keeps the real defaults; this only holds them for the forms. USD is the server's own fallback for a
 * workspace that never set a base currency, so the same is used here until the first load finishes.
 */
export type WorkspaceDefaults = { baseCurrencyCode: string };

const FALLBACK: WorkspaceDefaults = { baseCurrencyCode: 'USD' };
let current: WorkspaceDefaults = { ...FALLBACK };

export function setWorkspaceDefaults(next: Partial<WorkspaceDefaults> | null | undefined) {
  current = { ...FALLBACK, ...Object.fromEntries(Object.entries(next ?? {}).filter(([, v]) => v !== undefined && v !== null && v !== '')) };
}
export const workspaceDefaults = () => current;

/** The workspace's base currency: what a new record's currency starts as when nobody picks one. */
export const baseCurrency = () => current.baseCurrencyCode.toUpperCase();
