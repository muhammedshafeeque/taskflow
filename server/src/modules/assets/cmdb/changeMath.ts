/** Rules for scheduling and closing changes (AUT-209), free of the database so they can be tested. */

type Window = { start: Date | string; end: Date | string };

export function overlaps(a: Window, b: Window): boolean {
  return new Date(a.start).getTime() < new Date(b.end).getTime() && new Date(b.start).getTime() < new Date(a.end).getTime();
}

/** The freeze periods a planned window falls into. Emergency changes are never blocked. */
export function freezeHits(window: Window, freezes: Array<{ name: string; start: Date | string; end: Date | string }>): string[] {
  return freezes.filter((f) => overlaps(window, f)).map((f) => f.name || 'Freeze');
}

/** The amount the approval chain sees, so chain steps can depend on risk with "above" limits: 1 low, 2 medium, 3 high. */
export function riskAmount(risk: string): number {
  return risk === 'high' ? 3 : risk === 'medium' ? 2 : 1;
}

/** A risk suggestion from the impact view: many customers or services affected means more risk. */
export function suggestRisk(impact: { items: number; customers: number; openTickets: number }): 'low' | 'medium' | 'high' {
  if (impact.customers >= 3 || impact.items >= 5) return 'high';
  if (impact.customers >= 1 || impact.items >= 1) return 'medium';
  return 'low';
}

/** Allowed status moves, by action. */
export const CHANGE_FLOW: Record<string, { from: string[]; to: string }> = {
  submit: { from: ['draft', 'rejected'], to: 'pending_approval' },
  start: { from: ['approved'], to: 'in_progress' },
  close: { from: ['approved', 'in_progress'], to: 'closed' },
  cancel: { from: ['draft', 'pending_approval', 'approved', 'rejected'], to: 'cancelled' },
};

/** When incidents count as possibly caused by a change: from its start until N hours after it ended. */
export function incidentWindow(c: { startedAt?: Date | null; plannedStart?: Date | null; closedAt?: Date | null; plannedEnd?: Date | null }, hours: number): { from: Date; to: Date } | null {
  const from = c.startedAt ?? c.plannedStart;
  const end = c.closedAt ?? c.plannedEnd;
  if (!from || !end) return null;
  return { from: new Date(from), to: new Date(new Date(end).getTime() + hours * 60 * 60 * 1000) };
}
