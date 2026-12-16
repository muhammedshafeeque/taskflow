import { useEffect, useState } from 'react';
import type { CrmDeal } from '../../lib/api';

/** Shared CRM helpers and constants (not components, so React fast refresh keeps working: AUT-52). */
export { inputCls, btnPrimary, btnSecondary } from '../resources/resourceKit';
export { errorOf } from '../resources/resourceFormat';

export const btnDanger =
  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-500/40 text-sm text-red-400 hover:bg-red-500/10 transition disabled:opacity-50';

const moneyCache = new Map<string, { full: Intl.NumberFormat; compact: Intl.NumberFormat }>();

function formatters(currency = 'USD') {
  const code = /^[A-Z]{3}$/.test(currency) ? currency : 'USD';
  let f = moneyCache.get(code);
  if (!f) {
    f = {
      full: new Intl.NumberFormat(undefined, { style: 'currency', currency: code, maximumFractionDigits: 0 }),
      compact: new Intl.NumberFormat(undefined, { style: 'currency', currency: code, notation: 'compact', maximumFractionDigits: 1 }),
    };
    moneyCache.set(code, f);
  }
  return f;
}

export const money = (n: number | undefined, currency?: string) => formatters(currency).full.format(n || 0);
export const moneyShort = (n: number | undefined, currency?: string) => formatters(currency).compact.format(n || 0);

export function fmtDate(v?: string | null, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric' }) {
  return v ? new Date(v).toLocaleDateString(undefined, opts) : '—';
}

/** yyyy-mm-dd for <input type="date">. */
export const toDateInput = (v?: string | null) => (v ? new Date(v).toISOString().slice(0, 10) : '');

/** Local yyyy-mm-ddThh:mm for <input type="datetime-local">. */
export function toDateTimeInput(v?: string | null) {
  if (!v) return '';
  const d = new Date(v);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export const daysUntil = (v?: string | null) => (v ? Math.round((new Date(v).getTime() - Date.now()) / 86_400_000) : null);

export const prettyLabel = (s?: string | null) => (s ? s.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase()) : '—');

/** Name of a populated ref (`{ name }` / `{ title }`) or empty when it is only an id. */
export function refName(ref: unknown): string {
  if (!ref || typeof ref !== 'object') return '';
  const r = ref as { name?: string; title?: string; email?: string };
  return r.name || r.title || r.email || '';
}

export function refId(ref: unknown): string {
  if (!ref) return '';
  if (typeof ref === 'string') return ref;
  return String((ref as { _id?: string })._id ?? '');
}

export const DEAL_STATUS_TONE: Record<string, 'accent' | 'good' | 'bad'> = { open: 'accent', won: 'good', lost: 'bad' };

export function dealOrgName(deal: Pick<CrmDeal, 'customerOrgId' | 'accountId'>) {
  return refName(deal.customerOrgId) || refName(deal.accountId) || '—';
}

/**
 * The current time, read once and refreshed on a timer (default every minute), so render stays pure
 * and "overdue" badges still update on a page left open.
 */
export function useNow(refreshMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), refreshMs);
    return () => clearInterval(t);
  }, [refreshMs]);
  return now;
}

/** A short project key from a title: its initials. */
export const suggestKey = (title: string) =>
  title
    .replace(/[^A-Za-z0-9 ]/g, '')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 6)
    .toUpperCase();
