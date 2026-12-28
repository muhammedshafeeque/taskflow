import mongoose from 'mongoose';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { isModuleEnabled } from '../../shared/constants/moduleAccess';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { ApiError } from '../../utils/ApiError';
import { AuditLog } from '../auditLogs/auditLog.model';
import { logAudit } from '../auditLogs/logAudit';
import { permissionsFor } from '../auth/accessProfile';
import { User } from '../auth/user.model';
import { getPlatformEnabledModules } from '../core/core.service';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { reachOf, reaches, scopeLevel, type Reach } from '../hrms/dataScope';
import { payAccessFor } from '../hrms/payAccess';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { GuardContext } from './guard.context';
import { GUARD_OUTCOMES, GuardAlert, GuardSettings, type GuardOutcome, type GuardStatus, type IGuardAlert, type IGuardSettings } from './guard.models';
import { DEFAULT_MONEY_PERMISSIONS, GUARD_LEVELS, guardDetectors, type GuardArea, type GuardDetector, type GuardFinding, type GuardLevel } from './guard.registry';
import { PRODUCT_NAME } from '../../config/brand';

const G = TASK_FLOW_PERMISSIONS.TASKFLOW.GUARD;
export type Viewer = { userId: string; permissions: string[] };
export const guardOrg = (orgId?: string | null) => requireWorkspaceId(orgId);
const can = (v: Viewer, p: string) => userHasPermission(v.permissions, p);
const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));

// ── Settings ──────────────────────────────────────────────────────────────

type Tuning = Pick<IGuardSettings, 'lookbackDays' | 'moneyPermissions' | 'detectors' | 'lastRun'> & { financeOwnerId: string | null; accessOwnerId: string | null };
async function tuningOf(orgId: string): Promise<Tuning> {
  const s = await GuardSettings.findOne({ taskflowOrganizationId: orgId }).lean();
  return { lookbackDays: s?.lookbackDays ?? 90, moneyPermissions: s?.moneyPermissions ?? null, detectors: s?.detectors ?? {}, lastRun: s?.lastRun ?? null, financeOwnerId: s?.financeOwnerId ? String(s.financeOwnerId) : null, accessOwnerId: s?.accessOwnerId ? String(s.accessOwnerId) : null };
}
const isOn = (t: Tuning, d: GuardDetector) => t.detectors[d.key]?.enabled !== false;

export async function getSettings(orgId: string) {
  const [t, detectors, viewers] = await Promise.all([tuningOf(orgId), guardDetectors(), reviewers(orgId)]);
  const people = async (p: string) => names(viewers.filter((v) => can(v, p)).map((v) => v.userId));
  return {
    lookbackDays: t.lookbackDays,
    moneyPermissions: t.moneyPermissions ?? DEFAULT_MONEY_PERMISSIONS,
    financeOwnerId: t.financeOwnerId,
    accessOwnerId: t.accessOwnerId,
    financeReviewers: await people(G.FINANCE),
    accessReviewers: await people(G.ACCESS),
    detectors: detectors.map((d) => ({
      key: d.key,
      area: d.area,
      label: d.label,
      description: d.description,
      enabled: isOn(t, d),
      level: t.detectors[d.key]?.level ?? d.level,
      params: d.params.map((p) => ({ ...p, value: t.detectors[d.key]?.params?.[p.key] ?? p.default })),
    })),
  };
}

function whole(value: unknown, min: number, max: number, what: string): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, `${what} must be a whole number from ${min} to ${max}`);
  return n;
}

export async function saveSettings(orgId: string, viewer: Viewer, input: Record<string, unknown>) {
  const now = await tuningOf(orgId);
  const next = { lookbackDays: now.lookbackDays, moneyPermissions: now.moneyPermissions, financeOwnerId: now.financeOwnerId, accessOwnerId: now.accessOwnerId, detectors: structuredClone(now.detectors) };
  if (input.lookbackDays !== undefined) next.lookbackDays = whole(input.lookbackDays, 7, 365, 'Days to look back');
  if (input.moneyPermissions !== undefined) {
    if (!Array.isArray(input.moneyPermissions)) throw new ApiError(400, 'Money permissions must be a list');
    const list = [...new Set(input.moneyPermissions.map((p) => String(p).trim()).filter(Boolean))].slice(0, 100);
    if (list.some((p) => !/^[a-z0-9_.]{3,100}$/.test(p))) throw new ApiError(400, 'Write each money permission as a code or the start of one, such as taskflow.billing.');
    next.moneyPermissions = list.length && list.join() !== DEFAULT_MONEY_PERMISSIONS.join() ? list : null;
  }
  for (const [field, permission] of [['financeOwnerId', G.FINANCE], ['accessOwnerId', G.ACCESS]] as const) {
    if (input[field] === undefined) continue;
    const id = input[field] ? String(input[field]) : null;
    if (id && id !== now[field]) {
      const owner = await viewerOf(orgId, id);
      if (!owner || !can(owner, permission)) throw new ApiError(400, 'Choose someone who may review these alerts');
    }
    next[field] = id;
  }
  if (input.detectors !== undefined) {
    if (!Array.isArray(input.detectors)) throw new ApiError(400, 'Checks must be a list');
    const known = new Map((await guardDetectors()).map((d) => [d.key, d]));
    for (const raw of input.detectors as Array<{ key?: string; enabled?: unknown; level?: unknown; params?: Record<string, unknown> } | null>) {
      const d = known.get(String(raw?.key));
      if (!raw || !d) throw new ApiError(400, 'Unknown check');
      // Defaults are not stored, so a better default later still reaches this workspace.
      const mine = next.detectors[d.key] ?? {};
      const enabled = raw.enabled === undefined ? mine.enabled !== false : raw.enabled === true;
      const level = raw.level === undefined ? (mine.level ?? d.level) : (raw.level as GuardLevel);
      if (!GUARD_LEVELS.includes(level)) throw new ApiError(400, `"${d.label}" needs a level of high, medium or low`);
      const params = { ...mine.params };
      for (const p of d.params) {
        if (raw.params?.[p.key] === undefined) continue;
        const value = whole(raw.params[p.key], p.min, p.max, `"${p.label}" of "${d.label}"`);
        if (value === p.default) delete params[p.key];
        else params[p.key] = value;
      }
      next.detectors[d.key] = { ...(enabled ? {} : { enabled: false }), ...(level === d.level ? {} : { level }), ...(Object.keys(params).length ? { params } : {}) };
      if (!Object.keys(next.detectors[d.key]).length) delete next.detectors[d.key];
    }
  }
  await GuardSettings.updateOne({ taskflowOrganizationId: orgId }, { $set: next }, { upsert: true });
  // Turning a check off is itself something an auditor wants to see: old and new, in full.
  const { lastRun: _run, ...before } = now;
  if (JSON.stringify(before) !== JSON.stringify(next)) logAudit({ userId: viewer.userId, action: 'guard.settings.update', resourceType: 'control_guard', resourceId: orgId, meta: { before: JSON.stringify(before), after: JSON.stringify(next) } });
  return getSettings(orgId);
}

// ── Who sees what ─────────────────────────────────────────────────────────

const needed = (area: GuardArea) => (area === 'access' ? G.ACCESS : G.FINANCE);

async function viewerOf(orgId: string, userId: string): Promise<Viewer | null> {
  if (!mongoose.isObjectIdOrHexString(userId) || !(await OrganizationMember.exists({ organization: orgId, user: userId, status: 'active' }))) return null;
  const user = await User.findOne({ _id: userId, enabled: { $ne: false }, isServiceAccount: { $ne: true } }).select('role roleId mustChangePassword permissionOverrides').lean();
  return user ? { userId, permissions: await permissionsFor(user as never, orgId) } : null;
}

/** Everyone who may review some alerts. */
export async function reviewers(orgId: string): Promise<Viewer[]> {
  const ids = await OrganizationMember.find({ organization: orgId, status: 'active' }).distinct('user');
  const all = await Promise.all(ids.map((id) => viewerOf(orgId, String(id))));
  return all.filter((v): v is Viewer => Boolean(v && (can(v, G.FINANCE) || can(v, G.ACCESS))));
}

/** What one person may see. Anyone involved in an alert never sees it, whatever their rights. */
class Sight {
  private constructor(
    readonly viewer: Viewer,
    private readonly areas: GuardArea[],
    private readonly reach: Reach
  ) {}
  static async of(orgId: string, viewer: Viewer): Promise<Sight> {
    // Payroll alerts show what people are paid, so they also need the right to see pay, for those people.
    const pay = can(viewer, G.FINANCE) && payAccessFor(viewer.permissions).see;
    const areas: GuardArea[] = [...(can(viewer, G.FINANCE) ? (['expenses', 'sales'] as const) : []), ...(pay ? (['payroll'] as const) : []), ...(can(viewer, G.ACCESS) ? (['access'] as const) : [])];
    return new Sight(viewer, areas, pay ? await reachOf(toOrgOid(orgId), viewer.userId, scopeLevel(viewer.permissions, 'hr')) : null);
  }
  filter(): Record<string, unknown> {
    return {
      people: { $ne: oid(this.viewer.userId) },
      $or: [{ area: { $in: this.areas.filter((a) => a !== 'payroll') } }, ...(this.areas.includes('payroll') ? [{ area: 'payroll', ...(this.reach ? { employeeId: { $in: [...this.reach.employeeIds].map(oid) } } : {}) }] : [])],
    };
  }
  sees(a: Pick<IGuardAlert, 'area' | 'people' | 'employeeId'>): boolean {
    return this.areas.includes(a.area) && !a.people.some((p) => String(p) === this.viewer.userId) && (a.area !== 'payroll' || reaches(this.reach, a.employeeId));
  }
}

async function whoSees(orgId: string, alert: Pick<IGuardAlert, 'area' | 'people' | 'employeeId'>): Promise<string[]> {
  const out: string[] = [];
  for (const v of await reviewers(orgId)) if (can(v, needed(alert.area)) && (await Sight.of(orgId, v)).sees(alert)) out.push(v.userId);
  return out;
}

async function names(ids: unknown[]): Promise<Array<{ id: string; name: string }>> {
  const rows = await User.find({ _id: { $in: ids.filter(Boolean) } }).select('name').sort({ name: 1 }).lean();
  return rows.map((u) => ({ id: String(u._id), name: u.name }));
}

// ── Running the checks ────────────────────────────────────────────────────

export async function runGuard(orgId: string, opts: { only?: string[]; now?: Date } = {}): Promise<{ raised: number; failed: string[] }> {
  const now = opts.now ?? new Date();
  const [tuning, all, modules] = await Promise.all([tuningOf(orgId), guardDetectors(), getPlatformEnabledModules(orgId)]);
  const active = all.filter((d) => isOn(tuning, d) && isModuleEnabled(d.module, modules) && (!opts.only || opts.only.includes(d.key)));
  const ctx = new GuardContext(orgId, toOrgOid(orgId), now, tuning.lookbackDays, tuning.moneyPermissions ?? DEFAULT_MONEY_PERMISSIONS);
  const failed: string[] = [];
  const raised: IGuardAlert[] = [];
  for (const d of active) {
    try {
      const mine = tuning.detectors[d.key];
      const findings = await d.collect(ctx, (key) => mine?.params?.[key] ?? d.params.find((p) => p.key === key)?.default ?? 0);
      for (const f of findings) {
        const alert = await store(orgId, d, f, mine?.level, now);
        if (alert) raised.push(alert);
      }
    } catch (err) {
      // One broken check must not stop the others, nor look like all is well.
      console.error(`[guard] check ${d.key} failed:`, err);
      failed.push(d.key);
    }
  }
  if (!opts.only) await GuardSettings.updateOne({ taskflowOrganizationId: orgId }, { $set: { lastRun: { at: now, failed } } }, { upsert: true });
  if (raised.length) await announce(orgId, tuning, raised);
  return { raised: raised.length, failed };
}

const MAX_EVIDENCE = 50;
/** Saves a finding; returns the alert when it is new, or open again because there is new evidence. */
async function store(orgId: string, d: GuardDetector, f: GuardFinding, level: GuardLevel | undefined, now: Date): Promise<IGuardAlert | null> {
  const at = { taskflowOrganizationId: oid(orgId), detector: d.key, key: f.key };
  const people = [...new Set(f.people.filter(Boolean).map(String))].map(oid);
  // The newest pieces when there are too many.
  const evidence = f.evidence.slice(-MAX_EVIDENCE);
  // A level the workspace chose beats the check's own judgement of one case.
  const now_ = { summary: f.summary.slice(0, 500), level: level ?? f.level ?? d.level, evidence, auditIds: (f.audit ?? []).map(oid), lastSeenAt: now };
  const before = await GuardAlert.findOne(at).lean();
  if (!before) {
    try {
      return (await GuardAlert.create({ ...at, area: d.area, ...now_, people, employeeId: f.employeeId ? oid(f.employeeId) : null, history: [{ at: now, action: 'found' }] })).toObject();
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return null; // found by another run at the same moment
      throw err;
    }
  }
  const decided = before.status === 'fine' || before.status === 'closed';
  const known = new Set(before.evidence.map((e) => e.ref));
  const isNew = decided && evidence.some((e) => !known.has(e.ref));
  if (decided && !isNew) return null; // stays as it was when it was decided
  const saved = await GuardAlert.findOneAndUpdate(
    { _id: before._id, status: before.status },
    { $set: { ...now_, ...(isNew ? { status: 'open', outcome: null } : {}) }, $addToSet: { people: { $each: people } }, ...(isNew ? { $push: { history: { at: now, action: 'reopened', note: 'New evidence' } } } : {}) },
    { new: true }
  ).lean();
  return isNew ? saved : null;
}

/** Give new alerts to their owner, and tell each reviewer how many there are. The message itself says nothing about them. */
async function announce(orgId: string, tuning: Tuning, raised: IGuardAlert[]): Promise<void> {
  const sights = await Promise.all((await reviewers(orgId)).map((v) => Sight.of(orgId, v)));
  for (const a of raised) {
    const owner = a.area === 'access' ? tuning.accessOwnerId : tuning.financeOwnerId;
    if (owner && !a.ownerId && sights.some((s) => s.viewer.userId === owner && s.sees(a))) await GuardAlert.updateOne({ _id: a._id, ownerId: null }, { $set: { ownerId: oid(owner) } });
  }
  for (const s of sights) {
    const mine = raised.filter((a) => s.sees(a));
    if (!mine.length) continue;
    const high = mine.filter((a) => a.level === 'high').length;
    await notifyUser({
      userId: s.viewer.userId,
      eventKey: 'guard_alert',
      title: `Control guard: ${mine.length} new alert${mine.length === 1 ? '' : 's'}`,
      body: high ? `${high} with high risk. Open Control guard to check.` : 'Open Control guard to check.',
      link: '/guard',
    }).catch((err) => console.error('[guard] notification failed', err));
  }
}

// ── Reading and deciding ──────────────────────────────────────────────────

const labelsOf = async () => new Map((await guardDetectors()).map((d) => [d.key, d.label]));

export async function listAlerts(orgId: string, viewer: Viewer, query: { status?: unknown }) {
  const sight = await Sight.of(orgId, viewer);
  const base = { taskflowOrganizationId: oid(orgId), ...sight.filter() };
  const statuses: GuardStatus[] = query.status === 'case' ? ['case'] : query.status === 'done' ? ['fine', 'closed'] : ['open'];
  const [rows, counts, tuning, labels] = await Promise.all([
    GuardAlert.find({ ...base, status: { $in: statuses } }).sort({ updatedAt: -1 }).limit(500).lean(),
    GuardAlert.aggregate<{ _id: GuardStatus; n: number }>([{ $match: base }, { $group: { _id: '$status', n: { $sum: 1 } } }]),
    tuningOf(orgId),
    labelsOf(),
  ]);
  const owners = new Map((await names(rows.map((r) => r.ownerId))).map((u) => [u.id, u]));
  const n = (s: GuardStatus) => counts.find((c) => c._id === s)?.n ?? 0;
  rows.sort((a, b) => GUARD_LEVELS.indexOf(a.level) - GUARD_LEVELS.indexOf(b.level) || +b.createdAt - +a.createdAt);
  return {
    alerts: rows.map((a) => ({ id: String(a._id), detector: a.detector, label: labels.get(a.detector) ?? a.detector, area: a.area, level: a.level, summary: a.summary, status: a.status, outcome: a.outcome ?? null, owner: owners.get(String(a.ownerId)) ?? null, createdAt: a.createdAt, updatedAt: a.updatedAt })),
    counts: { open: n('open'), case: n('case'), done: n('fine') + n('closed') },
    canManage: can(viewer, G.MANAGE),
    lastRun: tuning.lastRun ? { at: tuning.lastRun.at, failed: tuning.lastRun.failed.map((k) => labels.get(k) ?? k) } : null,
  };
}

async function load(orgId: string, viewer: Viewer, id: string): Promise<IGuardAlert> {
  const alert = mongoose.isObjectIdOrHexString(id) ? await GuardAlert.findOne({ _id: id, taskflowOrganizationId: orgId }).lean() : null;
  // Someone involved gets the same answer as for an alert that doesn't exist.
  if (!alert || !(await Sight.of(orgId, viewer)).sees(alert)) throw new ApiError(404, 'Alert not found');
  return alert;
}

export async function getAlert(orgId: string, viewer: Viewer, id: string) {
  const a = await load(orgId, viewer, id);
  const [audits, labels, eligible] = await Promise.all([AuditLog.find({ _id: { $in: a.auditIds } }).sort({ createdAt: 1 }).lean(), labelsOf(), whoSees(orgId, a)]);
  const known = new Map((await names([a.ownerId, ...a.history.map((h) => h.by), ...audits.map((l) => l.user)])).map((u) => [u.id, u]));
  return {
    id: String(a._id),
    detector: a.detector,
    label: labels.get(a.detector) ?? a.detector,
    area: a.area,
    level: a.level,
    summary: a.summary,
    status: a.status,
    outcome: a.outcome ?? null,
    owner: known.get(String(a.ownerId)) ?? null,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
    evidence: a.evidence.map((e) => ({ text: e.text, link: e.link ?? null, at: e.at ?? null })),
    audit: audits.map((l) => ({ id: String(l._id), action: l.action, by: known.get(String(l.user))?.name ?? `${PRODUCT_NAME}`, at: l.createdAt })),
    history: a.history.map((h) => ({ at: h.at, action: h.action, note: h.note ?? null, by: h.by ? (known.get(String(h.by))?.name ?? 'Someone who was removed') : null })),
    reviewers: await names(eligible),
  };
}

const FROM: Record<'fine' | 'case' | 'close' | 'reopen', GuardStatus[]> = { fine: ['open'], case: ['open'], close: ['case'], reopen: ['fine', 'closed'] };

export async function decide(orgId: string, viewer: Viewer, id: string, input: Record<string, unknown>) {
  const action = input.action as keyof typeof FROM;
  if (!Object.keys(FROM).includes(action)) throw new ApiError(400, 'Choose fine, case, close or reopen');
  const alert = await load(orgId, viewer, id);
  if (!FROM[action].includes(alert.status)) throw new ApiError(409, 'This alert has just changed; reload and try again');
  const note = String(input.note ?? '').trim().slice(0, 2000);
  if (!note) throw new ApiError(400, 'Write a note that says why');
  const outcome = action === 'close' ? (input.outcome as GuardOutcome) : null;
  if (action === 'close' && !GUARD_OUTCOMES.includes(outcome as GuardOutcome)) throw new ApiError(400, 'Choose what came of it: confirmed or no_issue');
  const status: GuardStatus = { fine: 'fine', case: 'case', close: 'closed', reopen: 'open' }[action] as GuardStatus;
  const ownerId = action === 'case' ? await eligibleOwner(orgId, alert, input.ownerId || alert.ownerId || viewer.userId) : undefined;
  const saved = await GuardAlert.findOneAndUpdate(
    { _id: alert._id, status: alert.status, updatedAt: alert.updatedAt },
    { $set: { status, outcome, ...(ownerId ? { ownerId } : {}) }, $push: { history: { at: new Date(), by: oid(viewer.userId), action: { fine: 'fine', case: 'case', close: 'closed', reopen: 'reopened' }[action], note } } }
  );
  if (!saved) throw new ApiError(409, 'This alert has just changed; reload and try again');
  audit(viewer, alert, action, { from: alert.status, to: status, ...(outcome ? { outcome } : {}), ...(ownerId ? { ownerId: String(ownerId) } : {}) });
  if (ownerId && String(ownerId) !== viewer.userId) tellOwner(String(ownerId));
  return getAlert(orgId, viewer, id);
}

/** Decisions are in the audit log, but not for the people the alert is about: the log leaves those entries out for them. */
function audit(viewer: Viewer, alert: IGuardAlert, action: string, meta: Record<string, unknown>) {
  logAudit({ userId: viewer.userId, action: `guard.alert.${action}`, resourceType: 'control_alert', resourceId: String(alert._id), meta: { detector: alert.detector, ...meta, hiddenFrom: alert.people.map(String) } });
}

async function eligibleOwner(orgId: string, alert: IGuardAlert, raw: unknown) {
  if (!(await whoSees(orgId, alert)).includes(String(raw))) throw new ApiError(400, 'Choose an owner who may see this alert');
  return oid(raw);
}
const tellOwner = (userId: string) => void notifyUser({ userId, eventKey: 'guard_alert', title: 'Control guard: an alert was given to you', body: 'Open Control guard to see it.', link: '/guard?tab=case' }).catch((err) => console.error('[guard] notification failed', err));

export async function setOwner(orgId: string, viewer: Viewer, id: string, raw: unknown) {
  const alert = await load(orgId, viewer, id);
  const ownerId = raw ? await eligibleOwner(orgId, alert, raw) : null;
  if (String(ownerId ?? '') === String(alert.ownerId ?? '')) return getAlert(orgId, viewer, id);
  const who = ownerId ? (await names([ownerId]))[0]?.name : 'nobody';
  await GuardAlert.updateOne({ _id: alert._id }, { $set: { ownerId }, $push: { history: { at: new Date(), by: oid(viewer.userId), action: 'owner', note: `Owner: ${who}` } } });
  audit(viewer, alert, 'owner', { ownerId: ownerId ? String(ownerId) : null });
  if (ownerId && String(ownerId) !== viewer.userId) tellOwner(String(ownerId));
  return getAlert(orgId, viewer, id);
}

export async function addNote(orgId: string, viewer: Viewer, id: string, raw: unknown) {
  const alert = await load(orgId, viewer, id);
  const note = String(raw ?? '').trim().slice(0, 2000);
  if (!note) throw new ApiError(400, 'Write a note first');
  await GuardAlert.updateOne({ _id: alert._id }, { $push: { history: { at: new Date(), by: oid(viewer.userId), action: 'note', note } } });
  audit(viewer, alert, 'note', {});
  return getAlert(orgId, viewer, id);
}
