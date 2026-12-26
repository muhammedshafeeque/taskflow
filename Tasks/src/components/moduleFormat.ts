import { numberLocale } from '../lib/regional';

/** Currency formatter shared across the business modules. */
export function money(n: number | undefined, currency = 'USD'): string {
  // Grouped the way the person chose (AUT-195).
  return new Intl.NumberFormat(numberLocale(), {
    style: 'currency',
    currency,
    maximumFractionDigits: 0,
  }).format(n || 0);
}

export function idOf(v: string | { _id: string } | undefined | null): string | undefined {
  if (!v) return undefined;
  return typeof v === 'string' ? v : v._id;
}

export function nameOf(v: string | { name?: string } | undefined | null, fallback = '—'): string {
  if (!v) return fallback;
  return typeof v === 'string' ? fallback : v.name ?? fallback;
}
