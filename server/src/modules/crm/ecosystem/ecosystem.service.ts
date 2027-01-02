import crypto from 'crypto';
import mongoose from 'mongoose';
import { CrmWebhook } from '../models/crmWebhook.model';
import { CrmWebhookDelivery } from '../models/crmWebhookDelivery.model';
import { ApiError } from '../../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { assertSafeOutboundUrl } from '../../../utils/safeUrl';
import { signatureHeaders } from '../../webhooks/signatureHeaders';
import { PRODUCT_NAME } from '../../../config/brand';

/**
 * AUT-442: every event sent to a workspace webhook is stored as a delivery, so it can be seen, retried and sent
 * again. A failed delivery is tried again after growing gaps; the retries are stored in the database, so they
 * survive a restart. A webhook that keeps failing is paused and the person who added it is told.
 */

/** Minutes to wait before each retry. The first attempt is right away, so a delivery has up to 7 attempts. */
export const RETRY_DELAYS_MINUTES = [1, 5, 30, 120, 360, 720];
/** Failed attempts in a row after which the webhook is paused. */
export function pauseAfterFailures(): number {
  return Math.max(1, Number(process.env.WEBHOOK_PAUSE_AFTER_FAILURES) || 20);
}
/** How long a claimed delivery is held before another run may try it (a crash mid-request). */
const CLAIM_MS = 2 * 60 * 1000;
/** How long a delivery for a paused webhook waits before it is looked at again. */
const PAUSED_WAIT_MS = 15 * 60 * 1000;
const TIMEOUT_MS = 10_000;
const KEEP_RESPONSE_CHARS = 500;

export const TEST_EVENT = 'webhook.test';

type Ws = string | null | undefined;

type HookLike = { _id: unknown; url: string; secret: string; enabled: boolean; taskflowOrganizationId: unknown };
type DeliveryLike = { _id: unknown; body: string; event: string };

function oid(id: string, what: string) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, `${what} not found`);
  return new mongoose.Types.ObjectId(id);
}

function userOid(userId?: string | null) {
  return userId && mongoose.isValidObjectId(userId) ? new mongoose.Types.ObjectId(userId) : null;
}

function safeUrl(raw: unknown): string {
  try {
    return assertSafeOutboundUrl(String(raw ?? ''), 'Webhook URL');
  } catch (err) {
    throw new ApiError(400, err instanceof Error ? err.message : 'Invalid webhook URL');
  }
}

function cleanEvents(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.map((e) => String(e).trim()).filter(Boolean))];
}

export async function listWebhooks(workspaceId: Ws) {
  const orgId = requireWorkspaceId(workspaceId);
  return CrmWebhook.find({ taskflowOrganizationId: toOrgOid(orgId) })
    .select('-secret')
    .sort({ createdAt: -1 })
    .lean();
}

export async function createWebhook(workspaceId: Ws, input: Record<string, unknown>, userId?: string | null) {
  const orgId = requireWorkspaceId(workspaceId);
  const url = safeUrl(input.url);
  const doc = await CrmWebhook.create({
    taskflowOrganizationId: toOrgOid(orgId),
    name: String(input.name ?? 'Webhook').trim() || 'Webhook',
    url,
    events: cleanEvents(input.events),
    secret: crypto.randomBytes(24).toString('hex'),
    enabled: true,
    createdBy: userOid(userId),
  });
  const obj = doc.toObject();
  return { ...obj, secret: doc.secret };
}

async function findHook(id: string, workspaceId: Ws) {
  const orgId = requireWorkspaceId(workspaceId);
  const hook = await CrmWebhook.findOne({ _id: oid(id, 'Webhook'), taskflowOrganizationId: toOrgOid(orgId) });
  if (!hook) throw new ApiError(404, 'Webhook not found');
  return hook;
}

function withoutSecret(doc: { toObject: () => unknown }) {
  const obj = doc.toObject() as Record<string, unknown>;
  delete obj.secret;
  return obj;
}

/** Change the name, address or events, or pause and resume it. Resuming clears the failure count. */
export async function updateWebhook(id: string, workspaceId: Ws, input: Record<string, unknown>) {
  const hook = await findHook(id, workspaceId);
  if (input.name !== undefined) {
    const name = String(input.name).trim();
    if (!name) throw new ApiError(400, 'Give the webhook a name');
    hook.name = name;
  }
  if (input.url !== undefined) hook.url = safeUrl(input.url);
  if (input.events !== undefined) hook.events = cleanEvents(input.events);
  if (input.enabled !== undefined) {
    const enabled = input.enabled === true || input.enabled === 'true';
    if (enabled && !hook.enabled) {
      hook.consecutiveFailures = 0;
      hook.autoPausedAt = null;
    }
    hook.enabled = enabled;
  }
  await hook.save();
  if (hook.enabled) {
    // Events held while it was paused go out on the next run.
    await CrmWebhookDelivery.updateMany(
      { webhookId: hook._id, taskflowOrganizationId: hook.taskflowOrganizationId, status: 'pending', nextAttemptAt: { $gt: new Date() } },
      { $set: { nextAttemptAt: new Date() } }
    );
  }
  return withoutSecret(hook);
}

export async function deleteWebhook(id: string, workspaceId: Ws) {
  const orgId = requireWorkspaceId(workspaceId);
  const deleted = await CrmWebhook.findOneAndDelete({ _id: oid(id, 'Webhook'), taskflowOrganizationId: toOrgOid(orgId) });
  if (!deleted) throw new ApiError(404, 'Webhook not found');
  await CrmWebhookDelivery.deleteMany({ webhookId: deleted._id, taskflowOrganizationId: toOrgOid(orgId) });
  return { ok: true };
}

/** The latest deliveries of one webhook, newest first, without their bodies. */
export async function listDeliveries(id: string, workspaceId: Ws, query: { status?: unknown; limit?: unknown } = {}) {
  const hook = await findHook(id, workspaceId);
  const filter: Record<string, unknown> = { webhookId: hook._id, taskflowOrganizationId: hook.taskflowOrganizationId };
  const status = typeof query.status === 'string' ? query.status : '';
  if (['pending', 'succeeded', 'failed'].includes(status)) filter.status = status;
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
  return CrmWebhookDelivery.find(filter).select('-body').sort({ createdAt: -1 }).limit(limit).lean();
}

/** One delivery with the body that was sent. */
export async function getDelivery(id: string, deliveryId: string, workspaceId: Ws) {
  const hook = await findHook(id, workspaceId);
  const d = await CrmWebhookDelivery.findOne({
    _id: oid(deliveryId, 'Delivery'),
    webhookId: hook._id,
    taskflowOrganizationId: hook.taskflowOrganizationId,
  }).lean();
  if (!d) throw new ApiError(404, 'Delivery not found');
  return d;
}

function stripBody<T extends { body?: string }>(d: T | null) {
  if (!d) return d;
  const rest: Record<string, unknown> = { ...d };
  delete rest.body;
  return rest;
}

/** Send a delivery's body again now, as a new delivery that points back to the old one. Works on a paused webhook. */
export async function resendDelivery(id: string, deliveryId: string, workspaceId: Ws, userId?: string | null) {
  const hook = await findHook(id, workspaceId);
  const old = await CrmWebhookDelivery.findOne({
    _id: oid(deliveryId, 'Delivery'),
    webhookId: hook._id,
    taskflowOrganizationId: hook.taskflowOrganizationId,
  }).lean();
  if (!old) throw new ApiError(404, 'Delivery not found');
  const d = await CrmWebhookDelivery.create({
    taskflowOrganizationId: hook.taskflowOrganizationId,
    webhookId: hook._id,
    event: old.event,
    body: old.body,
    test: old.test,
    resentFrom: old._id,
    createdBy: userOid(userId),
    nextAttemptAt: new Date(),
  });
  return stripBody(await attemptDelivery(String(d._id), { manual: true }));
}

/** Send a small test event to the webhook now, paused or not, and return how it went. */
export async function sendTestEvent(id: string, workspaceId: Ws, userId?: string | null) {
  const hook = await findHook(id, workspaceId);
  const body = JSON.stringify({
    event: TEST_EVENT,
    payload: { webhookId: String(hook._id), name: hook.name, message: `This is a test event from ${PRODUCT_NAME}.` },
    timestamp: new Date().toISOString(),
  });
  const d = await CrmWebhookDelivery.create({
    taskflowOrganizationId: hook.taskflowOrganizationId,
    webhookId: hook._id,
    event: TEST_EVENT,
    body,
    test: true,
    createdBy: userOid(userId),
    nextAttemptAt: new Date(),
  });
  return stripBody(await attemptDelivery(String(d._id), { manual: true }));
}

/** Record the event for every enabled webhook that listens to it, then try each right away. */
export async function dispatchWebhook(workspaceId: string, event: string, payload: Record<string, unknown>): Promise<void> {
  const hooks = await CrmWebhook.find({
    taskflowOrganizationId: toOrgOid(workspaceId),
    enabled: true,
    events: event,
  }).lean();
  if (!hooks.length) return;
  const body = JSON.stringify({ event, payload, timestamp: new Date().toISOString() });
  const now = new Date();
  const created = await CrmWebhookDelivery.insertMany(
    hooks.map((h) => ({ taskflowOrganizationId: h.taskflowOrganizationId, webhookId: h._id, event, body, nextAttemptAt: now }))
  );
  await Promise.allSettled(created.map((d) => attemptDelivery(String(d._id))));
}

/** The wait before the next try after this many attempts, or null when no retries are left. */
export function retryDelayMs(attemptsMade: number): number | null {
  const minutes = RETRY_DELAYS_MINUTES[attemptsMade - 1];
  return minutes === undefined ? null : minutes * 60 * 1000;
}

type SendResult = { ok: boolean; statusCode: number | null; error: string | null; durationMs: number };

async function send(hook: HookLike, d: DeliveryLike): Promise<SendResult> {
  const started = Date.now();
  try {
    assertSafeOutboundUrl(hook.url, 'Webhook URL');
  } catch (err) {
    return { ok: false, statusCode: null, error: err instanceof Error ? err.message : 'Unsafe webhook URL', durationMs: 0 };
  }
  try {
    const res = await fetch(hook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Atrium-Webhooks/1.0',
        'X-Atrium-Event': d.event,
        'X-Atrium-Delivery': String(d._id),
        ...signatureHeaders(hook.secret, d.body),
      },
      body: d.body,
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const durationMs = Date.now() - started;
    if (res.ok) return { ok: true, statusCode: res.status, error: null, durationMs };
    let text = '';
    try {
      text = (await res.text()).slice(0, KEEP_RESPONSE_CHARS);
    } catch {
      // The answer's text only helps; it isn't needed.
    }
    return { ok: false, statusCode: res.status, error: `HTTP ${res.status}${text ? `: ${text}` : ''}`, durationMs };
  } catch (err) {
    const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
    const reason =
      e?.name === 'TimeoutError'
        ? `No answer within ${TIMEOUT_MS / 1000} seconds`
        : e?.cause?.code || e?.cause?.message || e?.message || 'Request failed';
    return { ok: false, statusCode: null, error: String(reason).slice(0, KEEP_RESPONSE_CHARS), durationMs: Date.now() - started };
  }
}

/**
 * Claim a due delivery and send it once. The claim moves its next attempt time in one step, so two runs or two
 * servers never send the same attempt. A manual resend or a test is sent even when the webhook is paused, and is
 * not retried.
 */
export async function attemptDelivery(deliveryId: string, opts: { manual?: boolean; now?: Date } = {}) {
  const now = opts.now ?? new Date();
  const claimed = await CrmWebhookDelivery.findOneAndUpdate(
    { _id: deliveryId, status: 'pending', nextAttemptAt: { $ne: null, $lte: now } },
    { $set: { nextAttemptAt: new Date(now.getTime() + CLAIM_MS) } },
    { new: true }
  ).lean();
  if (!claimed) return await CrmWebhookDelivery.findById(deliveryId).lean();
  const hook = await CrmWebhook.findOne({ _id: claimed.webhookId, taskflowOrganizationId: claimed.taskflowOrganizationId }).lean();
  if (!hook) {
    return await CrmWebhookDelivery.findByIdAndUpdate(
      claimed._id,
      { $set: { status: 'failed', nextAttemptAt: null, lastError: 'The webhook was deleted' } },
      { new: true }
    ).lean();
  }
  if (!hook.enabled && !opts.manual) {
    // Paused: it keeps waiting and goes out once the webhook is resumed.
    return await CrmWebhookDelivery.findByIdAndUpdate(
      claimed._id,
      { $set: { nextAttemptAt: new Date(now.getTime() + PAUSED_WAIT_MS) } },
      { new: true }
    ).lean();
  }

  const result = await send(hook as HookLike, claimed as DeliveryLike);
  const attempts = (claimed.attempts ?? 0) + 1;
  const at = new Date();
  const set: Record<string, unknown> = {
    attempts,
    lastAttemptAt: at,
    lastStatusCode: result.statusCode,
    lastError: result.error,
    lastDurationMs: result.durationMs,
  };
  if (result.ok) {
    Object.assign(set, { status: 'succeeded', deliveredAt: at, nextAttemptAt: null });
  } else {
    const wait = opts.manual || claimed.test ? null : retryDelayMs(attempts);
    Object.assign(set, wait === null ? { status: 'failed', nextAttemptAt: null } : { nextAttemptAt: new Date(at.getTime() + wait) });
  }
  const saved = await CrmWebhookDelivery.findByIdAndUpdate(claimed._id, { $set: set }, { new: true }).lean();
  await recordOutcome(hook._id, result.ok, at);
  return saved;
}

async function recordOutcome(hookId: unknown, ok: boolean, at: Date) {
  if (ok) {
    await CrmWebhook.updateOne({ _id: hookId }, { $set: { consecutiveFailures: 0, lastDeliveryAt: at, lastDeliveryOk: true } });
    return;
  }
  const updated = await CrmWebhook.findOneAndUpdate(
    { _id: hookId },
    { $inc: { consecutiveFailures: 1 }, $set: { lastDeliveryAt: at, lastDeliveryOk: false } },
    { new: true }
  ).lean();
  if (!updated || !updated.enabled || (updated.consecutiveFailures ?? 0) < pauseAfterFailures()) return;
  // Only the run that turns it off tells the owner, so they hear once.
  const paused = await CrmWebhook.findOneAndUpdate(
    { _id: updated._id, enabled: true },
    { $set: { enabled: false, autoPausedAt: at } },
    { new: true }
  ).lean();
  if (!paused?.createdBy) return;
  await notifyUser({
    userId: String(paused.createdBy),
    eventKey: 'system_alert',
    title: `Webhook paused: ${paused.name}`,
    body: `The webhook "${paused.name}" failed ${paused.consecutiveFailures} times in a row, so it has been paused. Its events are kept and go out once you resume it in CRM settings.`,
    link: '/crm/settings',
    metadata: { workspaceId: String(paused.taskflowOrganizationId), webhookId: String(paused._id) },
  }).catch((err) => console.error('[webhooks] could not tell the owner about a paused webhook', err));
}

/** Send every delivery whose retry is due. The reminder scheduler runs it every minute. */
export async function runDueWebhookRetries(now: Date = new Date(), limit = 100): Promise<number> {
  const due = await CrmWebhookDelivery.find({ status: 'pending', nextAttemptAt: { $ne: null, $lte: now } })
    .select('_id')
    .sort({ nextAttemptAt: 1 })
    .limit(limit)
    .lean();
  const POOL = 8;
  let attempted = 0;
  for (let i = 0; i < due.length; i += POOL) {
    const results = await Promise.allSettled(due.slice(i, i + POOL).map((d) => attemptDelivery(String(d._id), { now })));
    attempted += results.filter((r) => r.status === 'fulfilled').length;
  }
  return attempted;
}
