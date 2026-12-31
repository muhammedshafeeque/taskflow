/**
 * Runs automations (AUT-105): an event comes in, conditions are checked, a run is written down, and its steps are
 * carried out one by one as the automation's service account. Guards: an automation never sets itself off again
 * through its own work, runs per hour are limited, and one that keeps failing is turned off.
 */
import { isWorkspaceArchived } from '../organizations/workspaceStatus';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { automationCause, automationToken, type AutomationCause } from '../../utils/automationContext';
import { ApiError } from '../../utils/ApiError';
import { matches } from '../ai/ask/ask.rows';
import { logAudit } from '../auditLogs/logAudit';
import { isPlatformModuleEnabled } from '../core/core.service';
import { AtriumApi, AtriumApiError } from '../mcp/mcp.api';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { actionDef, fillParams, StepError } from './automations.actions';
import { EVENTS, eventDef, loadFacts, recordKey, refreshFacts, type EventDef, type Loaded } from './automations.events';
import { identityOf, missingFor } from './automations.identity';
import { Automation, AutomationClaim, AutomationEvent, AutomationRun, AutomationSettings, AutomationUsage, type Condition, type Facts, type IAutomation, type IAutomationRun, type RunStatus } from './automations.models';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How many automations one event may set off in a row. */
export const MAX_CHAIN = 5;
/** Failed runs in a row before an automation is turned off. */
export const MAX_FAILURES = 10;
const RETRY_MINUTES = [1, 10, 60];
const GIVE_UP_WAITING = 14 * DAY;
const LOCK = 5 * MINUTE;
const STEP_TIMEOUT = 2 * MINUTE;
const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));
type Oid = mongoose.Types.ObjectId;

// ── Conditions ───────────────────────────────────────────────────────────────

const OP_TEXT: Record<Condition['op'], string> = { eq: 'is', ne: 'is not', in: 'is one of', contains: 'contains', gt: 'is more than', gte: 'is at least', lt: 'is less than', lte: 'is at most', exists: 'is filled in' };
export const OPS = Object.keys(OP_TEXT) as Condition['op'][];

export function show(v: unknown): string {
  if (v === null || v === undefined || v === '') return 'empty';
  if (typeof v === 'boolean') return v ? 'yes' : 'no';
  if (Array.isArray(v)) return v.map(show).join(', ') || 'empty';
  return typeof v === 'object' ? String((v as { name?: unknown }).name ?? (v as { _id?: unknown })._id) : String(v);
}

/** Each condition with its answer, so a run can show why it went ahead or not. */
export function check(def: EventDef, automation: Pick<IAutomation, 'match' | 'conditions'>, facts: Facts) {
  const checks = automation.conditions.map((c) => {
    const label = def.fields.find((f) => f.key === c.field)?.label ?? c.field;
    const text = c.op === 'exists' ? `${label} ${c.value === false ? 'is empty' : 'is filled in'}` : `${label} ${OP_TEXT[c.op]} ${show(c.value)}`;
    return { text, ok: matches(facts[c.field], c), actual: show(facts[c.field]) };
  });
  const ok = !checks.length || (automation.match === 'any' ? checks.some((c) => c.ok) : checks.every((c) => c.ok));
  return { ok, checks };
}

// ── Limits ───────────────────────────────────────────────────────────────────

export async function limitsOf(orgId: string) {
  const s = await AutomationSettings.findOne({ taskflowOrganizationId: orgId }).lean();
  return { maxRunsPerHour: s?.maxRunsPerHour ?? 300, maxRunsPerAutomationPerHour: s?.maxRunsPerAutomationPerHour ?? 60 };
}

async function count(key: string, field: 'runs' | 'held'): Promise<number> {
  const add = () => AutomationUsage.findByIdAndUpdate(key, { $inc: { [field]: 1 }, $setOnInsert: { at: new Date() } }, { upsert: true, new: true });
  // Two first runs of the hour can race to create the row.
  const row = await add().catch((err) => ((err as { code?: number }).code === 11000 ? add() : Promise.reject(err)));
  return row![field];
}
const hourKey = (id: string, now: Date) => `${id}:${now.toISOString().slice(0, 13)}`;
export const heldThisHour = async (ids: string[], now = new Date()) =>
  new Map((await AutomationUsage.find({ _id: { $in: ids.map((id) => hourKey(id, now)) } }).lean()).map((r) => [r._id.slice(0, r._id.indexOf(':')), r.held]));

/** Takes a place in this hour's limits. False: the run is held back, and the owner is told once an hour. */
async function mayRun(a: IAutomation, orgId: string, now: Date): Promise<boolean> {
  const limits = await limitsOf(orgId);
  const own = hourKey(String(a._id), now);
  const all = hourKey(orgId, now);
  const tooMany = (await count(own, 'runs')) > limits.maxRunsPerAutomationPerHour || (await count(all, 'runs')) > limits.maxRunsPerHour;
  if (!tooMany) return true;
  if ((await count(own, 'held')) === 1) await tellOwner(a, `Automation held back: ${a.name}`, 'It reached the limit of runs for this hour. Further events are not handled until the next hour. Check that its conditions are not too wide.');
  return false;
}

async function tellOwner(a: IAutomation, title: string, body: string) {
  const people = [...new Set([a.createdBy, a.updatedBy].filter(Boolean).map(String))];
  await Promise.all(people.map((userId) => notifyUser({ userId, eventKey: 'system_alert', title, body, link: `/core/automations/${a._id}?tab=history` }).catch(() => undefined)));
}

// ── An event comes in ────────────────────────────────────────────────────────

async function claim(automationId: unknown, keys: string[]): Promise<boolean> {
  const taken: string[] = [];
  for (const key of keys) {
    try {
      await AutomationClaim.create({ automationId, key });
      taken.push(key);
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      await AutomationClaim.deleteMany({ automationId, key: { $in: taken } });
      return false;
    }
  }
  return true;
}

const remember = (org: Oid, def: EventDef, x: Loaded) => AutomationEvent.create({ taskflowOrganizationId: org, event: def.key, title: x.title, facts: { ...x.facts, link: x.link } });

/** Fire-and-forget: what happened must never fail or slow down because of an automation. */
export function raise(orgId: string, event: string, payload: Record<string, unknown>): void {
  const cause = automationCause();
  handleEvent(orgId, event, payload, cause).catch((err) => console.error(`[automations] ${event} failed:`, err));
}

export async function handleEvent(orgId: string, event: string, payload: Record<string, unknown>, cause?: AutomationCause): Promise<void> {
  const def = eventDef(event);
  // Events that are looked for on a schedule are counted there, once.
  if (!def || def.find) return;
  const org = oid(orgId);
  // Nothing runs in an archived workspace (AUT-340).
  if (await isWorkspaceArchived(orgId)) return;
  const automations = await Automation.find({ taskflowOrganizationId: org, event, enabled: true }).sort({ createdAt: 1 }).lean();
  if ((def.noisy && !automations.length) || !(await isPlatformModuleEnabled(def.module))) return;
  const x = await loadFacts(def, org, payload);
  if (!x) return;
  await remember(org, def, x);
  for (const a of automations) await start(a, def, x, { cause, now: new Date() }).catch((err) => console.error(`[automations] ${a.name}:`, err));
}

async function start(a: IAutomation, def: EventDef, x: Loaded, opts: { cause?: AutomationCause; onceKey?: string; now: Date }): Promise<boolean> {
  const orgId = String(a.taskflowOrganizationId);
  const { ok, checks } = check(def, a, x.facts);
  const chain = opts.cause?.chain ?? [];
  const write = (status: RunStatus, reason?: string) =>
    AutomationRun.create({
      taskflowOrganizationId: a.taskflowOrganizationId,
      automationId: a._id,
      name: a.name,
      event: a.event,
      title: x.title,
      link: x.link,
      facts: x.facts,
      checks,
      steps: status === 'queued' ? a.actions.map((s) => ({ ...s, label: actionDef(s.type)?.label ?? s.type })) : [],
      status,
      reason,
      chain: [...chain, String(a._id)],
      nextAt: status === 'queued' ? opts.now : null,
      finishedAt: status === 'queued' ? undefined : opts.now,
      expiresAt: new Date(opts.now.getTime() + (status === 'queued' ? 180 : 30) * DAY),
    });

  if (!ok) {
    // Issues and tickets change all day, and scheduled checks repeat: only what went ahead is kept for those.
    if (!def.noisy && !def.find) await write('skipped', 'The conditions were not met');
    return false;
  }
  if (chain.includes(String(a._id)) || chain.length >= MAX_CHAIN) {
    await write('skipped', chain.includes(String(a._id)) ? 'Stopped: this was caused by the automation itself, so it would go round in a loop' : `Stopped: ${MAX_CHAIN} automations had already set each other off`);
    return false;
  }
  const keys = [...(opts.onceKey ? [`at:${opts.onceKey}`] : []), ...(a.oncePerRecord ? [`record:${recordKey(def, x.facts)}`] : [])];
  if (keys.length && !(await claim(a._id, keys))) return false;
  if (!(await mayRun(a, orgId, opts.now))) {
    // Not handled, so it may still be picked up later.
    await AutomationClaim.deleteMany({ automationId: a._id, key: { $in: keys } });
    return false;
  }
  if (def.find) await remember(a.taskflowOrganizationId, def, x);
  const run = await write('queued');
  processRun(String(run._id)).catch((err) => console.error(`[automations] run ${run._id}:`, err));
  return true;
}

/** Looks for what becomes true with time: SLAs running out, invoices overdue, first days. Returns how many runs started. */
export async function scanEvents(now = new Date()): Promise<number> {
  let started = 0;
  for (const def of EVENTS) {
    if (!def.find || !(await Automation.exists({ event: def.key, enabled: true })) || !(await isPlatformModuleEnabled(def.module))) continue;
    for (const org of await Automation.distinct('taskflowOrganizationId', { event: def.key, enabled: true })) {
      const automations = await Automation.find({ taskflowOrganizationId: org, event: def.key, enabled: true }).lean();
      const found = await def.find(org, now);
      const done = new Set((await AutomationClaim.find({ automationId: { $in: automations.map((a) => a._id) }, key: { $in: found.map((x) => `at:${x.onceKey}`) } }).lean()).map((c) => `${c.automationId}|${c.key}`));
      for (const { payload, onceKey } of found) {
        const open = automations.filter((a) => !done.has(`${a._id}|at:${onceKey}`));
        const x = open.length ? await loadFacts(def, org, payload, now) : null;
        if (!x) continue;
        for (const a of open) if (await start(a, def, x, { onceKey, now })) started++;
      }
    }
  }
  return started;
}

/** When an automation is turned on, what already matches is left alone: it is for what happens from now on. */
export async function skipPresent(a: IAutomation, now = new Date()): Promise<void> {
  const def = eventDef(a.event);
  if (!def?.find) return;
  for (const { payload, onceKey } of await def.find(a.taskflowOrganizationId, now)) {
    const x = await loadFacts(def, a.taskflowOrganizationId, payload, now);
    if (x && check(def, a, x.facts).ok) await AutomationClaim.updateOne({ automationId: a._id, key: `at:${onceKey}` }, {}, { upsert: true });
  }
}

// ── Carrying out a run ───────────────────────────────────────────────────────

export const apiFor = (orgId: string, identityId: string, runId: string, chain: string[]) =>
  new AtriumApi(`Bearer ${automationToken({ sub: identityId, activeOrganizationId: orgId, runId, chain })}`, orgId);

/** Failed before anything was done, so trying again is safe for any step. */
const refusedEarly = (err: unknown) =>
  (err instanceof AtriumApiError && (err.status === 429 || err.status === 503)) || (err as { cause?: { code?: string } })?.cause?.code === 'ECONNREFUSED';
const unclear = (err: unknown) => !(err instanceof StepError) && !(err instanceof ApiError) && (!(err instanceof AtriumApiError) || err.status >= 500);

function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('No answer in time. It may still have been done: check before running it again')), STEP_TIMEOUT);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/** Takes the run if it is due and nobody else has it, and carries out what is left of it. */
export async function processRun(id: string): Promise<void> {
  const now = new Date();
  const run = await AutomationRun.findOneAndUpdate(
    { _id: id, status: { $in: ['queued', 'waiting', 'running'] }, nextAt: { $ne: null, $lte: now }, $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] },
    { $set: { status: 'running', lockedUntil: new Date(now.getTime() + LOCK) } },
    { new: true }
  );
  if (!run) return;
  const orgId = String(run.taskflowOrganizationId);
  const def = eventDef(run.event);
  const automation = await Automation.findById(run.automationId).lean();
  const stop = (message: string, failed: boolean) => {
    for (const s of run.steps) if (!['done', 'failed', 'skipped'].includes(s.status)) Object.assign(s, { status: failed ? 'failed' : 'skipped', message });
  };
  const save = () => {
    run.markModified('steps');
    return run.save();
  };

  takeDecision(run);
  let waitUntil: number | null = null;
  let forApproval = false;
  const later = (minutes: number) => (waitUntil = Math.min(waitUntil ?? Infinity, Date.now() + minutes * MINUTE));

  if (!automation?.enabled || !def) stop('The automation was turned off', false);
  else {
    const who = await identityOf(orgId, automation.identityId);
    const lacking = who ? await missingFor(who, def.needs) : [];
    if (!who) stop('The service account it runs as is no longer active', true);
    else if (lacking.length) stop(`Its service account may no longer see this event. It needs: ${lacking.join(', ')}`, true);
    else {
      if (run.steps.some((s) => s.attempts > 0)) {
        run.facts = await refreshFacts(def, run.taskflowOrganizationId, run.facts);
        run.markModified('facts');
      }
      const api = apiFor(orgId, who.id, String(run._id), run.chain);
      for (const s of run.steps) {
        if (['done', 'failed', 'skipped'].includes(s.status)) continue;
        const action = actionDef(s.type);
        if (s.type === 'approval' && s.status === 'waiting') {
          forApproval = true;
          break;
        }
        if (s.status === 'running' && !action?.repeatable) {
          Object.assign(s, { status: 'failed', message: 'The server stopped while this was being done. It may have been done: check before running it again' });
          if (s.type === 'approval') break;
          continue;
        }
        Object.assign(s, { status: 'running', attempts: s.attempts + 1, firstTriedAt: s.firstTriedAt ?? new Date() });
        run.lockedUntil = new Date(Date.now() + LOCK);
        await save();
        try {
          if (!action) throw new StepError('This action no longer exists');
          const out = await inTime(action.run({ orgId, runId: String(run._id), stepId: s.id, name: run.name, title: run.title, link: run.link, facts: run.facts, params: fillParams(action, s.params, run.facts), api }));
          Object.assign(s, { message: out.message, link: out.link, status: out.waitFor || out.waitMinutes ? 'waiting' : 'done' });
          if (out.waitFor) {
            forApproval = true;
            break;
          }
          if (out.waitMinutes) {
            if (Date.now() - s.firstTriedAt!.getTime() > GIVE_UP_WAITING) Object.assign(s, { status: 'failed', message: `Gave up after 14 days. ${out.message}` });
            else later(out.waitMinutes);
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Failed';
          const again = refusedEarly(err) || (action?.repeatable && unclear(err));
          if (again && s.attempts <= RETRY_MINUTES.length) {
            Object.assign(s, { status: 'waiting', message: `${message}. Tried ${s.attempts} time(s), trying again` });
            later(RETRY_MINUTES[s.attempts - 1]);
          } else {
            const denied = err instanceof AtriumApiError && err.status === 403;
            Object.assign(s, { status: 'failed', message: denied ? `${who.name} may not do this: ${message}` : message });
          }
        }
        // What comes after an approval never goes ahead without it.
        if (s.type === 'approval' && s.status !== 'done') break;
        await save();
      }
      const gate = run.steps.find((s) => s.type === 'approval' && s.status === 'failed');
      if (gate) for (const s of run.steps.slice(run.steps.indexOf(gate) + 1)) if (s.status === 'pending') Object.assign(s, { status: 'skipped', message: 'Not done: there was no approval' });
    }
  }

  const open = run.steps.some((s) => ['waiting', 'pending'].includes(s.status));
  run.lockedUntil = null;
  run.nextAt = open && waitUntil ? new Date(waitUntil) : null;
  run.status = open && (waitUntil || forApproval) ? 'waiting' : run.steps.some((s) => s.status === 'failed') ? 'failed' : run.steps.some((s) => s.status === 'done') ? 'done' : 'skipped';
  if (run.status !== 'waiting') {
    run.finishedAt = new Date();
    run.reason = run.status === 'skipped' ? run.steps.find((s) => s.message)?.message : undefined;
  }
  await save();
  if (automation) await note(automation, run);
  // An approval answered while this was busy: its answer is there, but nothing would come back for it.
  if (forApproval && (await AutomationRun.updateOne({ _id: run._id, status: 'waiting', decision: { $exists: true } }, { $set: { nextAt: new Date() } })).matchedCount) await processRun(id);
}

async function note(a: IAutomation, run: IAutomationRun) {
  const failed = run.status === 'failed';
  const after = await Automation.findByIdAndUpdate(
    a._id,
    { $set: { lastRunAt: new Date(), lastStatus: run.status, ...(run.status === 'done' ? { failStreak: 0 } : {}) }, ...(failed ? { $inc: { failStreak: 1 } } : {}) },
    { new: true }
  ).lean();
  if (!failed || !after) return;
  const why = run.steps.find((s) => s.status === 'failed')?.message ?? '';
  if (after.enabled && after.failStreak >= MAX_FAILURES) {
    const offReason = `It failed ${MAX_FAILURES} times in a row. Last reason: ${why}`;
    await Automation.updateOne({ _id: a._id }, { $set: { enabled: false, offReason } });
    logAudit({ userId: String(a.updatedBy ?? a.createdBy), actorType: 'system', action: 'automation.auto_off', resourceType: 'automation', resourceId: String(a._id), meta: { name: a.name, reason: offReason } });
    await tellOwner(after, `Automation turned off: ${a.name}`, offReason);
  } else if (after.failStreak === 1) await tellOwner(after, `Automation failed: ${a.name}`, `${run.title}. ${why}`);
}

/** Picks up runs that are due: retries, steps that were waiting, and runs a restart interrupted. */
export async function processDueRuns(now = new Date()): Promise<number> {
  const due = await AutomationRun.find({ status: { $in: ['queued', 'waiting', 'running'] }, nextAt: { $ne: null, $lte: now }, $or: [{ lockedUntil: null }, { lockedUntil: { $lt: now } }] }).sort({ nextAt: 1 }).limit(100).distinct('_id');
  for (const id of due) await processRun(String(id)).catch((err) => console.error(`[automations] run ${id}:`, err));
  return due.length;
}

/** The answer to an approval step: go on with the rest, or stop there. */
export async function decideRun(orgId: string, runId: string, decision: 'approved' | 'rejected' | 'cancelled', note?: string): Promise<void> {
  const go = decision === 'approved';
  const message = go ? 'Approved' : `${decision === 'rejected' ? 'Rejected' : 'Withdrawn'}${note ? `: ${note}` : ''}`;
  await AutomationRun.updateOne(
    { _id: runId, taskflowOrganizationId: orgId, status: { $in: ['queued', 'running', 'waiting'] }, steps: { $elemMatch: { type: 'approval', status: { $in: ['running', 'waiting'] } } } },
    { $set: { decision: { go, message }, nextAt: new Date() } }
  );
  processRun(runId).catch((err) => console.error(`[automations] run ${runId}:`, err));
}

/** Puts the answer that came in on the step that waited for it. */
function takeDecision(run: IAutomationRun) {
  const at = run.steps.findIndex((s) => s.type === 'approval' && s.status === 'waiting');
  if (!run.decision || at < 0) return;
  const { go, message } = run.decision;
  Object.assign(run.steps[at], { status: go ? 'done' : 'skipped', message });
  if (!go) for (const s of run.steps.slice(at + 1)) Object.assign(s, { status: 'skipped', message: 'Not done: there was no approval' });
  run.decision = undefined;
}

export const newStepId = () => crypto.randomBytes(4).toString('hex');
