/**
 * AUT-193: audit entries that change money for the whole workspace, so the audit page can make them stand out.
 * A change of base currency or an exchange rate alters every converted amount, invoice total and report.
 */
export type AuditLike = { action?: string; meta?: Record<string, unknown> | null };

export function auditHighlight(e: AuditLike): string | null {
  const action = String(e.action ?? '');
  if (action === 'core.company.update') {
    const changed = (e.meta?.changed as string[] | undefined) ?? [];
    return changed.includes('baseCurrencyCode') ? 'Base currency changed' : null;
  }
  if (action.startsWith('core.exchange_rate.')) return 'Exchange rate';
  return null;
}
