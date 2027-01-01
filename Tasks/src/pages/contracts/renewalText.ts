import type { ContractRenewalEntry } from '../../lib/api';

export function money(n: number | undefined | null, currency = 'USD'): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(Number(n) || 0);
  } catch {
    return `${currency} ${(Number(n) || 0).toLocaleString()}`;
  }
}

export function day(v?: string | null): string {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString();
}

export function inDays(n: number | null | undefined): string {
  if (n === null || n === undefined) return '';
  if (n === 0) return 'today';
  if (n < 0) return `${-n} day${n === -1 ? '' : 's'} ago`;
  return `in ${n} day${n === 1 ? '' : 's'}`;
}

/** One line of the renewal history. */
export function renewalHistoryText(h: ContractRenewalEntry, fallbackCurrency = 'USD'): string {
  const text = renewalActionText(h, fallbackCurrency);
  const who = h.approvedBy && typeof h.approvedBy === 'object' ? h.approvedBy.name || h.approvedBy.email : null;
  return `${text}${who ? ` · by ${who}` : ''}${h.undoneAt ? ' (undone)' : ''}`;
}

export function renewalActionText(h: ContractRenewalEntry, fallbackCurrency: string): string {
  const cur = h.currency || fallbackCurrency;
  switch (h.action) {
    case 'auto_renewed':
      return `Auto-renewed to ${day(h.newEndDate)}${h.terms && h.terms > 1 ? ` (${h.terms} terms)` : ''}`;
    case 'renewed':
      return `Renewed to ${day(h.newEndDate)} at ${money(h.newValue, cur)}${h.previousValue != null ? ` (was ${money(h.previousValue, cur)})` : ''}`;
    case 'renewal_lost':
      return `Renewal lost${h.reason ? `: ${h.reason}` : ''}. Expires after ${day(h.previousEndDate)}`;
    case 'renewal_undone':
      return h.reason || 'Renewal deal reopened';
    default:
      return `Expired after ${day(h.previousEndDate)}`;
  }
}
