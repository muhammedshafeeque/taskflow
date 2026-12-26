import type { ApiResponse } from './api';

/**
 * AUT-179: changing leave or attendance in a month whose payroll is closed. The server answers 409 with
 * needsConfirmation; this asks for a reason and sends the change again with the yes. The difference is settled in
 * the next payroll run.
 */
export type PayrollClosedYes = { confirm: true; reason: string };

/** Asks for the reason; null when the person cancels. Replaced in tests. */
export let askClosedPayrollReason = (message: string): string | null =>
  typeof window !== 'undefined' && typeof window.prompt === 'function'
    ? window.prompt(`${message}\n\nWhy is this change needed?`)
    : null;

export function setClosedPayrollAsker(fn: (message: string) => string | null) {
  askClosedPayrollReason = fn;
}

export async function withClosedPayrollYes<T>(send: (yes?: PayrollClosedYes) => Promise<ApiResponse<T>>): Promise<ApiResponse<T>> {
  const first = await send();
  const data = first.data as { code?: string; needsConfirmation?: boolean } | undefined;
  if (first.success || first.status !== 409 || data?.code !== 'PAYROLL_PERIOD_CLOSED' || !data.needsConfirmation) return first;
  const reason = askClosedPayrollReason(first.message ?? 'Payroll for this month is closed.')?.trim();
  if (!reason) return { success: false, status: 409, message: 'Not changed: payroll for that month is closed.' };
  return send({ confirm: true, reason });
}
