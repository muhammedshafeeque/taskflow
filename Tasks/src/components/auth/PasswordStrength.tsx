import { useEffect, useState } from 'react';
import { authApi, type PasswordRulesPublic } from '../../lib/api';

/** AUT-175: the workspace's password rules and how strong a password looks, under a "new password" box. */

const LABEL: Record<string, string> = { upper: 'a capital letter', lower: 'a small letter', digit: 'a number', symbol: 'a symbol' };
const TEST: Record<string, RegExp> = { upper: /\p{Lu}/u, lower: /\p{Ll}/u, digit: /\p{Nd}/u, symbol: /[^\p{L}\p{Nd}\s]/u };
const FALLBACK: PasswordRulesPublic = { minLength: 12, require: [], checkBreached: true, history: 5 };

let cached: Promise<PasswordRulesPublic> | null = null;
/** The rules from the public sign-in settings, read once per page load. */
export function usePasswordRules(): PasswordRulesPublic {
  const [rules, setRules] = useState<PasswordRulesPublic>(FALLBACK);
  useEffect(() => {
    let live = true;
    // Defaults when the settings can't be read; the server checks the real rules anyway.
    cached ??= Promise.resolve()
      .then(() => authApi.publicConfig())
      .then((r) => (r?.success && r.data?.passwordRules ? r.data.passwordRules : FALLBACK))
      .catch(() => FALLBACK);
    cached.then((r) => live && setRules(r));
    return () => {
      live = false;
    };
  }, []);
  return rules;
}

/** For tests. */
export function forgetPasswordRules() {
  cached = null;
}

/** 0 to 4: a rough guess from length and variety; the server's rules decide. */
export function strengthOf(password: string): number {
  if (!password) return 0;
  const kinds = Object.values(TEST).filter((re) => re.test(password)).length;
  const len = [...password].length;
  let score = len >= 16 ? 3 : len >= 12 ? 2 : len >= 8 ? 1 : 0;
  if (kinds >= 3) score += 1;
  if (/^(.)\1+$/.test(password) || /^(?:1234|abcd|qwer|pass)/i.test(password)) score = Math.min(score, 1);
  return Math.max(0, Math.min(4, score));
}

/** What is still missing under the rules; empty when the password meets them. */
export function missingRules(password: string, rules: PasswordRulesPublic): string[] {
  const out: string[] = [];
  if ([...password].length < rules.minLength) out.push(`at least ${rules.minLength} characters`);
  for (const c of rules.require) if (!TEST[c]?.test(password)) out.push(LABEL[c] ?? c);
  return out;
}

const WORDS = ['Too weak', 'Weak', 'Fair', 'Good', 'Strong'];
const TONES = ['bg-rose-500', 'bg-rose-500', 'bg-amber-500', 'bg-emerald-500', 'bg-emerald-600'];

export default function PasswordStrength({ password }: { password: string }) {
  const rules = usePasswordRules();
  const score = strengthOf(password);
  const missing = missingRules(password, rules);
  const notes = [rules.checkBreached ? 'Passwords known from data breaches are refused.' : '', rules.history > 0 ? `You can't reuse your last ${rules.history} passwords.` : ''].filter(Boolean).join(' ');
  return (
    <div className="mt-1.5 space-y-1" aria-live="polite">
      {password && (
        <div className="flex items-center gap-2">
          <div className="flex flex-1 gap-1" role="meter" aria-label="Password strength" aria-valuemin={0} aria-valuemax={4} aria-valuenow={score}>
            {[0, 1, 2, 3].map((i) => (
              <span key={i} className={`h-1.5 flex-1 rounded-full ${i < score ? TONES[score] : 'bg-[color:var(--border-subtle)]'}`} />
            ))}
          </div>
          <span className="text-[11px] text-[color:var(--text-muted)] w-16 text-right">{WORDS[score]}</span>
        </div>
      )}
      <p className="text-[12px] text-[color:var(--text-muted)]">
        {!password
          ? `Use at least ${rules.minLength} characters${rules.require.length ? `, with ${rules.require.map((c) => LABEL[c] ?? c).join(', ')}` : ''}.`
          : missing.length
            ? `Needs ${missing.join(', ')}.`
            : 'Meets the rules.'}{' '}
        {notes}
      </p>
    </div>
  );
}
