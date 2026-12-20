/** Estimates from what similar finished work really took (AUT-113). No similar work means no estimate, never a guess. */
import mongoose from 'mongoose';
import { getProjectPermissionsForUser, seesAllProjects } from '../../../middleware/requireProjectPermission';
import { PROJECT_PERMISSIONS } from '../../../shared/constants/permissions';
import { plain } from '../../ai/ai.service';
import { Issue } from '../../issues/issue.model';
import { listableProjectIds } from '../../issues/issues.service';
import { Project } from '../../projects/project.model';
import { getClosedStatusNamesFromStatuses } from '../../projects/statusClassification';
import { wordsOf } from '../../service-desk/autopilot/autopilot.match';
import { WorkLog } from '../../workLogs/workLog.model';
import type { Estimate } from './plan.models';

const MAX_ISSUES = 2000;
const MAX_EXAMPLES = 5;
/** Below this, two pieces of work have little in common. */
const ALIKE = 0.2;
const P = PROJECT_PERMISSIONS;

export interface Source { id: string; key: string; title: string; body: string }
type Entry<T> = { item: T; title: Set<string>; all: Set<string> };

/** Compares texts by the words they share; rare words count more. Built once for many questions. */
export class Likeness<T extends Source> {
  private readonly entries: Array<Entry<T>>;
  private readonly seen = new Map<string, number>();
  constructor(items: T[]) {
    this.entries = items.map((item) => ({ item, title: wordsOf(item.title), all: wordsOf(`${item.title} ${item.body.slice(0, 1500)}`) }));
    for (const e of this.entries) for (const w of e.all) this.seen.set(w, (this.seen.get(w) ?? 0) + 1);
  }
  private weigh = (w: string) => Math.log(1 + (this.entries.length + 1) / (1 + (this.seen.get(w) ?? 0)));
  private share(a: Set<string>, b: Set<string>): number {
    const common = [...a].filter((w) => b.has(w));
    // One common word is chance.
    if (common.length < 2) return 0;
    const sum = (words: Iterable<string>) => [...words].reduce((n, w) => n + this.weigh(w), 0);
    return sum(common) / sum(new Set([...a, ...b]));
  }
  find(title: string, body: string, from: number, max: number): Array<{ item: T; score: number }> {
    const [t, all] = [wordsOf(title), wordsOf(`${title} ${body}`)];
    return this.entries
      .map((e) => ({ item: e.item, score: Math.max(this.share(t, e.title), this.share(all, e.all)) }))
      .filter((x) => x.score >= from)
      .sort((a, b) => b.score - a.score)
      .slice(0, max);
  }
}

export type Finished = Source & { projectId: string; minutes: number };

/** Finished issues with logged time, in the projects where this person may read both. Time on sub-issues counts too. */
export async function finishedWork(w: { id: string; orgId: string; permissions: string[] }): Promise<Finished[]> {
  const ids = await listableProjectIds(w.id, { organizationId: w.orgId, fullProjectAccess: seesAllProjects(w.permissions), permissions: w.permissions });
  const projects = await Project.find({ _id: { $in: ids } }).select('statuses issueTypes').lean();
  const readable: typeof projects = [];
  for (const p of projects) {
    const held = await getProjectPermissionsForUser(String(p._id), w.id, w.permissions, w.orgId);
    if (held.includes(P.ISSUE.ISSUE.READ) && held.includes(P.WORK_LOG.WORK_LOG.READ)) readable.push(p);
  }
  if (!readable.length) return [];
  const issues = await Issue.find({ $or: readable.map((p) => ({ project: p._id, status: { $in: getClosedStatusNamesFromStatuses(p.statuses) }, type: { $not: /^epic$/i } })) })
    .select('key title description project').sort({ updatedAt: -1 }).limit(MAX_ISSUES).lean();
  const children = await Issue.find({ parent: { $in: issues.map((i) => i._id) } }).select('parent').lean();
  const time = await WorkLog.aggregate<{ _id: mongoose.Types.ObjectId; minutes: number }>([
    { $match: { issue: { $in: [...issues, ...children].map((i) => i._id as mongoose.Types.ObjectId) } } },
    { $group: { _id: '$issue', minutes: { $sum: '$minutesSpent' } } },
  ]);
  const spent = new Map(time.map((t) => [String(t._id), t.minutes]));
  for (const c of children) spent.set(String(c.parent), (spent.get(String(c.parent)) ?? 0) + (spent.get(String(c._id)) ?? 0));
  return issues
    .map((i) => ({ id: String(i._id), key: i.key ?? '', title: i.title, body: plain(i.description, 1500), projectId: String(i.project), minutes: spent.get(String(i._id)) ?? 0 }))
    .filter((i) => i.minutes > 0);
}

const round = (m: number) => Math.max(15, Math.round(m / 15) * 15);

/** The middle of what similar work took, weighed by how similar it is, with the least and the most as the range. */
export function estimateFrom(work: Likeness<Finished>, title: string, body: string): Estimate | null {
  const like = work.find(title, body, ALIKE, MAX_EXAMPLES);
  if (!like.length) return null;
  const byTime = [...like].sort((a, b) => a.item.minutes - b.item.minutes);
  const half = byTime.reduce((n, x) => n + x.score, 0) / 2;
  let sum = 0;
  const middle = byTime.find((x) => (sum += x.score) >= half) ?? byTime[0];
  return {
    minutes: round(middle.item.minutes),
    low: round(byTime[0].item.minutes),
    high: round(byTime[byTime.length - 1].item.minutes),
    examples: like.map(({ item }) => ({ id: item.id, key: item.key, title: item.title, projectId: item.projectId, minutes: item.minutes })),
  };
}
