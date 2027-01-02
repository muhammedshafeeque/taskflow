import mongoose from 'mongoose';
import {
  MonitorAlertDelivery,
  MonitorAlertRule,
  MonitorErrorEvent,
  MonitorProject,
  MonitorUptimeSample,
  MONITOR_ALERT_TRIGGERS,
  type MonitorAlertTrigger,
} from './monitor.models';
import { MonitorApp, MonitorEnvironment } from './monitor.models';
import { assertProjectInWorkspace } from './setup.service';
import { requireWorkspaceId } from '../crm/crmWorkspace';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { User } from '../auth/user.model';
import { ApiError } from '../../utils/ApiError';
import { env } from '../../config/env';
import {
  escapeHtml,
  sendCustomerEmail,
  tfCta,
  tfDetailTable,
  tfEmailWrap,
} from '../../services/email.service';
import { sendWhatsappAlert } from './whatsappAlerts.service';
import { gate } from './incidents.service';
import { holdForMaintenance } from './maintenance.service';
import { deniedBurstMatch, failedLoginsMatch, newLocationMatches } from './security.service';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/i;

export type AlertEventKind =
  | 'logs'
  | 'errors'
  | 'http'
  | 'transactions'
  | 'vitals'
  | 'events'
  | 'releases'
  | 'uptime'
  | 'expiry'
  | 'heartbeat'
  | 'servers'
  | 'anomaly'
  | 'auth';

export type AlertContext = {
  kind: AlertEventKind;
  orgId: string;
  projectId: string;
  environmentId?: string;
  appId?: string;
  isNewErrorGroup?: boolean;
  /** A resolved error group that happened again (AUT-426: a regression always alerts). */
  isRegression?: boolean;
  fields: Record<string, string>;
};

function parseEmails(raw: unknown): string[] {
  const list = Array.isArray(raw)
    ? raw.map((v) => String(v))
    : String(raw ?? '')
        .split(/[,;\n]+/)
        .map((s) => s.trim());
  const out = [...new Set(list.map((s) => s.trim().toLowerCase()).filter((s) => EMAIL_RE.test(s)))];
  if (out.length > 20) throw new ApiError(400, 'At most 20 recipient emails');
  return out;
}

/** Only allow alerting emails that belong to active workspace members (or platform admins). */
async function assertRecipientsInWorkspace(workspaceId: string, recipients: string[]) {
  const orgId = requireWorkspaceId(workspaceId);
  const members = await OrganizationMember.find({ organization: orgId, status: 'active' })
    .select('user')
    .lean();
  const userIds = members.map((m) => m.user);
  const users = await User.find({
    $or: [{ _id: { $in: userIds } }, { role: 'admin' }],
  })
    .select('email')
    .lean();
  const allowed = new Set(users.map((u) => String(u.email || '').toLowerCase()).filter(Boolean));
  const rejected = recipients.filter((e) => !allowed.has(e));
  if (rejected.length) {
    throw new ApiError(400, `Recipients must be workspace members: ${rejected.join(', ')}`);
  }
}

function applyTemplate(tpl: string, vars: Record<string, string>) {
  return tpl.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => vars[key] ?? '');
}

function inCooldown(lastFiredAt: Date | undefined, minutes: number) {
  if (!lastFiredAt) return false;
  const ms = Math.max(1, minutes) * 60 * 1000;
  return Date.now() - new Date(lastFiredAt).getTime() < ms;
}

function matchesScope(rule: { environmentId?: unknown; appId?: unknown }, ctx: AlertContext) {
  if (rule.environmentId && String(rule.environmentId) !== String(ctx.environmentId || '')) return false;
  if (rule.appId && String(rule.appId) !== String(ctx.appId || '')) return false;
  return true;
}

/** cert_expiry (AUT-422): an invalid certificate, or a crossed threshold the rule asks for. Expired always counts. */
export function expiryMatches(c: Record<string, unknown>, fields: Record<string, string>): boolean {
  const kinds = Array.isArray(c.expiryKinds) && c.expiryKinds.length ? (c.expiryKinds as unknown[]).map(String) : ['ssl', 'domain'];
  if (!kinds.includes(fields.expiryKind || '')) return false;
  if (fields.invalid === 'true') return c.alertInvalid !== false;
  const wanted = Array.isArray(c.expiryDays) && c.expiryDays.length ? (c.expiryDays as unknown[]).map(Number) : [30, 14, 7, 1];
  const crossed = (fields.thresholds || '').split(',').filter(Boolean).map(Number);
  return crossed.some((t) => t === 0 || wanted.includes(t));
}

/** heartbeat_missed (AUT-423): late always alerts; fail pings and recoveries unless switched off. */
export function heartbeatMatches(c: Record<string, unknown>, fields: Record<string, string>): boolean {
  if (c.heartbeatId && String(c.heartbeatId) !== fields.heartbeatId) return false;
  if (fields.state === 'late') return true;
  if (fields.state === 'failed') return c.alertOnFail !== false;
  if (fields.state === 'recovered') return c.notifyRecovery !== false;
  return false;
}

/** anomaly (AUT-427): the rule's metrics, direction and sensitivity. */
export function anomalyMatches(c: Record<string, unknown>, fields: Record<string, string>): boolean {
  const metrics = Array.isArray(c.anomalyMetrics) && c.anomalyMetrics.length ? (c.anomalyMetrics as unknown[]).map(String) : ['requests', 'errors', 'failedHttp', 'avgDurationMs'];
  if (!metrics.includes(fields.metric)) return false;
  const direction = ['spike', 'drop'].includes(String(c.anomalyDirection)) ? String(c.anomalyDirection) : 'both';
  if (direction !== 'both' && direction !== fields.direction) return false;
  const sensitivity = ['low', 'medium', 'high'].includes(String(c.sensitivity)) ? String(c.sensitivity) : 'medium';
  return fields.sensitivity === sensitivity;
}

/** server_metric and server_silent (AUT-424). */
export function serverMatches(trigger: string, c: Record<string, unknown>, fields: Record<string, string>): boolean {
  if (trigger === 'server_silent') {
    if (fields.state === 'silent') return true;
    return fields.state === 'recovered' && c.notifyRecovery !== false;
  }
  if (fields.state !== 'high') return false;
  const metric = ['disk', 'cpu', 'memory'].includes(String(c.metric)) ? String(c.metric) : 'disk';
  if (fields.metric !== metric) return false;
  const limit = Number(c.thresholdPercent ?? 90);
  const forMinutes = metric === 'disk' ? 0 : Math.max(1, Number(c.forMinutes ?? 5));
  return Number(fields.value) >= limit && Number(fields.forMinutes || 0) >= forMinutes;
}

async function ruleMatches(rule: {
  trigger: string;
  conditions?: Record<string, unknown>;
}, ctx: AlertContext): Promise<boolean> {
  const c = (rule.conditions ?? {}) as Record<string, unknown>;
  const contains = String(c.messageContains || '').trim().toLowerCase();
  const msg = (ctx.fields.message || ctx.fields.url || ctx.fields.name || '').toLowerCase();
  if (contains && !msg.includes(contains)) return false;

  if (rule.trigger === 'error_new') return ctx.kind === 'errors' && Boolean(ctx.isNewErrorGroup);
  if (rule.trigger === 'error_spike') {
    if (ctx.kind !== 'errors') return false;
    const windowMinutes = Math.max(1, Number(c.windowMinutes ?? 5));
    const minCount = Math.max(1, Number(c.minCount ?? 10));
    const count = await MonitorErrorEvent.countDocuments({
      projectId: ctx.projectId,
      ...(ctx.appId ? { appId: ctx.appId } : {}),
      timestamp: { $gte: new Date(Date.now() - windowMinutes * 60 * 1000) },
    });
    return count >= minCount;
  }
  if (rule.trigger === 'log_level') {
    if (ctx.kind !== 'logs') return false;
    const levels = Array.isArray(c.logLevels)
      ? (c.logLevels as unknown[]).map((v) => String(v).toLowerCase())
      : ['error', 'fatal', 'warn'];
    return levels.includes((ctx.fields.level || '').toLowerCase());
  }
  if (rule.trigger === 'http_status') {
    if (ctx.kind !== 'http') return false;
    const status = Number(ctx.fields.status);
    if (!Number.isFinite(status)) return false;
    const min = Number(c.httpStatusMin ?? 500);
    const max = Number(c.httpStatusMax ?? 599);
    return status >= min && status <= max;
  }
  if (rule.trigger === 'transaction_slow') {
    if (ctx.kind !== 'transactions') return false;
    return Number(ctx.fields.durationMs) >= Number(c.durationMs ?? 2000);
  }
  if (rule.trigger === 'vital_threshold') {
    if (ctx.kind !== 'vitals') return false;
    const want = String(c.vitalName || 'lcp').toLowerCase();
    if ((ctx.fields.vitalName || '').toLowerCase() !== want) return false;
    // One page only, when the rule names a route (AUT-429); a trailing * matches everything under it.
    const page = String(c.page || '').trim();
    if (page && !(page.endsWith('*') ? (ctx.fields.page || '').startsWith(page.slice(0, -1)) : ctx.fields.page === page)) return false;
    return Number(ctx.fields.vitalValue) >= Number(c.vitalGte ?? 2500);
  }
  if (rule.trigger === 'event_name') {
    if (ctx.kind !== 'events') return false;
    const want = String(c.eventName || '').trim().toLowerCase();
    if (!want) return ctx.kind === 'events';
    return (ctx.fields.eventName || '').toLowerCase() === want;
  }
  if (rule.trigger === 'new_release') return ctx.kind === 'releases';
  if (rule.trigger === 'cert_expiry') return ctx.kind === 'expiry' && expiryMatches(c, ctx.fields);
  if (rule.trigger === 'heartbeat_missed') return ctx.kind === 'heartbeat' && heartbeatMatches(c, ctx.fields);
  if (rule.trigger === 'anomaly') return ctx.kind === 'anomaly' && anomalyMatches(c, ctx.fields);
  if (rule.trigger === 'server_metric' || rule.trigger === 'server_silent') return ctx.kind === 'servers' && serverMatches(rule.trigger, c, ctx.fields);
  // Security monitoring for client apps (AUT-434).
  if (rule.trigger === 'security_failed_logins') return ctx.kind === 'auth' && failedLoginsMatch(c, ctx);
  if (rule.trigger === 'security_new_location') return ctx.kind === 'auth' && newLocationMatches(c, ctx.fields);
  if (rule.trigger === 'security_http_burst') return ctx.kind === 'http' && deniedBurstMatch(c, ctx);
  if (rule.trigger === 'uptime_down') {
    if (ctx.kind !== 'uptime') return false;
    const streak = Math.max(1, Number(c.uptimeFailStreak ?? 1));
    if (streak <= 1) return ctx.fields.ok === 'false';
    const checkId = ctx.fields.checkId;
    if (!checkId) return ctx.fields.ok === 'false';
    const samples = await MonitorUptimeSample.find({ checkId })
      .sort({ timestamp: -1 })
      .limit(streak)
      .select('ok')
      .lean();
    return samples.length >= streak && samples.every((s) => s.ok === false);
  }
  return false;
}

async function resolveLabels(ctx: AlertContext) {
  const [project, environment, app] = await Promise.all([
    MonitorProject.findById(ctx.projectId).select('name key').lean(),
    ctx.environmentId ? MonitorEnvironment.findById(ctx.environmentId).select('name slug').lean() : null,
    ctx.appId ? MonitorApp.findById(ctx.appId).select('name kind').lean() : null,
  ]);
  return {
    project: project?.name || 'Monitor',
    projectKey: project?.key || '',
    environment: environment?.name || '',
    app: app?.name || '',
  };
}

function defaultHtml(vars: Record<string, string>, openUrl: string) {
  const rows = [
    { label: 'Project', value: vars.project },
    { label: 'Trigger', value: vars.trigger },
    { label: 'App', value: vars.app },
    { label: 'Environment', value: vars.environment },
    { label: 'Message', value: vars.message },
    { label: 'Level', value: vars.level },
    { label: 'URL', value: vars.url },
    { label: 'Status', value: vars.status },
    { label: 'Duration (ms)', value: vars.durationMs },
    { label: 'Release', value: vars.release },
    { label: 'Days left', value: vars.daysLeft },
    { label: 'Server', value: vars.host },
    { label: 'Page', value: vars.page },
  ].filter((r) => r.value);
  const inner = `<p style="font-size:16px;font-weight:600;margin:0 0 12px;color:#0f172a;">Monitor alert: ${escapeHtml(vars.trigger)}</p>
${tfDetailTable(rows)}
${tfCta(openUrl, 'Open in Monitor')}`;
  return tfEmailWrap(inner, 'red');
}

type FireableRule = {
  _id: unknown;
  taskflowOrganizationId: unknown;
  projectId: unknown;
  name: string;
  recipients: string[];
  channels?: { email?: boolean; whatsapp?: boolean };
  subjectTemplate?: string;
  bodyTemplate?: string;
  trigger: string;
  cooldownMinutes?: number;
  lastFiredAt?: Date;
};

/** Email is on unless a rule switches it off; WhatsApp only when a rule switches it on (AUT-421). */
export function ruleChannels(rule: { channels?: { email?: boolean; whatsapp?: boolean } }) {
  return { email: rule.channels?.email !== false, whatsapp: rule.channels?.whatsapp === true };
}

type Summary = { held: number; since: Date };

async function sendRuleEmail(rule: FireableRule, vars: Record<string, string>, openUrl: string, recipients: string[], summary?: Summary) {
  const subject = `${summary ? '[Still happening] ' : ''}${applyTemplate(rule.subjectTemplate || '[Monitor] {{project}} · {{trigger}}', vars)}`.slice(0, 200);
  const grouped = summary ? { stillHappening: true, groupedCount: summary.held } : {};
  const customBody = (rule.bodyTemplate || '').trim();
  const html = customBody
    ? tfEmailWrap(`<div style="white-space:pre-wrap;font-size:14px;color:#334155;">${escapeHtml(applyTemplate(customBody, vars))}</div>${tfCta(openUrl, 'Open in Monitor')}`, 'red')
    : defaultHtml(vars, openUrl);
  try {
    for (const to of recipients) {
      await sendCustomerEmail(to, subject, html);
    }
    await MonitorAlertDelivery.create({
      taskflowOrganizationId: rule.taskflowOrganizationId,
      projectId: rule.projectId,
      ruleId: rule._id,
      channel: 'email',
      trigger: rule.trigger,
      subject,
      recipients,
      summary: (vars.message || vars.url || vars.eventName || vars.trigger).slice(0, 500),
      ok: true,
      ...grouped,
      timestamp: new Date(),
    });
    return { ok: true as const };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'send failed';
    await MonitorAlertDelivery.create({
      taskflowOrganizationId: rule.taskflowOrganizationId,
      projectId: rule.projectId,
      ruleId: rule._id,
      channel: 'email',
      trigger: rule.trigger,
      subject,
      recipients,
      summary: message.slice(0, 500),
      ok: false,
      error: message.slice(0, 500),
      ...grouped,
      timestamp: new Date(),
    });
    return { ok: false as const, error: message };
  }
}

async function fireRule(rule: FireableRule, ctx: AlertContext, labels: Record<string, string>, opts: { test?: boolean; summary?: Summary } = {}) {
  // A summary is due on its own schedule, so cooldown does not hold it back.
  if (!opts.summary && inCooldown(rule.lastFiredAt, rule.cooldownMinutes ?? 15)) return;
  const channels = ruleChannels(rule);
  const recipients = channels.email ? parseEmails(rule.recipients) : [];
  if (recipients.length === 0 && !channels.whatsapp) return;

  const appUrl = (env.appUrl || env.frontendUrl || '').replace(/\/+$/, '');
  const openUrl = `${appUrl}/monitor/${ctx.projectId}`;
  const vars: Record<string, string> = {
    ...ctx.fields,
    ...labels,
    trigger: rule.trigger,
    rule: rule.name,
    projectId: ctx.projectId,
    openUrl,
  };
  if (opts.summary) {
    const n = opts.summary.held;
    vars.message = `Still happening: ${n} more time${n === 1 ? '' : 's'} since ${opts.summary.since.toUTCString()}. ${vars.message ?? ''}`.trim();
  }

  const errors: string[] = [];
  let delivered = false;
  if (recipients.length) {
    const r = await sendRuleEmail(rule, vars, openUrl, recipients, opts.summary);
    if (r.ok) delivered = true;
    else errors.push(r.error);
  }
  if (channels.whatsapp) {
    try {
      const r = await sendWhatsappAlert({
        projectId: ctx.projectId,
        trigger: rule.trigger,
        summary: `${rule.name}: ${vars.message || vars.url || vars.eventName || vars.trigger}`.slice(0, 500),
        app: labels.app,
        environment: labels.environment,
        link: openUrl,
        ruleId: String(rule._id),
        test: opts.test,
      });
      if (r.sent > 0 || r.heldBack > 0) delivered = true;
      if (r.failed > 0) errors.push(`${r.failed} WhatsApp message${r.failed === 1 ? '' : 's'} failed`);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : 'WhatsApp send failed');
    }
  }
  await MonitorAlertRule.updateOne(
    { _id: rule._id },
    delivered
      ? { $set: { lastFiredAt: new Date(), lastError: errors.join('; ').slice(0, 500) }, $inc: { fireCount: 1 } }
      : { $set: { lastError: errors.join('; ').slice(0, 500) } }
  );
}

/** Which Monitor signals go onto configuration items (AUT-208): uptime failures and new or returning errors. */
function cmdbSignal(ctx: AlertContext): { kind: string; key: string; summary: string } | null {
  if (ctx.kind === 'uptime' && ctx.fields.ok === 'false') {
    return { kind: 'uptime', key: `uptime:${ctx.fields.checkId ?? ''}`, summary: `Uptime check failed: ${ctx.fields.url ?? ''} ${ctx.fields.message ?? ''}`.trim() };
  }
  if (ctx.kind === 'errors' && ctx.isNewErrorGroup) {
    return { kind: 'error', key: `error:${ctx.fields.fingerprint ?? ''}`, summary: `New error: ${ctx.fields.message ?? ctx.fields.type ?? 'error'}`.slice(0, 300) };
  }
  return null;
}

function toCmdb(ctx: AlertContext, signal: { kind: string; key: string; summary: string }) {
  void import('../assets/cmdb/cmdbTickets')
    .then((m) => m.attachMonitorSignalSoon({ orgId: ctx.orgId, appId: ctx.appId, environmentId: ctx.environmentId, ...signal }))
    .catch((err) => console.error('monitor → cmdb:', err));
}

export function evaluateMonitorAlerts(ctx: AlertContext): void {
  void (async () => {
    // A maintenance window holds every alert for what it covers (AUT-433).
    if (await holdForMaintenance(ctx.projectId, { environmentId: ctx.environmentId, appId: ctx.appId, checkId: ctx.fields.checkId })) return;
    const signal = cmdbSignal(ctx);
    if (signal) toCmdb(ctx, signal);
    const rules = await MonitorAlertRule.find({
      projectId: ctx.projectId,
      enabled: true,
    }).lean();
    if (rules.length === 0) return;
    const labels = await resolveLabels(ctx);
    for (const rule of rules) {
      if (!matchesScope(rule, ctx)) continue;
      if (!(await ruleMatches(rule, ctx))) continue;
      // One alert per incident (AUT-426): the same problem alerts once, then as a periodic summary.
      const decision = await gate(rule, ctx);
      if (decision.action === 'hold') continue;
      await fireRule(rule, ctx, labels, decision.action === 'summary' ? { summary: { held: decision.held, since: decision.since } } : {});
      // An alert rule that fires is put on the items mapped to the app or environment too (AUT-208).
      if (!signal) toCmdb(ctx, { kind: 'alert', key: `rule:${String(rule._id)}`, summary: `Alert: ${rule.name} (${rule.trigger})` });
    }
  })().catch((err) => console.error('monitor alerts:', err));
}

export async function listAlertRules(workspaceId: string | null | undefined, projectId: string) {
  await assertProjectInWorkspace(projectId, requireWorkspaceId(workspaceId));
  return MonitorAlertRule.find({ projectId }).sort({ createdAt: -1 }).lean();
}

export async function listAlertDeliveries(workspaceId: string | null | undefined, projectId: string, ruleId?: string) {
  await assertProjectInWorkspace(projectId, requireWorkspaceId(workspaceId));
  return MonitorAlertDelivery.find({
    projectId,
    ...(ruleId ? { ruleId } : {}),
  })
    .sort({ timestamp: -1 })
    .limit(100)
    .lean();
}

function normalizeGrouping(raw: unknown) {
  const g = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const mins = (v: unknown, d: number) => Math.min(24 * 60, Math.max(5, Number.isFinite(Number(v)) ? Math.round(Number(v)) : d));
  return { enabled: g.enabled !== false, summaryMinutes: mins(g.summaryMinutes, 60), quietMinutes: mins(g.quietMinutes, 60) };
}

function normalizeAutoTicket(raw: unknown) {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const pm = a.pmProjectId ? String(a.pmProjectId) : '';
  if (pm && !mongoose.Types.ObjectId.isValid(pm)) throw new ApiError(400, 'Choose a project for automatic tickets');
  return {
    enabled: a.enabled === true,
    minCount: Math.min(100_000, Math.max(1, Number.isFinite(Number(a.minCount)) ? Math.round(Number(a.minCount)) : 10)),
    ...(pm ? { pmProjectId: pm } : {}),
  };
}

function normalizeRuleBody(input: Record<string, unknown>) {
  const trigger = String(input.trigger || '') as MonitorAlertTrigger;
  if (!MONITOR_ALERT_TRIGGERS.includes(trigger)) throw new ApiError(400, 'Invalid trigger');
  const name = String(input.name ?? '').trim();
  if (!name) throw new ApiError(400, 'Name is required');
  const recipients = parseEmails(input.recipients);
  const rawChannels = (input.channels && typeof input.channels === 'object' ? input.channels : {}) as Record<string, unknown>;
  const channels = { email: rawChannels.email !== false, whatsapp: rawChannels.whatsapp === true };
  if (!channels.email && !channels.whatsapp) throw new ApiError(400, 'Turn on email or WhatsApp for this rule');
  if (channels.email && recipients.length === 0) throw new ApiError(400, 'At least one valid recipient email is required');
  const conditions = (input.conditions && typeof input.conditions === 'object' ? input.conditions : {}) as Record<
    string,
    unknown
  >;
  return {
    name,
    enabled: input.enabled !== false,
    trigger,
    environmentId: input.environmentId ? new mongoose.Types.ObjectId(String(input.environmentId)) : undefined,
    appId: input.appId ? new mongoose.Types.ObjectId(String(input.appId)) : undefined,
    recipients: channels.email ? recipients : [],
    channels,
    grouping: normalizeGrouping(input.grouping),
    autoTicket: normalizeAutoTicket(input.autoTicket),
    cooldownMinutes: Math.max(1, Number(input.cooldownMinutes ?? 15)),
    subjectTemplate: String(input.subjectTemplate ?? '[Monitor] {{project}} · {{trigger}}').slice(0, 200),
    bodyTemplate: String(input.bodyTemplate ?? '').slice(0, 8000),
    conditions,
  };
}

export async function createAlertRule(
  workspaceId: string | null | undefined,
  projectId: string,
  input: Record<string, unknown>
) {
  const project = await assertProjectInWorkspace(projectId, requireWorkspaceId(workspaceId));
  const body = normalizeRuleBody(input);
  await assertRecipientsInWorkspace(requireWorkspaceId(workspaceId), body.recipients);
  const doc = await MonitorAlertRule.create({
    taskflowOrganizationId: (project as { taskflowOrganizationId: unknown }).taskflowOrganizationId,
    projectId,
    ...body,
  });
  return doc.toObject();
}

export async function updateAlertRule(
  workspaceId: string | null | undefined,
  projectId: string,
  alertId: string,
  input: Record<string, unknown>
) {
  await assertProjectInWorkspace(projectId, requireWorkspaceId(workspaceId));
  const body = normalizeRuleBody(input);
  await assertRecipientsInWorkspace(requireWorkspaceId(workspaceId), body.recipients);
  const doc = await MonitorAlertRule.findOneAndUpdate(
    { _id: alertId, projectId },
    { $set: { ...body, environmentId: body.environmentId ?? null, appId: body.appId ?? null } },
    { new: true }
  ).lean();
  if (!doc) throw new ApiError(404, 'Alert rule not found');
  return doc;
}

export async function deleteAlertRule(
  workspaceId: string | null | undefined,
  projectId: string,
  alertId: string
) {
  await assertProjectInWorkspace(projectId, requireWorkspaceId(workspaceId));
  const res = await MonitorAlertRule.deleteOne({ _id: alertId, projectId });
  if (!res.deletedCount) throw new ApiError(404, 'Alert rule not found');
  return { ok: true };
}

export async function testAlertRule(
  workspaceId: string | null | undefined,
  projectId: string,
  alertId: string
) {
  await assertProjectInWorkspace(projectId, requireWorkspaceId(workspaceId));
  const rule = await MonitorAlertRule.findOne({ _id: alertId, projectId }).lean();
  if (!rule) throw new ApiError(404, 'Alert rule not found');
  const ctx: AlertContext = {
    kind: 'logs',
    orgId: String(rule.taskflowOrganizationId),
    projectId,
    environmentId: rule.environmentId ? String(rule.environmentId) : undefined,
    appId: rule.appId ? String(rule.appId) : undefined,
    fields: {
      message: 'Test notification from Monitor alert rules',
      level: 'info',
      trigger: rule.trigger,
    },
  };
  const labels = await resolveLabels(ctx);
  await fireRule({ ...rule, lastFiredAt: undefined, cooldownMinutes: 0 }, ctx, labels, { test: true });
  return { ok: true };
}
