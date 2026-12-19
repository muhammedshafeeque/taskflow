import type { AcceptEntry, DraftIssue, DraftLane, TimesheetDraftDay, TimesheetDraftEntry, TimesheetWeekDraft } from '../../lib/api';

/** What the person changed on a suggestion; nothing here is saved until they log it. */
export interface EntryEdit {
  on?: boolean;
  minutes?: number;
  description?: string;
  billable?: boolean;
  issue?: DraftIssue;
  lane?: DraftLane;
  overrunReason?: string;
}
export type Edits = Record<string, EntryEdit>;
export type EditedEntry = TimesheetDraftEntry & { on: boolean; overrunReason: string };

export function edited(e: TimesheetDraftEntry, edit: EntryEdit = {}): EditedEntry {
  const issue = edit.issue ?? e.issue;
  return { ...e, ...edit, issue, lane: edit.lane !== undefined ? edit.lane : e.lane, on: !!issue && (edit.on ?? e.ready), overrunReason: edit.overrunReason ?? '' };
}

export function dayTotals(day: TimesheetDraftDay, edits: Edits) {
  const ticked = day.entries.map((e) => edited(e, edits[e.key])).filter((e) => e.on).reduce((sum, e) => sum + e.minutes, 0);
  return { ticked, gap: day.state === 'work' ? Math.max(0, day.target - day.logged - ticked) : 0, over: Math.max(0, day.logged + ticked - day.target) };
}

/** Issues whose ticked time passes what is left of their approved estimate: these ask for a reason. */
export function overEstimate(draft: TimesheetWeekDraft, edits: Edits): Set<string> {
  const sums = new Map<string, { minutes: number; left: number }>();
  for (const e of draft.days.flatMap((d) => d.entries).map((x) => edited(x, edits[x.key]))) {
    if (!e.on || !e.issue || !e.lane) continue;
    sums.set(e.issue.id, { minutes: (sums.get(e.issue.id)?.minutes ?? 0) + e.minutes, left: e.lane.left });
  }
  return new Set([...sums].filter(([, s]) => s.minutes > s.left).map(([id]) => id));
}

export function toAccept(draft: TimesheetWeekDraft, edits: Edits): AcceptEntry[] {
  const over = overEstimate(draft, edits);
  return draft.days.flatMap((d) =>
    d.entries
      .map((x) => edited(x, edits[x.key]))
      .filter((e) => e.on && e.issue)
      .map((e) => ({
        key: e.key,
        date: d.date,
        issueId: e.issue!.id,
        minutes: e.minutes,
        description: e.description,
        billable: e.billable,
        ...(e.lane ? { laneId: e.lane.id } : {}),
        ...(over.has(e.issue!.id) && e.overrunReason.trim() ? { overrunReason: e.overrunReason.trim() } : {}),
      }))
  );
}

/** "7h 30m": plain hours, unlike work logs where 8h reads as a day. */
export function hm(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  return [h ? `${h}h` : '', m ? `${m}m` : ''].filter(Boolean).join(' ') || '0h';
}

export function moveWeek(day: string, weeks: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + weeks * 7 * 86_400_000).toISOString().slice(0, 10);
}

export function dayName(day: string, style: 'long' | 'short' = 'long'): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { weekday: style, day: 'numeric', month: 'short', timeZone: 'UTC' });
}
