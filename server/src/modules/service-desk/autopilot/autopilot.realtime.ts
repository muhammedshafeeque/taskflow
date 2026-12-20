import { usable } from '../../ai/layer/ai.layer';

/** Triage and article drafts start by themselves, after the request that caused them. Off in tests unless turned on. */
export const autopilotRealtime = { on: process.env.NODE_ENV !== 'test' };
const running = new Set<Promise<unknown>>();

function later(what: string, work: () => Promise<unknown>) {
  if (!autopilotRealtime.on) return;
  const job = work().catch((err) => console.error(`[support autopilot] ${what}`, err)).finally(() => running.delete(job));
  running.add(job);
}
/** For tests: waits until everything that started is finished. */
export const flushAutopilot = async () => {
  while (running.size) await Promise.all(running);
};

/** A ticket came in, by whatever way. */
export const triageSoon = (orgId: string, ticketId: string) =>
  later('triage', async () => {
    if (await usable({ orgId, service: 'Ticket triage' }, 'support_triage')) await (await import('./triage.service')).triageTicket(orgId, ticketId);
  });

/** A ticket was resolved. */
export const learnSoon = (orgId: string, ticketId: string) =>
  later('article draft', async () => {
    const learn = await import('./learn.service');
    if ((await learn.draftsBySelf(orgId)) && (await usable({ orgId, service: 'Article drafts' }, 'kb_draft'))) await learn.draftArticle(orgId, ticketId);
  });
