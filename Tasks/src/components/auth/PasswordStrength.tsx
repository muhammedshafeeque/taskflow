import { LABEL, usePasswordRules, strengthOf, missingRules } from './passwordRules';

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
