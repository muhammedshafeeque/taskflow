import type { AccessProfile, AccessSource } from './api';
import { permissionToDot } from '../utils/permissions';

/** Where someone would hold a permission without their personal exceptions (AUT-226). */
export interface HeldWithoutExceptions {
  /** Their role, a role it builds on, an access rule, an administrator account… one line each. */
  labels: string[];
  /**
   * False when a personal exception can't take it away: it only comes from a broader permission they hold
   * (the server keeps it while that one is held), or everyone with an account has it.
   */
  removable: boolean;
}

function sourceLine(s: AccessSource): string {
  return s.because.length ? `${s.label}, through ${s.because.map((b) => b.label).join(', ')}` : s.label;
}

/**
 * The permissions the person holds from their roles, the roles those build on and the access rules that
 * apply to them, as the server enforces them, leaving out what their own exceptions add or take away.
 * Keyed by dot code, the form the permission catalog uses.
 */
export function heldWithoutExceptions(profile: Pick<AccessProfile, 'permissions' | 'revoked'>): Map<string, HeldWithoutExceptions> {
  const out = new Map<string, HeldWithoutExceptions>();
  const add = (code: string, sources: AccessSource[]) => {
    const kept = sources.filter((s) => s.kind !== 'exception');
    if (!kept.length) return;
    const key = permissionToDot(code);
    const entry = out.get(key) ?? { labels: [], removable: false };
    for (const s of kept) {
      const line = sourceLine(s);
      if (!entry.labels.includes(line)) entry.labels.push(line);
      if (!s.because.length && s.kind !== 'everyone') entry.removable = true;
    }
    out.set(key, entry);
  };
  for (const p of profile.permissions) add(p.code, p.sources);
  // A permission an exception took away still says where it would come from.
  for (const p of profile.revoked) add(p.code, p.sources);
  return out;
}
