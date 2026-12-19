/**
 * Timesheet autopilot (AUT-109): how one day's activity becomes suggested entries. Pure: no database here.
 *
 * Each signal (a commit, a status change, a comment…) is worth some minutes, set per workspace. Meetings take the time
 * they took. When a day holds more than fits, activity is scaled down; when it holds less, projects the person is
 * planned on are topped up to their planned share. Whatever is still missing is left as a gap, never made up.
 */
export type SignalKind = 'commit' | 'pr' | 'status' | 'comment' | 'update' | 'ticket';
export interface DraftWeights {
  commit: number;
  pr: number;
  status: number;
  comment: number;
  update: number;
  ticket: number;
  usePlanned: boolean;
}
export const DEFAULT_WEIGHTS: DraftWeights = { commit: 45, pr: 30, status: 30, comment: 15, update: 10, ticket: 20, usePlanned: true };

export interface Signal {
  kind: SignalKind;
  /** The issue worked on; null for a ticket without a linked issue. */
  issueId: string | null;
  projectId: string | null;
  ticketId?: string;
  /** Shown as is, for statuses ("moved to In Review"), pull requests and tickets. */
  text?: string;
  /** Minute of the day. */
  at: number;
}
export interface DayMeeting {
  id: string;
  title: string;
  minutes: number;
  at: number;
  issueId: string | null;
  projectId: string | null;
}
export interface DayPlanned {
  projectId: string;
  projectName: string;
  percent: number;
  /** Where to put planned time when nothing in the project was touched that day. */
  fallbackIssueId: string | null;
}
export interface DraftEntry {
  key: string;
  source: 'activity' | 'meeting' | 'planned';
  issueId: string | null;
  projectId: string | null;
  minutes: number;
  description: string;
  reasons: string[];
  /** Ticked when the draft opens. Planned time without any activity, and entries without an issue, are not. */
  ready: boolean;
}

export const STEP = 15;
const down = (m: number) => Math.floor(m / STEP) * STEP;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** "3 commits and moved to In Review" */
export function describe(signals: Signal[]): string[] {
  const count = (k: SignalKind) => signals.filter((s) => s.kind === k).length;
  const texts = (k: SignalKind) => [...new Set(signals.filter((s) => s.kind === k && s.text).map((s) => s.text!))];
  return [
    ...(count('commit') ? [plural(count('commit'), 'commit')] : []),
    ...texts('pr'),
    ...texts('status'),
    ...(count('comment') ? [plural(count('comment'), 'comment')] : []),
    ...texts('ticket'),
    ...(count('update') ? [plural(count('update'), 'other change')] : []),
  ];
}

/** Share `total` minutes by weight in steps of 15; the parts add up to the total (rounded down to a step). */
export function share(total: number, weights: number[]): number[] {
  const steps = Math.floor(Math.max(0, total) / STEP);
  const sum = weights.reduce((a, b) => a + b, 0);
  if (!steps || !sum) return weights.map(() => 0);
  const exact = weights.map((w) => (w / sum) * steps);
  const out = exact.map(Math.floor);
  const order = exact.map((e, i) => [e - out[i], i] as const).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let left = steps - out.reduce((a, b) => a + b, 0), n = 0; left > 0; left--, n++) out[order[n][1]]++;
  return out.map((n) => n * STEP);
}

export function buildDay(input: {
  date: string;
  /** Working minutes expected that day. */
  target: number;
  /** Already logged, per project ('' when unknown). */
  logged: Map<string, number>;
  meetings: DayMeeting[];
  signals: Signal[];
  planned: DayPlanned[];
  weights: DraftWeights;
}): DraftEntry[] {
  const { date, target, weights } = input;
  let room = Math.max(0, target - [...input.logged.values()].reduce((a, b) => a + b, 0));
  const entries: DraftEntry[] = [];

  for (const m of [...input.meetings].sort((a, b) => a.at - b.at)) {
    const fits = room >= m.minutes;
    entries.push({ key: `meeting:${m.id}:${date}`, source: 'meeting', issueId: m.issueId, projectId: m.projectId, minutes: m.minutes, description: m.title, reasons: ['In your calendar'], ready: fits && !!m.issueId });
    if (fits) room -= m.minutes;
  }

  const groups = new Map<string, Signal[]>();
  for (const s of input.signals) {
    if (weights[s.kind] <= 0) continue; // switched off by the workspace
    const key = s.issueId ? `issue:${s.issueId}:${date}` : `ticket:${s.ticketId}:${date}`;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  const worked = [...groups].map(([key, signals]) => ({ key, signals, worth: Math.max(STEP, signals.reduce((sum, s) => sum + weights[s.kind], 0)) }));
  const total = worked.reduce((sum, w) => sum + w.worth, 0);
  const minutes = total > room ? share(room, worked.map((w) => w.worth)) : worked.map((w) => Math.round(w.worth / STEP) * STEP);
  // Rounding up several small ones can pass what fits: take it back from the largest.
  for (let over = minutes.reduce((a, b) => a + b, 0) - down(room); over > 0; over -= STEP) minutes[minutes.indexOf(Math.max(...minutes))] -= STEP;
  const activity: DraftEntry[] = worked.map((w, i) => {
    const reasons = describe(w.signals);
    const text = reasons.join(', ');
    return {
      key: w.key,
      source: 'activity',
      issueId: w.signals[0].issueId,
      projectId: w.signals[0].projectId,
      // No room left for it: still shown, with the smallest time, for the person to decide.
      minutes: minutes[i] || STEP,
      description: text.charAt(0).toUpperCase() + text.slice(1),
      reasons,
      ready: minutes[i] > 0 && !!w.signals[0].issueId,
    };
  });
  room -= minutes.reduce((a, b) => a + b, 0);
  entries.push(...activity.sort((a, b) => b.minutes - a.minutes));

  if (weights.usePlanned) {
    for (const p of input.planned) {
      const used = (input.logged.get(p.projectId) ?? 0) + entries.filter((e) => e.projectId === p.projectId).reduce((sum, e) => sum + e.minutes, 0);
      const add = down(Math.min(room, (target * p.percent) / 100 - used));
      if (add < STEP) continue;
      const why = `Planned ${p.percent}% on ${p.projectName}`;
      const touched = activity.filter((e) => e.projectId === p.projectId && e.ready);
      if (touched.length) {
        const parts = share(add, touched.map((e) => e.minutes));
        touched.forEach((e, i) => {
          e.minutes += parts[i];
          if (parts[i]) e.reasons.push(why);
        });
      } else {
        entries.push({ key: `planned:${p.projectId}:${date}`, source: 'planned', issueId: p.fallbackIssueId, projectId: p.projectId, minutes: add, description: '', reasons: [why, 'No activity found that day'], ready: false });
      }
      room -= add;
    }
  }
  return entries;
}

/** Which half of the day nothing was found in, for days where something was found. */
export function quietHalf(times: number[], midday: number): 'morning' | 'afternoon' | null {
  if (!times.length) return null;
  if (times.every((t) => t < midday)) return 'afternoon';
  if (times.every((t) => t >= midday)) return 'morning';
  return null;
}
