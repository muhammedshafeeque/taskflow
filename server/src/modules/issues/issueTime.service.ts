/**
 * Original, logged and remaining time per issue (AUT-127).
 *
 * - Original is the issue's time estimate.
 * - Logged is the time on its work logs.
 * - Remaining is the stored remaining estimate when someone set one (by hand or when logging work), else
 *   original minus logged (never below zero), else unknown.
 * Roll-ups add up the issue and everything under it: original and remaining from the issues without children
 * (a parent's own estimate would count the same work twice), logged from all of them.
 */
import mongoose from 'mongoose';
import { Issue } from './issue.model';
import { WorkLog } from '../workLogs/workLog.model';
import { getDescendantIds } from './issueHierarchy.service';

export interface IssueTime {
  originalMinutes: number | null;
  loggedMinutes: number;
  remainingMinutes: number | null;
  /** True when someone set the remaining time instead of it following the original estimate. */
  remainingSet: boolean;
  /** Logged plus remaining is more than the original estimate. */
  overEstimate: boolean;
  overByMinutes: number;
}

export interface IssueTimeRollup {
  originalMinutes: number;
  loggedMinutes: number;
  remainingMinutes: number;
  /** Issues counted (the issue and everything under it). */
  issueCount: number;
  /** Issues without children that have no original estimate and no remaining time. */
  unestimated: number;
  overEstimate: boolean;
  overByMinutes: number;
}

export function remainingOf(original: number | null | undefined, stored: number | null | undefined, logged: number): number | null {
  if (stored != null) return Math.max(0, stored);
  if (original != null && original > 0) return Math.max(0, original - logged);
  return null;
}

export function timeOf(issue: { timeEstimateMinutes?: number | null; remainingEstimateMinutes?: number | null }, logged: number): IssueTime {
  const original = issue.timeEstimateMinutes != null && issue.timeEstimateMinutes > 0 ? issue.timeEstimateMinutes : null;
  const remaining = remainingOf(original, issue.remainingEstimateMinutes, logged);
  const over = original != null && remaining != null ? logged + remaining - original : 0;
  return {
    originalMinutes: original,
    loggedMinutes: logged,
    remainingMinutes: remaining,
    remainingSet: issue.remainingEstimateMinutes != null,
    overEstimate: over > 0,
    overByMinutes: Math.max(0, over),
  };
}

export async function loggedMinutesByIssue(ids: Array<string | mongoose.Types.ObjectId>): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const rows = await WorkLog.aggregate<{ _id: mongoose.Types.ObjectId; minutes: number }>([
    { $match: { issue: { $in: ids.map((id) => new mongoose.Types.ObjectId(String(id))) } } },
    { $group: { _id: '$issue', minutes: { $sum: '$minutesSpent' } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), r.minutes]));
}

type TimeRow = { _id: unknown; parent?: unknown; timeEstimateMinutes?: number | null; remainingEstimateMinutes?: number | null };

/** Adds up a set of issues (all in one tree or one sprint). */
export function rollupRows(rows: TimeRow[], logged: Map<string, number>): IssueTimeRollup {
  const ids = new Set(rows.map((r) => String(r._id)));
  const parents = new Set(rows.filter((r) => r.parent && ids.has(String(r.parent))).map((r) => String(r.parent)));
  let original = 0;
  let loggedTotal = 0;
  let remaining = 0;
  let unestimated = 0;
  for (const r of rows) {
    const l = logged.get(String(r._id)) ?? 0;
    loggedTotal += l;
    if (parents.has(String(r._id))) continue;
    const t = timeOf(r, l);
    original += t.originalMinutes ?? 0;
    if (t.remainingMinutes == null) unestimated += 1;
    remaining += t.remainingMinutes ?? 0;
  }
  const over = original > 0 ? loggedTotal + remaining - original : 0;
  return { originalMinutes: original, loggedMinutes: loggedTotal, remainingMinutes: remaining, issueCount: rows.length, unestimated, overEstimate: over > 0, overByMinutes: Math.max(0, over) };
}

/** Time for one issue, and for the issue with everything under it when it has children. */
export async function getIssueTime(issueId: string): Promise<IssueTime & { rollup: IssueTimeRollup | null }> {
  const issue = await Issue.findById(issueId).select('project parent timeEstimateMinutes remainingEstimateMinutes').lean();
  if (!issue) return { ...timeOf({}, 0), rollup: null };
  const descendants = await getDescendantIds(String(issue.project), issueId);
  const rows: TimeRow[] = descendants.length
    ? await Issue.find({ _id: { $in: [issueId, ...descendants] } }).select('parent timeEstimateMinutes remainingEstimateMinutes').lean()
    : [issue];
  const logged = await loggedMinutesByIssue(rows.map((r) => r._id as mongoose.Types.ObjectId));
  return {
    ...timeOf(issue, logged.get(issueId) ?? 0),
    rollup: descendants.length ? rollupRows(rows, logged) : null,
  };
}

export type RemainingAdjust = { mode: 'auto' | 'set' | 'leave'; minutes?: number };

/** What the remaining time was before a work log of `minutesSpent` is added; used to apply `RemainingAdjust`. */
export async function remainingBefore(issueId: string): Promise<{ stored: number | null; derived: number | null }> {
  const issue = await Issue.findById(issueId).select('timeEstimateMinutes remainingEstimateMinutes').lean();
  const logged = (await loggedMinutesByIssue([issueId])).get(issueId) ?? 0;
  return {
    stored: issue?.remainingEstimateMinutes ?? null,
    derived: issue ? timeOf(issue, logged).remainingMinutes : null,
  };
}

/**
 * Changes the remaining time after work was logged (`deltaMinutes` > 0), changed or deleted (< 0), as Jira does:
 * `auto` takes the time off a remaining time someone set (a remaining that follows the estimate goes down by
 * itself); `set` sets it; `leave` keeps it where it was before the log.
 */
export async function applyRemainingAdjust(
  issueId: string,
  deltaMinutes: number,
  adjust: RemainingAdjust | undefined,
  before: { stored: number | null; derived: number | null }
): Promise<void> {
  const mode = adjust?.mode ?? 'auto';
  let next: number | null | undefined;
  if (mode === 'set') next = Math.max(0, Math.round(adjust?.minutes ?? 0));
  else if (mode === 'leave') next = before.stored ?? before.derived;
  else if (before.stored != null) next = Math.max(0, before.stored - deltaMinutes);
  if (next === undefined || next === null) return;
  if (next === before.stored) return;
  await Issue.updateOne({ _id: issueId }, { $set: { remainingEstimateMinutes: next } });
}
