/**
 * Checks right after a high-risk action (AUT-110), so an alert doesn't wait for the night. Never slows down or fails
 * the action itself: it runs a few seconds later, once for several actions in a row.
 */
const WAIT_MS = 3_000;
const waiting = new Map<string, { keys: Set<string>; timer: NodeJS.Timeout }>();
/** Off in tests, where timers would outlive the database; tests turn it on and call `flushGuard`. */
export const guardRealtime = { on: process.env.NODE_ENV !== 'test' };

async function check(orgId: string): Promise<void> {
  const job = waiting.get(orgId);
  if (!job) return;
  waiting.delete(orgId);
  clearTimeout(job.timer);
  try {
    const { runGuard } = await import('./guard.service');
    await runGuard(orgId, { only: [...job.keys] });
  } catch (err) {
    console.error('[guard] check after an action failed', err);
  }
}

export function guardSoon(orgId: unknown, ...detectors: string[]): void {
  if (!guardRealtime.on || !orgId) return;
  const id = String(orgId);
  const job = waiting.get(id);
  if (job) return detectors.forEach((d) => job.keys.add(d));
  const timer = setTimeout(() => void check(id), WAIT_MS);
  timer.unref();
  waiting.set(id, { keys: new Set(detectors), timer });
}

export async function flushGuard(): Promise<void> {
  await Promise.all([...waiting.keys()].map(check));
}
