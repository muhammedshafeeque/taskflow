/**
 * AUT-175: password rules set in Core → Security: minimum length, character kinds, a check against passwords known
 * from breaches, no reuse of recent passwords, and an optional expiry. Every place a password is chosen goes through
 * `assertPasswordAllowed`: sign-up, change, set, reset, and the customer portal.
 */
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { ApiError } from '../../utils/ApiError';
import { getPlatformSettings } from '../platformSettings/platformSettings.service';

import { MAX_PASSWORD_BYTES, type CharClass, type PasswordRules } from './passwordRules';
export * from './passwordRules';

export async function passwordRules(): Promise<PasswordRules> {
  return (await getPlatformSettings()).passwordRules;
}

const TESTS: Record<CharClass, { re: RegExp; text: string }> = {
  upper: { re: /\p{Lu}/u, text: 'a capital letter' },
  lower: { re: /\p{Ll}/u, text: 'a small letter' },
  digit: { re: /\p{Nd}/u, text: 'a number' },
  symbol: { re: /[^\p{L}\p{Nd}\s]/u, text: 'a symbol' },
};

/** What is wrong with a password under the rules, in words for the person choosing it. Empty when it is fine. */
export function passwordProblems(password: string, rules: PasswordRules, context: { email?: string; name?: string } = {}): string[] {
  const out: string[] = [];
  const p = String(password ?? '');
  if ([...p].length < rules.minLength) out.push(`Use at least ${rules.minLength} characters`);
  if (Buffer.byteLength(p, 'utf8') > MAX_PASSWORD_BYTES) out.push(`Use at most ${MAX_PASSWORD_BYTES} characters (fewer with accented letters or emoji)`);
  const missing = rules.require.filter((c) => !TESTS[c].re.test(p)).map((c) => TESTS[c].text);
  if (missing.length) out.push(`Include ${missing.join(', ').replace(/, ([^,]*)$/, ' and $1')}`);
  if (p && /^(.)\1+$/.test(p)) out.push('Don\'t repeat one character');
  const lower = p.toLowerCase();
  const local = String(context.email ?? '').toLowerCase().split('@')[0];
  if (local.length >= 4 && lower.includes(local)) out.push("Don't use your email address in it");
  const first = String(context.name ?? '').toLowerCase().split(/\s+/)[0];
  if (first && first.length >= 4 && lower.includes(first)) out.push("Don't use your name in it");
  return out;
}

type BreachChecker = (password: string) => Promise<number | null>;

/**
 * How often a password appears in known breaches, from the Pwned Passwords range API with k-anonymity: only the first
 * five characters of its SHA-1 leave the server, and padding hides how many matches there were. Null when the service
 * can't be reached in time; the password is then allowed, so a sign-up never fails because of it.
 */
export const pwnedPasswordCount: BreachChecker = async (password) => {
  const sha1 = crypto.createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
  const prefix = sha1.slice(0, 5);
  const suffix = sha1.slice(5);
  try {
    const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, { headers: { 'Add-Padding': 'true' }, signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    for (const line of (await res.text()).split(/\r?\n/)) {
      const [hash, count] = line.trim().split(':');
      if (hash === suffix) return Number(count) || 0;
    }
    return 0;
  } catch {
    return null;
  }
};

// Tests never reach the network; they set their own checker.
let breachChecker: BreachChecker = process.env.NODE_ENV === 'test' ? async () => null : pwnedPasswordCount;
/** For tests. */
export function setBreachChecker(fn: BreachChecker | null) {
  breachChecker = fn ?? (process.env.NODE_ENV === 'test' ? async () => null : pwnedPasswordCount);
}

/**
 * Refuses a password that breaks the rules, is known from breaches, or is the current or a recent password.
 * `previous`: the current hash and the history hashes, newest first.
 */
export async function assertPasswordAllowed(password: string, opts: { email?: string; name?: string; previous?: Array<string | null | undefined> } = {}) {
  const rules = await passwordRules();
  const problems = passwordProblems(password, rules, opts);
  if (problems.length) throw new ApiError(400, `${problems.join('. ')}.`, { code: 'PASSWORD_RULES', problems });
  if (rules.history > 0 && opts.previous?.length) {
    // The current password plus the last `history` ones before it.
    for (const hash of opts.previous.filter(Boolean).slice(0, rules.history + 1) as string[]) {
      if (await bcrypt.compare(password, hash)) {
        throw new ApiError(400, `Choose a password you haven't used ${rules.history === 1 ? 'last time' : `in your last ${rules.history} passwords`}.`, { code: 'PASSWORD_REUSED' });
      }
    }
  }
  if (rules.checkBreached) {
    const seen = await breachChecker(password);
    if (seen && seen > 0) {
      throw new ApiError(400, 'This password has appeared in a data breach elsewhere, so it is easy to guess. Choose another.', { code: 'PASSWORD_BREACHED' });
    }
  }
}

/** The new history after a password change: the old current hash first, cut to the number of passwords kept. */
export async function nextHistory(oldHash: string | null | undefined, history: string[] | null | undefined): Promise<string[]> {
  const keep = Math.max((await passwordRules()).history, 0);
  if (!keep) return [];
  return [oldHash, ...(history ?? [])].filter((h): h is string => Boolean(h)).slice(0, keep);
}

/** True when the password is older than the expiry in the rules. */
export function passwordExpired(changedAt: Date | null | undefined, rules: PasswordRules, now = new Date()): boolean {
  if (!rules.maxAgeDays || !changedAt) return false;
  return now.getTime() - new Date(changedAt).getTime() > rules.maxAgeDays * 86_400_000;
}
