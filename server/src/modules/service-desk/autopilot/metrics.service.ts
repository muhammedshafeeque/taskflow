/** What the support autopilot brings (AUT-112). */
import { ServiceTicket } from '../models/serviceTicket.model';
import { SupportAnswer, SupportArticleDraft, SupportTriage, TRIAGE_FIELDS, type TriageField } from './autopilot.models';

const DAY = 86_400_000;
const percent = (part: number, all: number) => (all ? Math.round((part / all) * 100) : null);
const median = (list: number[]) => {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
};

/** Tickets raised in a period: how fast they got a first reply, and how customers rated them. */
async function deskIn(orgId: string, from: Date, to: Date) {
  const rows = await ServiceTicket.find({ taskflowOrganizationId: orgId, createdAt: { $gte: from, $lt: to } }).select('createdAt firstRespondedAt csatScore').lean();
  const rated = rows.flatMap((t) => (typeof t.csatScore === 'number' ? [t.csatScore] : []));
  return {
    from: from.toISOString(), to: to.toISOString(), tickets: rows.length,
    firstResponseMinutes: median(rows.flatMap((t) => (t.firstRespondedAt ? [(t.firstRespondedAt.getTime() - t.createdAt.getTime()) / 60_000] : []))),
    csat: rated.length ? Math.round((rated.reduce((n, s) => n + s, 0) / rated.length) * 10) / 10 : null, ratings: rated.length,
  };
}

export async function autopilotMetrics(orgId: string, daysWanted: number) {
  const days = Math.min(365, Math.max(1, Math.floor(daysWanted) || 90));
  const now = new Date();
  const since = new Date(now.getTime() - days * DAY);
  const period = { taskflowOrganizationId: orgId, createdAt: { $gte: since } };
  const [answers, triages, drafts, ...first] = await Promise.all([
    SupportAnswer.find(period).select('status').lean(),
    SupportTriage.find(period).select('suggestions.field suggestions.state').lean(),
    SupportArticleDraft.find({ ...period, status: { $in: ['waiting', 'published', 'dismissed'] } }).select('status').lean(),
    SupportAnswer.findOne({ taskflowOrganizationId: orgId }).sort({ createdAt: 1 }).select('createdAt').lean(),
    SupportTriage.findOne({ taskflowOrganizationId: orgId }).sort({ createdAt: 1 }).select('createdAt ticketId').lean(),
  ]);
  // Triage starts just after its ticket came in, and that ticket belongs to the time after.
  const firstTicket = first[1] ? await ServiceTicket.findById(first[1].ticketId).select('createdAt').lean() : null;
  const n = <T extends { status: string }>(rows: T[], status: string) => rows.filter((r) => r.status === status).length;
  const solved = n(answers, 'solved');
  const raised = n(answers, 'raised');
  const all = triages.flatMap((t) => t.suggestions);
  const accuracy = (field?: TriageField) => {
    const rows = all.filter((s) => !field || s.field === field);
    const right = rows.filter((s) => s.state === 'accepted' || s.state === 'auto').length;
    const wrong = rows.filter((s) => s.state === 'changed' || s.state === 'dismissed').length;
    return { suggested: rows.length, right, wrong, accuracy: percent(right, right + wrong) };
  };
  const starts = first.flatMap((r) => (r ? [r.createdAt.getTime()] : []));
  if (firstTicket && first[1] && first[1].createdAt.getTime() - firstTicket.createdAt.getTime() < 10 * 60_000) starts.push(firstTicket.createdAt.getTime());
  const start = starts.length ? new Date(Math.min(...starts)) : null;
  return {
    days,
    /** Share of the customers who told us, so someone who just left is counted on neither side. */
    answers: { shown: answers.length, solved, raised, left: n(answers, 'shown'), rate: percent(solved, solved + raised) },
    triage: { tickets: triages.length, ...accuracy(), fields: TRIAGE_FIELDS.map((field) => ({ field, ...accuracy(field) })) },
    articles: { drafted: drafts.length, published: n(drafts, 'published'), waiting: n(drafts, 'waiting') },
    /** The time since the autopilot was first used against the same length of time before that. */
    compare: start
      ? { start: start.toISOString(), before: await deskIn(orgId, new Date(start.getTime() - days * DAY), start), after: await deskIn(orgId, new Date(Math.max(start.getTime(), since.getTime())), now) }
      : null,
  };
}
