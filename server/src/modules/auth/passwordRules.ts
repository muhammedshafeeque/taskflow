/** Password rules as stored in platform settings (AUT-175). No imports from settings, so settings can use it. */
import { ApiError } from '../../utils/ApiError';

export type CharClass = 'upper' | 'lower' | 'digit' | 'symbol';
export const CHAR_CLASSES: CharClass[] = ['upper', 'lower', 'digit', 'symbol'];
export const PASSWORD_LIMITS = { minLength: { min: 8, max: 64 }, history: { min: 0, max: 24 }, maxAgeDays: { min: 0, max: 730 } } as const;
/** bcrypt only reads the first 72 bytes, so a longer password would be partly ignored. */
export const MAX_PASSWORD_BYTES = 72;

export type PasswordRules = {
  minLength: number;
  require: CharClass[];
  checkBreached: boolean;
  history: number;
  maxAgeDays: number;
};

export const DEFAULT_PASSWORD_RULES: PasswordRules = { minLength: 12, require: [], checkBreached: true, history: 5, maxAgeDays: 0 };

/** Saved rules, with anything missing or out of range set back to the default. */
export function cleanPasswordRules(raw: Partial<PasswordRules> | null | undefined, strict = false): PasswordRules {
  const r = raw ?? {};
  const whole = (v: unknown, key: keyof typeof PASSWORD_LIMITS, fallback: number) => {
    if (v === undefined || v === null || v === '') return fallback;
    const n = Number(v);
    const { min, max } = PASSWORD_LIMITS[key];
    if (Number.isInteger(n) && n >= min && n <= max) return n;
    if (strict) throw new ApiError(400, `${({ minLength: 'Minimum length', history: 'Passwords remembered', maxAgeDays: 'Password expiry in days' } as const)[key]} must be a whole number from ${min} to ${max}`);
    return fallback;
  };
  const require = Array.isArray(r.require) ? [...new Set(r.require.filter((c): c is CharClass => CHAR_CLASSES.includes(c as CharClass)))] : DEFAULT_PASSWORD_RULES.require;
  if (strict && Array.isArray(r.require) && require.length !== new Set(r.require).size) throw new ApiError(400, 'Character kinds are upper, lower, digit and symbol');
  return {
    minLength: whole(r.minLength, 'minLength', DEFAULT_PASSWORD_RULES.minLength),
    require,
    checkBreached: typeof r.checkBreached === 'boolean' ? r.checkBreached : DEFAULT_PASSWORD_RULES.checkBreached,
    history: whole(r.history, 'history', DEFAULT_PASSWORD_RULES.history),
    maxAgeDays: whole(r.maxAgeDays, 'maxAgeDays', DEFAULT_PASSWORD_RULES.maxAgeDays),
  };
}
