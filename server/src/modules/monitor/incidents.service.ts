import crypto from 'crypto';
import mongoose from 'mongoose';
import { MonitorAlertIncident, MonitorAlertRule, MonitorErrorGroup, MonitorProject } from './monitor.models';
import type { AlertContext } from './alert.service';
import { endpointName } from '../../shared/monitorTracing';

/**
 * One alert per incident (AUT-426). While the same problem goes on (an error group, an outage, the same log line,
 * the same failing endpoint), a rule alerts once when it starts and once on a regression, then only as a summary
 * every `summaryMinutes` (default 60): "still happening, N events since the last alert". An incident ends when its
 * error group is resolved, its uptime check passes again, or nothing matching happens for `quietMinutes` (default 60).
 * Rules can also raise a ticket on their own when a new error group reaches a count.
 */

export const DEFAULT_SUMMARY_MINUTES = 60;
export const DEFAULT_QUIET_MINUTES = 60;
const MIN = 60_000;

/** Strips numbers, ids and quoted values so the same log line with different values counts as one problem. */
export function normalizeMessage(message: string): string {
  return message
    .toLowerCase()
    .replace(/[0-9a-f]{24}/g, '#')
    .replace(/[0-9a-f-]{36}/g, '#')
    .replace(/(["'`]).*?\1/g, '#')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

const hash = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

/** What makes two alerts "the same problem" for a trigger. Null for triggers that never repeat for one problem. */
export function incidentKey(trigger: string, ctx: Pick<AlertContext, 'kind' | 'appId' | 'projectId' | 'fields'>): string | null {
  const f = ctx.fields;
  switch (trigger) {
    case 'error_new':
      return f.fingerprint ? `error:${f.fingerprint}` : null;
    case 'error_spike':
      return `spike:${ctx.appId ?? ctx.projectId}`;
    case 'log_level':
      return `log:${ctx.appId ?? ''}:${hash(`${f.level}|${normalizeMessage(f.message || '')}`)}`;
    case 'http_status': {
      let path = f.url || '';
      try {
        path = new URL(f.url, 'http://x').pathname;
      } catch {
        /* keep as is */
      }
      return `http:${f.method || ''} ${endpointName(path)}:${String(f.status || '').slice(0, 1)}xx`;
    }
    case 'transaction_slow':
      return `tx:${f.name || ''}`;
    case 'uptime_down':
      return f.checkId ? `uptime:${f.checkId}` : null;
    case 'vital_threshold':
      return `vital:${ctx.appId ?? ''}:${f.vitalName || ''}`;
    // A brute-force run or a burst from one IP is one incident (AUT-434).
    case 'security_failed_logins':
      return `authfail:${ctx.appId ?? ''}:${f.userId || f.ip || ''}`;
    case 'security_http_burst':
      return `denied:${ctx.appId ?? ''}:${f.ip || ''}`;
    default:
      return null;
  }
}

export type IncidentDecision =
  | { action: 'fire'; reason: 'opened' | 'regression' | 'ungrouped' }
  | { action: 'summary'; held: number; since: Date }
  | { action: 'hold' };

type IncidentState = { openedAt: Date; lastEventAt: Date; lastNotifiedAt: Date; held: number; closedAt?: Date | null } | null;

/** Pure decision: open a new incident, send a summary, or hold this alert back. */
export function decide(
  incident: IncidentState,
  now: Date,
  opts: { regression?: boolean; summaryMinutes?: number; quietMinutes?: number }
): IncidentDecision {
  const quiet = (opts.quietMinutes ?? DEFAULT_QUIET_MINUTES) * MIN;
  const summary = (opts.summaryMinutes ?? DEFAULT_SUMMARY_MINUTES) * MIN;
  if (!incident || incident.closedAt || now.getTime() - new Date(incident.lastEventAt).getTime() > quiet) return { action: 'fire', reason: 'opened' };
  if (opts.regression) return { action: 'fire', reason: 'regression' };
  if (now.getTime() - new Date(incident.lastNotifiedAt).getTime() >= summary) {
    return { action: 'summary', held: incident.held + 1, since: new Date(incident.lastNotifiedAt) };
  }
  return { action: 'hold' };
}

type RuleLike = { _id: unknown; taskflowOrganizationId: unknown; projectId: unknown; trigger: string; grouping?: { enabled?: boolean; summaryMinutes?: number; quietMinutes?: number } };

/** Whether grouping is on for a rule: on by default. */
export function groupingOn(rule: RuleLike) {
  return rule.grouping?.enabled !== false;
}

/**
 * Records this alert on its incident and says whether to send it. Only one of several alerts arriving together
 * opens the incident (a unique key per rule and problem).
 */
export async function gate(rule: RuleLike, ctx: AlertContext, now = new Date()): Promise<IncidentDecision> {
  if (!groupingOn(rule)) return { action: 'fire', reason: 'ungrouped' };
  const key = incidentKey(rule.trigger, ctx);
  if (!key) return { action: 'fire', reason: 'ungrouped' };
  const existing = await MonitorAlertIncident.findOne({ ruleId: rule._id, key }).lean();
  const decision = decide(existing as unknown as IncidentState, now, {
    regression: Boolean(ctx.isRegression),
    summaryMinutes: rule.grouping?.summaryMinutes,
    quietMinutes: rule.grouping?.quietMinutes,
  });
  if (decision.action === 'fire') {
    if (existing) {
      await MonitorAlertIncident.updateOne(
        { _id: existing._id },
        { $set: { openedAt: decision.reason === 'opened' ? now : existing.openedAt, lastEventAt: now, lastNotifiedAt: now, held: 0, closedAt: null }, $inc: { events: 1 } }
      );
    } else {
      try {
        await MonitorAlertIncident.create({
          taskflowOrganizationId: rule.taskflowOrganizationId,
          projectId: rule.projectId,
          ruleId: rule._id,
          key,
          openedAt: now,
          lastEventAt: now,
          lastNotifiedAt: now,
          held: 0,
          events: 1,
        });
      } catch (err) {
        // Another alert opened it a moment ago: this one is held.
        if ((err as { code?: number }).code === 11000) {
          await MonitorAlertIncident.updateOne({ ruleId: rule._id, key }, { $set: { lastEventAt: now }, $inc: { held: 1, events: 1 } });
          return { action: 'hold' };
        }
        throw err;
      }
    }
    return decision;
  }
  if (decision.action === 'summary') {
    const res = await MonitorAlertIncident.updateOne(
      { _id: existing!._id, lastNotifiedAt: existing!.lastNotifiedAt },
      { $set: { lastEventAt: now, lastNotifiedAt: now, held: 0 }, $inc: { events: 1 } }
    );
    if (!res.modifiedCount) return { action: 'hold' };
    return decision;
  }
  await MonitorAlertIncident.updateOne({ _id: existing!._id }, { $set: { lastEventAt: now }, $inc: { held: 1, events: 1 } });
  await MonitorAlertRule.updateOne({ _id: rule._id }, { $inc: { heldBackCount: 1 } });
  return decision;
}

/** Ends the incidents for a problem, so the next alert for it is a new one. */
export async function closeIncidents(projectId: string, key: string) {
  await MonitorAlertIncident.updateMany({ projectId: new mongoose.Types.ObjectId(projectId), key, closedAt: null }, { $set: { closedAt: new Date() } });
}

type AutoTicket = { enabled?: boolean; minCount?: number; pmProjectId?: string };

/**
 * Raises a ticket for an error group when a rule asks for it and the group has reached the rule's count. The group is
 * claimed first, so two events arriving together never file it twice.
 */
export async function maybeAutoTicket(params: { orgId: string; projectId: string; groupId: string; count: number }) {
  const rules = await MonitorAlertRule.find({ projectId: params.projectId, enabled: true, 'autoTicket.enabled': true, trigger: { $in: ['error_new', 'error_spike'] } })
    .select('autoTicket')
    .lean();
  if (!rules.length) return null;
  const rule = rules
    .map((r) => (r as { autoTicket?: AutoTicket }).autoTicket ?? {})
    .sort((a, b) => (a.minCount ?? 10) - (b.minCount ?? 10))
    .find((a) => params.count >= Math.max(1, a.minCount ?? 10));
  if (!rule) return null;
  const project = await MonitorProject.findById(params.projectId).select('sourceProjectId').lean();
  const pmProjectId = rule.pmProjectId || (project?.sourceProjectId ? String(project.sourceProjectId) : '');
  if (!pmProjectId) return null;
  const claim = await MonitorErrorGroup.updateOne(
    { _id: params.groupId, linkedIssueId: { $exists: false }, autoTicketAt: { $exists: false }, $or: [{ snoozedUntil: { $exists: false } }, { snoozedUntil: null }, { snoozedUntil: { $lte: new Date() } }] },
    { $set: { autoTicketAt: new Date() } }
  );
  if (!claim.modifiedCount) return null;
  const { createIssueFromErrorGroup } = await import('./errorIssue.service');
  try {
    return await createIssueFromErrorGroup({
      workspaceId: params.orgId,
      monitorProjectId: params.projectId,
      groupId: params.groupId,
      pmProjectId,
      user: { id: 'monitor-auto' },
    });
  } catch (err) {
    console.error('monitor auto ticket:', err);
    return null;
  }
}
