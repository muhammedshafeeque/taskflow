import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { User } from '../auth/user.model';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { paWhatsappEnabled, sendPaWhatsappText } from '../../services/paWhatsapp.service';
import { appLink } from '../../config/links';
import {
  MONITOR_ALERT_TRIGGERS,
  MonitorAlertDelivery,
  MonitorProject,
  MonitorWhatsappCounter,
  type IMonitorWhatsappAlerts,
  type MonitorWhatsappEditors,
} from './monitor.models';

const M = TASK_FLOW_PERMISSIONS.TASKFLOW.MONITOR;

/**
 * WhatsApp alerts for Monitor (AUT-421). One configuration per Monitor project says which chats get alerts, which
 * triggers each chat gets, who may change the settings, and how many messages may go out per hour. Alert rules with
 * the WhatsApp channel, and tickets raised from error groups, send through the PA bot's admin API. The bot only
 * sends; its AI and reply handling are not involved.
 */

/** Events that are not alert-rule triggers but can still go to WhatsApp. */
export const WHATSAPP_EXTRA_TRIGGERS = ['issue_created'] as const;
export const WHATSAPP_TRIGGERS: readonly string[] = [...MONITOR_ALERT_TRIGGERS, ...WHATSAPP_EXTRA_TRIGGERS];

/** Chosen defaults: new errors and regressions, outages and raised tickets; noisy log and HTTP triggers stay off. */
export const DEFAULT_WHATSAPP_TRIGGERS = ['error_new', 'uptime_down', 'issue_created'];
export const DEFAULT_MAX_PER_HOUR_PER_RECIPIENT = 10;
export const DEFAULT_MAX_PER_HOUR_PROJECT = 30;
const MAX_RECIPIENTS = 20;

export const TRIGGER_LABELS: Record<string, string> = {
  error_new: 'New error or regression',
  error_spike: 'Error spike',
  log_level: 'Log level',
  http_status: 'HTTP status',
  transaction_slow: 'Slow transaction',
  vital_threshold: 'Web vital',
  uptime_down: 'Uptime down',
  event_name: 'Custom event',
  new_release: 'New release',
  cert_expiry: 'Certificate or domain expiry',
  heartbeat_missed: 'Job heartbeat late or failed',
  server_metric: 'Server disk, CPU or memory high',
  server_silent: 'Server stopped reporting',
  anomaly: 'Unusual traffic, errors or speed',
  security_failed_logins: 'Repeated failed logins',
  security_new_location: 'Sign-in from a new country or IP range',
  security_http_burst: 'Burst of 401 or 403 from one IP',
  issue_created: 'Ticket raised from an error',
};

/**
 * Turns a phone number or chat id into the chat id the bot takes. Numbers need their country code
 * (+91 98765 43210 → 919876543210@c.us); group (@g.us) and @lid ids are kept as they are.
 */
export function normalizeChatId(raw: unknown): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const at = s.match(/^([0-9A-Za-z.\-_]+)@(c\.us|g\.us|lid|s\.whatsapp\.net)$/i);
  if (at) {
    const domain = at[2].toLowerCase();
    if (domain === 's.whatsapp.net') return /^\d{8,15}$/.test(at[1]) ? `${at[1]}@c.us` : null;
    if (domain === 'c.us') return /^\d{8,15}$/.test(at[1]) ? `${at[1]}@c.us` : null;
    return `${at[1]}@${domain}`;
  }
  if (!/^\+?[\d\s().-]+$/.test(s)) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return null;
  return `${digits}@c.us`;
}

/** Shows a chat id the way people write it: +919876543210 for a number, the id itself for a group. */
export function displayChatId(chatId: string): string {
  const m = chatId.match(/^(\d+)@c\.us$/);
  return m ? `+${m[1]}` : chatId;
}

export type WhatsappAlertSettings = {
  enabled: boolean;
  recipients: Array<{ _id?: string; label: string; chatId: string; number: string; triggers: string[]; enabled: boolean }>;
  defaultTriggers: string[];
  editors: MonitorWhatsappEditors;
  editorUserIds: string[];
  editorsResolved: Array<{ _id: string; name: string; email?: string }>;
  maxPerHourPerRecipient: number;
  maxPerHourProject: number;
  reportHeldBack: boolean;
  botConnected: boolean;
  availableTriggers: Array<{ id: string; label: string }>;
  canEdit?: boolean;
  updatedAt?: Date | null;
};

type Stored = Partial<IMonitorWhatsappAlerts> | undefined;

export function effectiveSettings(stored: Stored) {
  const defaults = stored?.defaultTriggers?.length ? stored.defaultTriggers : DEFAULT_WHATSAPP_TRIGGERS;
  return {
    enabled: Boolean(stored?.enabled),
    recipients: (stored?.recipients ?? []).map((r) => ({
      _id: r._id ? String(r._id) : undefined,
      label: r.label ?? '',
      chatId: r.chatId,
      triggers: r.triggers ?? [],
      enabled: r.enabled !== false,
    })),
    defaultTriggers: [...defaults],
    editors: (stored?.editors ?? 'alert_managers') as MonitorWhatsappEditors,
    editorUserIds: (stored?.editorUserIds ?? []).map(String),
    maxPerHourPerRecipient: stored?.maxPerHourPerRecipient ?? DEFAULT_MAX_PER_HOUR_PER_RECIPIENT,
    maxPerHourProject: stored?.maxPerHourProject ?? DEFAULT_MAX_PER_HOUR_PROJECT,
    reportHeldBack: stored?.reportHeldBack !== false,
  };
}

/** The chats that should get a message for a trigger, in the order they were added. */
export function recipientsForTrigger(stored: Stored, trigger: string): string[] {
  const s = effectiveSettings(stored);
  if (!s.enabled) return [];
  const chats = s.recipients
    .filter((r) => r.enabled)
    .filter((r) => (r.triggers.length ? r.triggers : s.defaultTriggers).includes(trigger))
    .map((r) => r.chatId);
  return [...new Set(chats)];
}

export type Actor = { id: string; permissions?: string[] };

/**
 * Whether someone may change the settings. The route already requires alert.manage; `editors` can narrow that to
 * people who also manage the Monitor project, or to a list of people. Project managers can always edit, so nobody
 * locks the project out, and only they may change who else can.
 */
export function canEditSettings(stored: Stored, actor: Actor): boolean {
  const perms = actor.permissions ?? [];
  if (userHasPermission(perms, M.PROJECT.MANAGE)) return true;
  if (!userHasPermission(perms, M.ALERT.MANAGE)) return false;
  const s = effectiveSettings(stored);
  if (s.editors === 'alert_managers') return true;
  if (s.editors === 'listed_users') return s.editorUserIds.includes(String(actor.id));
  return false;
}

function hourBucket(now = new Date()) {
  return now.toISOString().slice(0, 13);
}

function isDuplicateKey(err: unknown) {
  return Boolean(err && typeof err === 'object' && (err as { code?: number }).code === 11000);
}

/** Takes one slot under a cap for this hour. Returns false when the cap is reached. */
async function takeSlot(key: string, cap: number): Promise<boolean> {
  // Make sure the counter exists, then take a slot only while it is under the cap, in one step.
  await MonitorWhatsappCounter.updateOne({ key }, { $setOnInsert: { key, sent: 0, held: 0, createdAt: new Date() } }, { upsert: true }).catch((err) => {
    if (!isDuplicateKey(err)) throw err;
  });
  const taken = await MonitorWhatsappCounter.findOneAndUpdate({ key, sent: { $lt: cap } }, { $inc: { sent: 1 } }, { new: true }).lean();
  return Boolean(taken);
}

async function giveBackSlot(key: string) {
  await MonitorWhatsappCounter.updateOne({ key, sent: { $gt: 0 } }, { $inc: { sent: -1 } });
}

async function noteHeld(projectId: string, chatId: string) {
  await MonitorWhatsappCounter.updateOne(
    { key: `${projectId}|${chatId}|held` },
    { $inc: { held: 1 }, $set: { createdAt: new Date() } },
    { upsert: true }
  );
}

async function takeHeld(projectId: string, chatId: string): Promise<number> {
  const prev = await MonitorWhatsappCounter.findOneAndUpdate(
    { key: `${projectId}|${chatId}|held`, held: { $gt: 0 } },
    { $set: { held: 0 } },
    { new: false }
  ).lean();
  return prev?.held ?? 0;
}

export function formatWhatsappAlert(input: {
  project: string;
  trigger: string;
  summary: string;
  app?: string;
  environment?: string;
  link: string;
  heldBack?: number;
}): string {
  const lines = [
    `🚨 ${input.project} · ${TRIGGER_LABELS[input.trigger] ?? input.trigger}`,
    input.summary.trim().slice(0, 600),
  ];
  const where = [input.app, input.environment].filter(Boolean).join(' · ');
  if (where) lines.push(where);
  lines.push(input.link);
  if (input.heldBack && input.heldBack > 0) {
    lines.push(`(${input.heldBack} earlier alert${input.heldBack === 1 ? ' was' : 's were'} held back by the hourly limit.)`);
  }
  return lines.filter(Boolean).join('\n');
}

export type WhatsappSendInput = {
  projectId: string;
  trigger: string;
  summary: string;
  app?: string;
  environment?: string;
  link: string;
  ruleId?: string;
  /** Tests send to every enabled chat, whatever its triggers, and skip the hourly cap. */
  test?: boolean;
};

/** Sends one alert to the chats that subscribe to its trigger, within the hourly caps, and records each delivery. */
export async function sendWhatsappAlert(input: WhatsappSendInput): Promise<{ sent: number; heldBack: number; failed: number }> {
  const project = await MonitorProject.findById(input.projectId).select('taskflowOrganizationId name whatsappAlerts').lean();
  if (!project) return { sent: 0, heldBack: 0, failed: 0 };
  const stored = project.whatsappAlerts as unknown as Stored;
  const s = effectiveSettings(stored);
  const chats = input.test
    ? [...new Set(s.recipients.filter((r) => r.enabled).map((r) => r.chatId))]
    : recipientsForTrigger(stored, input.trigger);
  if (!chats.length) return { sent: 0, heldBack: 0, failed: 0 };

  const hour = hourBucket();
  let sent = 0;
  let heldBack = 0;
  let failed = 0;
  for (const chatId of chats) {
    const projectKey = `${input.projectId}|*|${hour}`;
    const chatKey = `${input.projectId}|${chatId}|${hour}`;
    if (!input.test) {
      const projectOk = await takeSlot(projectKey, s.maxPerHourProject);
      const chatOk = projectOk && (await takeSlot(chatKey, s.maxPerHourPerRecipient));
      if (!chatOk) {
        if (projectOk) await giveBackSlot(projectKey);
        heldBack += 1;
        if (s.reportHeldBack) await noteHeld(input.projectId, chatId);
        continue;
      }
    }
    const held = !input.test && s.reportHeldBack ? await takeHeld(input.projectId, chatId) : 0;
    const text = formatWhatsappAlert({
      project: project.name,
      trigger: input.trigger,
      summary: input.test ? `Test message from Monitor WhatsApp alerts. ${input.summary}`.trim() : input.summary,
      app: input.app,
      environment: input.environment,
      link: input.link,
      heldBack: held,
    });
    let ok = true;
    let error: string | undefined;
    try {
      await sendPaWhatsappText(chatId, text);
      sent += 1;
    } catch (err) {
      ok = false;
      failed += 1;
      error = (err instanceof Error ? err.message : 'send failed').slice(0, 500);
      // A message that never went out should still be reported next time.
      if (held > 0) {
        await MonitorWhatsappCounter.updateOne({ key: `${input.projectId}|${chatId}|held` }, { $inc: { held } }, { upsert: true });
      }
    }
    await MonitorAlertDelivery.create({
      taskflowOrganizationId: project.taskflowOrganizationId,
      projectId: project._id,
      ...(input.ruleId && mongoose.Types.ObjectId.isValid(input.ruleId) ? { ruleId: input.ruleId } : {}),
      channel: 'whatsapp',
      trigger: input.trigger,
      subject: `WhatsApp · ${TRIGGER_LABELS[input.trigger] ?? input.trigger}`,
      recipients: [displayChatId(chatId)],
      summary: (ok ? input.summary : error ?? '').slice(0, 500),
      ok,
      error,
      heldBack: held,
      timestamp: new Date(),
    });
  }
  if (heldBack > 0) {
    await MonitorAlertDelivery.create({
      taskflowOrganizationId: project.taskflowOrganizationId,
      projectId: project._id,
      ...(input.ruleId && mongoose.Types.ObjectId.isValid(input.ruleId) ? { ruleId: input.ruleId } : {}),
      channel: 'whatsapp',
      trigger: input.trigger,
      subject: `WhatsApp · held back by the hourly limit`,
      recipients: [],
      summary: input.summary.slice(0, 500),
      ok: true,
      heldBack,
      timestamp: new Date(),
    });
  }
  return { sent, heldBack, failed };
}

/** A Monitor ticket was raised from an error group: tell the chats that want `issue_created`. */
export function notifyWhatsappIssueRaised(params: {
  monitorProjectId: string;
  issueKey?: string;
  message: string;
  groupId: string;
}): void {
  const link = `${appLink()}/monitor/${params.monitorProjectId}/errors?group=${params.groupId}`;
  void sendWhatsappAlert({
    projectId: params.monitorProjectId,
    trigger: 'issue_created',
    summary: `${params.issueKey ? `${params.issueKey}: ` : ''}${params.message}`.slice(0, 500),
    link,
  }).catch((err) => console.error('monitor whatsapp (issue):', err));
}

async function resolveEditors(ids: string[]) {
  if (!ids.length) return [];
  const users = await User.find({ _id: { $in: ids } }).select('name email').lean();
  return ids.map((id) => {
    const u = users.find((x) => String(x._id) === id);
    return { _id: id, name: u?.name ?? 'Unknown', email: u?.email };
  });
}

function toView(stored: Stored, canEdit?: boolean): Omit<WhatsappAlertSettings, 'editorsResolved'> {
  const s = effectiveSettings(stored);
  return {
    ...s,
    recipients: s.recipients.map((r) => ({ ...r, number: displayChatId(r.chatId) })),
    botConnected: paWhatsappEnabled(),
    availableTriggers: WHATSAPP_TRIGGERS.map((id) => ({ id, label: TRIGGER_LABELS[id] ?? id })),
    ...(canEdit === undefined ? {} : { canEdit }),
    updatedAt: stored?.updatedAt ?? null,
  };
}

async function loadProject(workspaceId: string | null | undefined, projectId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.Types.ObjectId.isValid(projectId)) throw new ApiError(404, 'Monitor project not found');
  const project = await MonitorProject.findOne({ _id: projectId, taskflowOrganizationId: orgOid }).select('whatsappAlerts taskflowOrganizationId').lean();
  if (!project) throw new ApiError(404, 'Monitor project not found');
  return project;
}

export async function getWhatsappAlertSettings(
  workspaceId: string | null | undefined,
  projectId: string,
  actor?: Actor
): Promise<WhatsappAlertSettings> {
  const project = await loadProject(workspaceId, projectId);
  const stored = project.whatsappAlerts as unknown as Stored;
  const view = toView(stored, actor ? canEditSettings(stored, actor) : undefined);
  return { ...view, editorsResolved: await resolveEditors(view.editorUserIds) };
}

function triggerList(raw: unknown, field: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new ApiError(400, `${field} must be a list of triggers`);
  const list = [...new Set(raw.map((t) => String(t).trim()).filter(Boolean))];
  const bad = list.filter((t) => !WHATSAPP_TRIGGERS.includes(t));
  if (bad.length) throw new ApiError(400, `Unknown trigger in ${field}: ${bad.join(', ')}`);
  return list;
}

function capNumber(raw: unknown, field: string, max: number): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new ApiError(400, `${field} must be a whole number from 1 to ${max}`);
  return n;
}

export type WhatsappSettingsInput = {
  enabled?: boolean;
  recipients?: Array<{ label?: string; number?: string; chatId?: string; triggers?: string[]; enabled?: boolean }>;
  defaultTriggers?: string[];
  editors?: MonitorWhatsappEditors;
  editorUserIds?: string[];
  maxPerHourPerRecipient?: number;
  maxPerHourProject?: number;
  reportHeldBack?: boolean;
};

/** Changes the settings. Only fields that are sent change; `recipients` replaces the whole list. */
export async function updateWhatsappAlertSettings(
  workspaceId: string | null | undefined,
  projectId: string,
  input: WhatsappSettingsInput,
  actor: Actor
): Promise<WhatsappAlertSettings> {
  const orgId = requireWorkspaceId(workspaceId);
  const project = await loadProject(orgId, projectId);
  const stored = project.whatsappAlerts as unknown as Stored;
  if (!canEditSettings(stored, actor)) {
    throw new ApiError(403, 'You cannot change WhatsApp alert settings for this project');
  }
  const $set: Record<string, unknown> = {};
  if (input.enabled !== undefined) $set['whatsappAlerts.enabled'] = Boolean(input.enabled);
  if (input.recipients !== undefined) {
    if (!Array.isArray(input.recipients)) throw new ApiError(400, 'recipients must be a list');
    if (input.recipients.length > MAX_RECIPIENTS) throw new ApiError(400, `At most ${MAX_RECIPIENTS} WhatsApp recipients`);
    const seen = new Set<string>();
    $set['whatsappAlerts.recipients'] = input.recipients.map((r, i) => {
      const chatId = normalizeChatId(r.chatId ?? r.number);
      if (!chatId) throw new ApiError(400, `Recipient ${i + 1}: enter a number with its country code, such as +91 98765 43210, or a chat id`);
      if (seen.has(chatId)) throw new ApiError(400, `Recipient ${i + 1}: ${displayChatId(chatId)} is listed twice`);
      seen.add(chatId);
      return {
        label: String(r.label ?? '').trim().slice(0, 80),
        chatId,
        triggers: triggerList(r.triggers, `recipient ${i + 1} triggers`),
        enabled: r.enabled !== false,
      };
    });
  }
  if (input.defaultTriggers !== undefined) {
    const list = triggerList(input.defaultTriggers, 'defaultTriggers');
    if (!list.length) throw new ApiError(400, 'Choose at least one default trigger');
    $set['whatsappAlerts.defaultTriggers'] = list;
  }
  const changesEditors = input.editors !== undefined || input.editorUserIds !== undefined;
  if (changesEditors && !userHasPermission(actor.permissions ?? [], M.PROJECT.MANAGE)) {
    throw new ApiError(403, 'Only people who manage this Monitor project can change who edits WhatsApp alerts');
  }
  if (input.editors !== undefined) {
    if (!['alert_managers', 'project_managers', 'listed_users'].includes(input.editors)) {
      throw new ApiError(400, 'editors must be alert_managers, project_managers or listed_users');
    }
    $set['whatsappAlerts.editors'] = input.editors;
  }
  if (input.editorUserIds !== undefined) {
    if (!Array.isArray(input.editorUserIds)) throw new ApiError(400, 'editorUserIds must be a list of user ids');
    const ids = [...new Set(input.editorUserIds.map(String).filter((id) => mongoose.Types.ObjectId.isValid(id)))].slice(0, 50);
    const members = await OrganizationMember.find({ organization: toOrgOid(orgId), user: { $in: ids }, status: 'active' }).distinct('user');
    const allowed = new Set(members.map(String));
    const rejected = ids.filter((id) => !allowed.has(id));
    if (rejected.length) throw new ApiError(400, 'Editors must be active workspace members');
    $set['whatsappAlerts.editorUserIds'] = ids.map((id) => new mongoose.Types.ObjectId(id));
  }
  if (input.maxPerHourPerRecipient !== undefined) {
    $set['whatsappAlerts.maxPerHourPerRecipient'] = capNumber(input.maxPerHourPerRecipient, 'maxPerHourPerRecipient', 200);
  }
  if (input.maxPerHourProject !== undefined) {
    $set['whatsappAlerts.maxPerHourProject'] = capNumber(input.maxPerHourProject, 'maxPerHourProject', 1000);
  }
  if (input.reportHeldBack !== undefined) $set['whatsappAlerts.reportHeldBack'] = Boolean(input.reportHeldBack);
  if (Object.keys($set).length) {
    $set['whatsappAlerts.updatedAt'] = new Date();
    if (mongoose.Types.ObjectId.isValid(actor.id)) $set['whatsappAlerts.updatedBy'] = new mongoose.Types.ObjectId(actor.id);
    await MonitorProject.updateOne({ _id: project._id }, { $set });
  }
  return getWhatsappAlertSettings(orgId, projectId, actor);
}

export async function testWhatsappAlerts(workspaceId: string | null | undefined, projectId: string, actor: Actor) {
  const project = await loadProject(workspaceId, projectId);
  if (!canEditSettings(project.whatsappAlerts as unknown as Stored, actor)) {
    throw new ApiError(403, 'You cannot send WhatsApp test alerts for this project');
  }
  if (!paWhatsappEnabled()) throw new ApiError(400, 'The WhatsApp bot is not connected to this server');
  const s = effectiveSettings(project.whatsappAlerts as unknown as Stored);
  if (!s.recipients.some((r) => r.enabled)) throw new ApiError(400, 'Add a WhatsApp number first');
  return sendWhatsappAlert({
    projectId,
    trigger: 'error_new',
    summary: '',
    link: `${appLink()}/monitor/${projectId}/alerts`,
    test: true,
  });
}
