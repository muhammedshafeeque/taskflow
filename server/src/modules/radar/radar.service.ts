import mongoose from 'mongoose';
import { projectAccessFor } from '../../middleware/requireProjectPermission';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { isModuleEnabled } from '../../shared/constants/moduleAccess';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { permissionsFor } from '../auth/accessProfile';
import { User } from '../auth/user.model';
import { BillingInvoice } from '../billing/models/billingInvoice.model';
import { getPlatformEnabledModules } from '../core/core.service';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { localToday } from '../hrms/attendanceDay';
import { reaches } from '../hrms/dataScope';
import { wallClock } from '../hrms/punchTime';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { GraphAccess, visibleSummaries } from '../links/links.service';
import { isRecordType, type RecordType } from '../links/recordTypes';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { companyZone } from '../users/exceptions.service';
import { RadarContext } from './radar.context';
import { RadarDay, RadarSettings, RiskFollowUp, type IRadarDay, type IRadarSettings, type IRiskFollowUp } from './radar.models';
import { RINGS, riskSignals, type Ring, type RiskRef, type RiskSignal } from './radar.registry';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
export type Viewer = { userId: string; permissions: string[] };
export type Level = 'red' | 'amber' | 'watch';

export const canOpenRadar = (permissions: string[]) => [T.RADAR.READ, T.RADAR.MANAGE, T.PLATFORM.EXECUTIVE.READ].some((p) => userHasPermission(permissions, p));

// ── Settings ──────────────────────────────────────────────────────────────

type Tuning = Pick<IRadarSettings, 'redScore' | 'amberScore' | 'digestEnabled' | 'digestWeekday' | 'signals'>;

async function tuningOf(orgId: string): Promise<Tuning> {
  const s = await RadarSettings.findOne({ taskflowOrganizationId: orgId }).lean();
  return { redScore: s?.redScore ?? 50, amberScore: s?.amberScore ?? 25, digestEnabled: s?.digestEnabled ?? true, digestWeekday: s?.digestWeekday ?? 1, signals: s?.signals ?? {} };
}
const weightOf = (t: Tuning, s: RiskSignal) => t.signals[s.key]?.weight ?? s.weight;

export async function getSettings(orgId: string) {
  const [tuning, signals] = await Promise.all([tuningOf(orgId), riskSignals()]);
  return {
    redScore: tuning.redScore,
    amberScore: tuning.amberScore,
    digestEnabled: tuning.digestEnabled,
    digestWeekday: tuning.digestWeekday,
    signals: signals.map((s) => ({
      key: s.key,
      ring: s.ring,
      label: s.label,
      description: s.description,
      weight: weightOf(tuning, s),
      defaultWeight: s.weight,
      params: (s.params ?? []).map((p) => ({ ...p, value: tuning.signals[s.key]?.params?.[p.key] ?? p.default })),
    })),
  };
}

function whole(value: unknown, min: number, max: number, what: string): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, `${what} must be a whole number from ${min} to ${max}`);
  return n;
}

export async function saveSettings(orgId: string, userId: string, input: Record<string, unknown>) {
  const now = await tuningOf(orgId);
  const next: Tuning = { ...now, signals: structuredClone(now.signals) };
  if (input.redScore !== undefined) next.redScore = whole(input.redScore, 1, 100, 'The red score');
  if (input.amberScore !== undefined) next.amberScore = whole(input.amberScore, 1, 100, 'The amber score');
  if (next.amberScore >= next.redScore) throw new ApiError(400, 'The amber score must be lower than the red score');
  if (input.digestEnabled !== undefined) next.digestEnabled = input.digestEnabled === true;
  if (input.digestWeekday !== undefined) next.digestWeekday = whole(input.digestWeekday, 0, 6, 'The digest day');
  if (input.signals !== undefined) {
    if (!Array.isArray(input.signals)) throw new ApiError(400, 'Signals must be a list');
    const known = new Map((await riskSignals()).map((s) => [s.key, s]));
    for (const raw of input.signals as Array<{ key?: string; weight?: unknown; params?: Record<string, unknown> } | null>) {
      const signal = known.get(String(raw?.key));
      if (!raw || !signal) throw new ApiError(400, 'Unknown risk signal');
      const mine = { ...next.signals[signal.key] };
      // Defaults are not stored, so a better default later still reaches this workspace.
      if (raw.weight !== undefined) {
        const weight = whole(raw.weight, 0, 100, `The weight of "${signal.label}"`);
        if (weight === signal.weight) delete mine.weight;
        else mine.weight = weight;
      }
      const params = { ...mine.params };
      for (const p of signal.params ?? []) {
        if (raw.params?.[p.key] === undefined) continue;
        const value = whole(raw.params[p.key], p.min, p.max, `"${p.label}" of "${signal.label}"`);
        if (value === p.default) delete params[p.key];
        else params[p.key] = value;
      }
      next.signals[signal.key] = { ...(mine.weight === undefined ? {} : { weight: mine.weight }), ...(Object.keys(params).length ? { params } : {}) };
      if (!Object.keys(next.signals[signal.key]).length) delete next.signals[signal.key];
    }
  }
  await RadarSettings.findOneAndUpdate({ taskflowOrganizationId: orgId }, { $set: next }, { upsert: true });
  forget(orgId);
  logAudit({ userId, action: 'radar.settings.update', resourceType: 'radar', resourceId: orgId });
  return getSettings(orgId);
}

// ── Working it out ────────────────────────────────────────────────────────

type Hit = { signal: RiskSignal; severity: number; reason: string };
type Found = { key: string; ring: Ring; ref: RiskRef; hits: Hit[]; title?: string; ownerId: string | null; departments: string[]; teamIds: string[]; employeeUserId?: string };
type Facts = {
  at: Date;
  tuning: Tuning;
  records: Map<string, Found>;
  /** Signals that were checked, and those that failed. */
  checked: RiskSignal[];
  failed: RiskSignal[];
  teams: Array<{ id: string; name: string }>;
};
const recordKey = (ring: string, ref: { type: string; id: string }) => `${ring}:${ref.type}:${ref.id}`;

async function compute(orgId: string, now: Date): Promise<Facts> {
  const ctx = new RadarContext(toOrgOid(orgId), now);
  const [all, tuning, modules] = await Promise.all([riskSignals(), tuningOf(orgId), getPlatformEnabledModules(orgId)]);
  const active = all.filter((s) => weightOf(tuning, s) > 0 && isModuleEnabled(s.module, modules));
  const checked: RiskSignal[] = [];
  const failed: RiskSignal[] = [];
  const records = new Map<string, Found>();
  const results = await Promise.all(
    active.map(async (signal) => {
      try {
        const params = tuning.signals[signal.key]?.params ?? {};
        const hits = await signal.collect(ctx, (key) => params[key] ?? signal.params?.find((p) => p.key === key)?.default ?? 0);
        checked.push(signal);
        return hits.map((h) => ({ ...h, signal }));
      } catch (err) {
        // One broken signal must not hide the others, nor look like all is well.
        console.error(`[radar] signal ${signal.key} failed:`, err);
        failed.push(signal);
        return [];
      }
    })
  );
  for (const h of results.flat()) {
    if (!(h.severity > 0)) continue;
    const key = recordKey(h.signal.ring, h.ref);
    if (!records.has(key)) records.set(key, { key, ring: h.signal.ring, ref: h.ref, hits: [], ownerId: null, departments: [], teamIds: [] });
    records.get(key)!.hits.push({ signal: h.signal, severity: Math.min(1, h.severity), reason: h.reason });
  }

  // Owner, department and teams of each record: what the radar is filtered by.
  const [employees, projects, accounts, teams] = await Promise.all([
    ctx.employees(),
    ctx.projects(),
    ctx.accounts(),
    ResourceTeam.find({ taskflowOrganizationId: ctx.orgOid }).select('name memberIds projectIds').lean(),
  ]);
  const employeeById = new Map(employees.map((e) => [String(e._id), e]));
  const departmentOf = new Map(employees.filter((e) => e.userId && e.department?.trim()).map((e) => [String(e.userId), e.department!.trim()]));
  const projectById = new Map(projects.map((p) => [String(p._id), p]));
  const accountById = new Map(accounts.map((a) => [String(a._id), a]));
  const projectsOfAccount = (id: string) => [...(accountById.get(id)?.projectIds ?? []).map(String), ...projects.filter((p) => String(p.crmAccountId ?? '') === id).map((p) => String(p._id))];
  const teamsWith = (userId: string | null, projectIds: string[]) => teams.filter((t) => (userId && (t.memberIds ?? []).some((m) => String(m) === userId)) || (t.projectIds ?? []).some((p) => projectIds.includes(String(p)))).map((t) => String(t._id));
  const invoices = [...records.values()].filter((r) => r.ref.type === 'invoice').map((r) => r.ref.id);
  const accountOfInvoice = new Map<string, string>();
  if (invoices.length) {
    for (const i of await BillingInvoice.find({ _id: { $in: invoices } }).select('accountId').lean()) if (i.accountId) accountOfInvoice.set(String(i._id), String(i.accountId));
  }
  for (const r of records.values()) {
    if (r.ref.type === 'employee') {
      const e = employeeById.get(r.ref.id);
      r.title = e?.name;
      r.employeeUserId = e?.userId ? String(e.userId) : undefined;
      const manager = e?.managerId ? employeeById.get(String(e.managerId)) : undefined;
      r.ownerId = manager?.userId ? String(manager.userId) : null;
      r.departments = e?.department?.trim() ? [e.department.trim()] : [];
      r.teamIds = r.employeeUserId ? teamsWith(r.employeeUserId, []) : [];
      continue;
    }
    let projectIds: string[] = [];
    if (r.ref.type === 'project') {
      const lead = projectById.get(r.ref.id)?.lead;
      r.ownerId = lead ? String(lead) : null;
      projectIds = [r.ref.id];
    } else {
      const account = r.ref.type === 'invoice' ? accountOfInvoice.get(r.ref.id) : r.ref.type === 'account' ? r.ref.id : undefined;
      const owner = account ? accountById.get(account)?.ownerId : undefined;
      r.ownerId = owner ? String(owner) : null;
      if (account) projectIds = projectsOfAccount(account);
    }
    r.teamIds = teamsWith(r.ownerId, projectIds);
    const department = r.ownerId ? departmentOf.get(r.ownerId) : undefined;
    r.departments = department ? [department] : [];
  }

  return {
    at: now,
    tuning,
    records,
    checked,
    failed,
    teams: teams.map((t) => ({ id: String(t._id), name: t.name })),
  };
}

const KEEP_MS = 5 * 60_000;
const cache = new Map<string, { at: number; facts: Promise<Facts> }>();
const forget = (orgId: string) => cache.delete(orgId);

/** The whole workspace's risks, before anyone's permissions. Kept for a few minutes: what is shown is decided per viewer, each time. */
async function factsOf(orgId: string, fresh = false, now = new Date()): Promise<Facts> {
  const held = cache.get(orgId);
  if (!fresh && held && Date.now() - held.at < KEEP_MS) return held.facts;
  const entry = { at: Date.now(), facts: compute(orgId, now) };
  cache.set(orgId, entry);
  entry.facts.catch(() => cache.get(orgId) === entry && forget(orgId));
  return entry.facts;
}

// ── Who sees what ─────────────────────────────────────────────────────────

/** One viewer's eyes: which records they may open, and which signals on each. */
class Sight {
  readonly access: GraphAccess;
  private projects = new Map<string, Promise<string[] | 'all'>>();
  constructor(
    readonly orgId: string,
    readonly viewer: Viewer,
    /** The viewer's own employee records, and everyone's manager: read each time, so a new reporting line counts at once. */
    private own: Set<string>,
    private managerOf: Map<string, string>
  ) {
    this.access = GraphAccess.for(orgId, viewer);
  }
  static async of(orgId: string, viewer: Viewer): Promise<Sight> {
    const people = await HrmsEmployee.find({ taskflowOrganizationId: orgId, archivedAt: null, status: { $ne: 'terminated' } }).select('userId managerId').lean();
    return new Sight(
      orgId,
      viewer,
      new Set(people.filter((e) => String(e.userId ?? '') === viewer.userId).map((e) => String(e._id))),
      new Map(people.filter((e) => e.managerId).map((e) => [String(e._id), String(e.managerId)]))
    );
  }

  /** Whether the viewer is above this employee in the reporting line. */
  manages(employeeId: string): boolean {
    const seen = new Set<string>();
    for (let up = this.managerOf.get(employeeId); up && !seen.has(up); up = this.managerOf.get(up)) {
      if (this.own.has(up)) return true;
      seen.add(up);
    }
    return false;
  }
  private isSelf = (employeeId: string) => this.own.has(employeeId);

  /** Records this viewer may open, with their name and page. People: HR within its reach and their managers, never themselves. */
  async open(refs: Array<{ ref: RiskRef; title?: string }>): Promise<Map<string, { title: string; subtitle?: string; link: string | null; hr: boolean }>> {
    const out = new Map<string, { title: string; subtitle?: string; link: string | null; hr: boolean }>();
    const people = refs.filter((r) => r.ref.type === 'employee' && !this.isSelf(r.ref.id));
    const records = [...refs.filter((r) => r.ref.type !== 'employee' && r.ref.type !== 'company'), ...people].map((r) => ({ type: r.ref.type as RecordType, id: r.ref.id }));
    for (const [key, s] of await visibleSummaries(this.access, records)) out.set(key, { title: s.title, subtitle: s.subtitle, link: s.link, hr: true });
    const reach = people.length ? await this.access.hrReach() : null;
    for (const p of people) {
      const key = `employee:${p.ref.id}`;
      if (out.has(key) && !reaches(reach, p.ref.id)) out.delete(key);
      if (!out.has(key) && p.title && this.manages(p.ref.id)) out.set(key, { title: p.title, link: '/me?tab=team', hr: false });
    }
    for (const r of refs) {
      if (r.ref.type === 'company' && r.ref.id === this.orgId && (await this.access.can('accounts', [T.PLATFORM.PROFITABILITY.READ]))) out.set(`company:${r.ref.id}`, { title: 'Company cash', link: '/core/insights', hr: true });
    }
    return out;
  }

  private projectPermissions(id: string) {
    if (!this.projects.has(id)) this.projects.set(id, projectAccessFor(id, this.viewer.userId, this.viewer.permissions).then((a) => (a.full ? 'all' : [...a.held.keys()])));
    return this.projects.get(id)!;
  }

  /** Whether one signal of a record the viewer can open may be shown to them. */
  async sees(signal: RiskSignal, ref: RiskRef, hr: boolean): Promise<boolean> {
    if (ref.type === 'employee') {
      if (signal.managers && this.manages(ref.id)) return true;
      if (!hr) return false;
    }
    if (signal.sees && !(await this.access.canSeeType(signal.sees))) return false;
    if (signal.needs && !signal.needs.some((p) => userHasPermission(this.viewer.permissions, p))) return false;
    if (signal.projectNeeds && ref.type === 'project') {
      const held = await this.projectPermissions(ref.id);
      return held === 'all' || userHasPermission(held, signal.projectNeeds);
    }
    return true;
  }
}

type Seen = Found & { title: string; subtitle?: string; link: string | null; visible: Set<string>; score: number; level: Level };

const levelOf = (score: number, t: Tuning): Level => (score >= t.redScore ? 'red' : score >= t.amberScore ? 'amber' : 'watch');
const points = (tuning: Tuning, s: RiskSignal, severity: number) => weightOf(tuning, s) * severity;
const scoreOf = (n: number) => Math.min(100, Math.round(n));

/** The risks one viewer may see, scored only from the signals they may see. */
async function seenBy(facts: Facts, sight: Sight, only?: string): Promise<Seen[]> {
  const list = [...facts.records.values()].filter((r) => !only || r.key === only);
  const open = await sight.open(list);
  const out: Seen[] = [];
  for (const r of list) {
    const record = open.get(`${r.ref.type}:${r.ref.id}`);
    if (!record) continue;
    const hits: Hit[] = [];
    for (const h of r.hits) if (await sight.sees(h.signal, r.ref, record.hr)) hits.push(h);
    if (!hits.length) continue;
    hits.sort((a, b) => points(facts.tuning, b.signal, b.severity) - points(facts.tuning, a.signal, a.severity));
    const visible = new Set<string>();
    for (const s of facts.checked) if (s.ring === r.ring && (await sight.sees(s, r.ref, record.hr))) visible.add(s.key);
    const score = scoreOf(hits.reduce((s, h) => s + points(facts.tuning, h.signal, h.severity), 0));
    out.push({ ...r, hits, title: record.title, subtitle: record.subtitle, link: record.link, visible, score, level: levelOf(score, facts.tuning) });
  }
  return out.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
}

// ── Trends ────────────────────────────────────────────────────────────────

export const radarDay = async (orgId: string, now = new Date()) => wallClock(now, await companyZone(orgId)).ymd;
const shiftDay = (ymd: string, days: number) => new Date(Date.parse(`${ymd}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The night to compare with: a week ago, or the nearest one before it (up to a month). */
async function weekAgo(orgId: string, now: Date) {
  const day = await radarDay(orgId, now);
  return RadarDay.findOne({ taskflowOrganizationId: orgId, day: { $lte: shiftDay(day, -7), $gte: shiftDay(day, -35) } }).sort({ day: -1 }).lean<IRadarDay>();
}

/** What a record scored on an earlier night, from the given signals and today's weights. */
function pastScore(facts: Facts, then: Pick<IRadarDay, 'rows'>, record: string, signals: Set<string>): number {
  const row = then.rows.find((r) => r.record === record);
  return scoreOf((row?.hits ?? []).filter((h) => signals.has(h.signal)).reduce((s, h) => s + points(facts.tuning, facts.checked.find((c) => c.key === h.signal)!, h.severity), 0));
}

function trendOf(facts: Facts, then: IRadarDay | null, r: Seen) {
  if (!then) return null;
  // Compare like with like: only signals checked both then and now.
  const both = new Set(then.signals.filter((s) => r.visible.has(s)));
  if (!both.size) return null;
  const now = scoreOf(r.hits.filter((h) => both.has(h.signal.key)).reduce((s, h) => s + points(facts.tuning, h.signal, h.severity), 0));
  return { change: now - pastScore(facts, then, r.key, both), since: then.day };
}

/** Saves tonight's radar; the last one of a day wins. */
export async function takeSnapshot(orgId: string, now = new Date()) {
  const facts = await factsOf(orgId, true, now);
  const rows = [...facts.records.values()].map((r) => ({ record: r.key, hits: r.hits.map((h) => ({ signal: h.signal.key, severity: Math.round(h.severity * 1000) / 1000 })) }));
  await RadarDay.updateOne({ taskflowOrganizationId: orgId, day: await radarDay(orgId, now) }, { $set: { signals: facts.checked.map((s) => s.key), rows, createdAt: now } }, { upsert: true });
}

// ── The radar ─────────────────────────────────────────────────────────────

async function namesOf(ids: Array<string | null | undefined>) {
  const users = await User.find({ _id: { $in: [...new Set(ids.filter(Boolean))] } }).select('name email').lean();
  return new Map(users.map((u) => [String(u._id), u.name ?? u.email]));
}

function present(facts: Facts, r: Seen, names: Map<string, string>, then: IRadarDay | null, followUps: number) {
  return {
    key: r.key,
    ring: r.ring,
    type: r.ref.type,
    id: r.ref.id,
    title: r.title,
    subtitle: r.subtitle ?? null,
    link: r.link,
    score: r.score,
    level: r.level,
    trend: trendOf(facts, then, r),
    reasons: r.hits.map((h) => ({ signal: h.signal.key, label: h.signal.label, text: h.reason, points: Math.round(points(facts.tuning, h.signal, h.severity)) })),
    owner: r.ownerId ? { id: r.ownerId, name: names.get(r.ownerId) ?? 'Unknown' } : null,
    departments: r.departments,
    teamIds: r.teamIds,
    followUps,
  };
}

export async function getRadar(orgId: string, viewer: Viewer, fresh = false, now = new Date()) {
  const facts = await factsOf(orgId, fresh, now);
  const sight = await Sight.of(orgId, viewer);
  const [seen, then, followUps] = await Promise.all([seenBy(facts, sight), weekAgo(orgId, now), RiskFollowUp.find({ taskflowOrganizationId: orgId, status: 'open' }).select('ring recordType recordId').lean()]);
  const names = await namesOf(seen.map((r) => r.ownerId));
  const open = new Map<string, number>();
  for (const f of followUps) {
    const key = recordKey(f.ring, { type: f.recordType, id: f.recordId });
    open.set(key, (open.get(key) ?? 0) + 1);
  }
  const risks = seen.map((r) => present(facts, r, names, then, open.get(r.key) ?? 0));
  const teams = new Set(risks.flatMap((r) => r.teamIds));
  return {
    computedAt: facts.at.toISOString(),
    redScore: facts.tuning.redScore,
    amberScore: facts.tuning.amberScore,
    risks,
    teams: facts.teams.filter((t) => teams.has(t.id)).sort((a, b) => a.name.localeCompare(b.name)),
    /** Checks that did not work this time, so an empty ring is not taken for a healthy one. */
    failed: facts.failed.map((s) => s.label),
    canManage: userHasPermission(viewer.permissions, T.RADAR.MANAGE),
  };
}

function parseRef(ring: unknown, type: unknown, id: unknown): { ring: Ring; ref: RiskRef } {
  const ok = RINGS.includes(ring as Ring) && (type === 'company' || isRecordType(type)) && mongoose.isObjectIdOrHexString(id);
  if (!ok) throw new ApiError(404, 'Risk not found');
  return { ring: ring as Ring, ref: { type: type as RiskRef['type'], id: String(id) } };
}

/** One risk with its score over the last 12 weeks and its follow-ups. */
export async function getRisk(orgId: string, viewer: Viewer, ringIn: string, typeIn: string, id: string, now = new Date()) {
  const { ring, ref } = parseRef(ringIn, typeIn, id);
  const key = recordKey(ring, ref);
  const facts = await factsOf(orgId);
  const [risk] = await seenBy(facts, await Sight.of(orgId, viewer), key);
  if (!risk) throw new ApiError(404, 'Risk not found');
  const today = await radarDay(orgId, now);
  const [then, days, followUps] = await Promise.all([
    weekAgo(orgId, now),
    RadarDay.find({ taskflowOrganizationId: orgId, day: { $gte: shiftDay(today, -84), $lt: today } }, { day: 1, signals: 1, rows: { $elemMatch: { record: key } } }).sort({ day: 1 }).lean<IRadarDay[]>(),
    RiskFollowUp.find({ taskflowOrganizationId: orgId, ring, recordType: ref.type, recordId: ref.id }).sort({ status: -1, _id: -1 }).limit(50).lean<IRiskFollowUp[]>(),
  ]);
  const names = await namesOf([risk.ownerId, ...followUps.flatMap((f) => [String(f.assigneeId), String(f.createdBy)])]);
  return {
    ...present(facts, risk, names, then, followUps.filter((f) => f.status === 'open').length),
    history: [...days.map((d) => ({ day: d.day, score: pastScore(facts, { rows: d.rows ?? [] }, key, new Set(d.signals.filter((s) => risk.visible.has(s)))) })), { day: today, score: risk.score }],
    followUpList: followUps.map((f) => presentFollowUp(f, names, viewer)),
  };
}

// ── Follow-ups ────────────────────────────────────────────────────────────

const mayClose = (f: IRiskFollowUp, viewer: Viewer) => [String(f.assigneeId), String(f.createdBy)].includes(viewer.userId);
const presentFollowUp = (f: IRiskFollowUp, names: Map<string, string>, viewer: Viewer) => ({
  id: String(f._id),
  ring: f.ring,
  type: f.recordType,
  recordId: f.recordId,
  assignee: { id: String(f.assigneeId), name: names.get(String(f.assigneeId)) ?? 'Unknown' },
  createdBy: { id: String(f.createdBy), name: names.get(String(f.createdBy)) ?? 'Unknown' },
  note: f.note ?? '',
  dueDate: f.dueDate ? f.dueDate.toISOString().slice(0, 10) : null,
  status: f.status,
  outcome: f.outcome ?? '',
  createdAt: f.createdAt.toISOString(),
  doneAt: f.doneAt?.toISOString() ?? null,
  canClose: f.status === 'open' && mayClose(f, viewer),
});

async function viewerOf(orgId: string, userId: string): Promise<Viewer | null> {
  if (!mongoose.isObjectIdOrHexString(userId) || !(await OrganizationMember.exists({ organization: orgId, user: userId, status: 'active' }))) return null;
  const user = await User.findOne({ _id: userId, enabled: { $ne: false }, isServiceAccount: { $ne: true } }).select('role roleId mustChangePassword permissionOverrides').lean();
  return user ? { userId, permissions: await permissionsFor(user as never, orgId) } : null;
}

export async function addFollowUp(orgId: string, viewer: Viewer, input: Record<string, unknown>) {
  const { ring, ref } = parseRef(input.ring, input.type, input.id);
  const facts = await factsOf(orgId);
  const [risk] = await seenBy(facts, await Sight.of(orgId, viewer), recordKey(ring, ref));
  if (!risk) throw new ApiError(404, 'Risk not found');
  const assigneeId = String(input.assigneeId ?? '');
  const assignee = await viewerOf(orgId, assigneeId);
  if (!assignee) throw new ApiError(400, 'Choose someone who works in this workspace');
  // Being asked to look into something must not show anyone a risk they could not see themselves.
  if (!(await seenBy(facts, await Sight.of(orgId, assignee), risk.key)).length) {
    const name = (await namesOf([assigneeId])).get(assigneeId);
    throw new ApiError(400, `${name} has no access to this risk, so they could not follow it up. Choose someone else, or give them access first.`);
  }
  const note = String(input.note ?? '').trim();
  if (note.length > 2000) throw new ApiError(400, 'The note is too long (2000 characters at most)');
  let dueDate: Date | null = null;
  if (input.dueDate) {
    const raw = String(input.dueDate);
    dueDate = new Date(`${raw}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(dueDate.getTime())) throw new ApiError(400, 'The due date must be a date such as 2026-12-31');
    if (dueDate < localToday()) throw new ApiError(400, 'The due date is in the past');
  }
  const doc = await RiskFollowUp.create({ taskflowOrganizationId: orgId, ring, recordType: ref.type, recordId: ref.id, assigneeId, createdBy: viewer.userId, note, dueDate });
  logAudit({ userId: viewer.userId, action: 'radar.follow_up.create', resourceType: 'risk_follow_up', resourceId: String(doc._id), meta: { ring, recordType: ref.type, recordId: ref.id, assigneeId } });
  const names = await namesOf([assigneeId, viewer.userId]);
  if (assigneeId !== viewer.userId) {
    await notifyUser({
      userId: assigneeId,
      eventKey: 'risk_follow_up',
      title: `${names.get(viewer.userId)} asked you to follow up on ${risk.title}`,
      body: [note, dueDate && `Due ${String(input.dueDate)}.`].filter(Boolean).join(' '),
      link: '/radar?tab=follow-ups',
    }).catch((err) => console.error('[radar] follow-up notification failed', err));
  }
  return presentFollowUp(doc.toObject() as IRiskFollowUp, names, viewer);
}

/** Follow-ups given to me or by me. The record's name only while I may still open it. */
export async function myFollowUps(orgId: string, viewer: Viewer) {
  const rows = await RiskFollowUp.find({ taskflowOrganizationId: orgId, $or: [{ assigneeId: viewer.userId }, { createdBy: viewer.userId }] }).sort({ status: -1, dueDate: 1, _id: -1 }).limit(200).lean<IRiskFollowUp[]>();
  if (!rows.length) return [];
  const facts = await factsOf(orgId);
  const sight = await Sight.of(orgId, viewer);
  const keyOf = (f: IRiskFollowUp) => recordKey(f.ring, { type: f.recordType, id: f.recordId });
  const refs = rows.map((f) => ({ ref: { type: f.recordType, id: f.recordId } as RiskRef, title: facts.records.get(keyOf(f))?.title }));
  // Someone no longer at risk is not in the radar, but their follow-up keeps its name.
  const nameless = refs.filter((r) => r.ref.type === 'employee' && !r.title);
  if (nameless.length) {
    const found = new Map((await HrmsEmployee.find({ _id: { $in: nameless.map((r) => r.ref.id) }, taskflowOrganizationId: orgId }).select('name').lean()).map((e) => [String(e._id), e.name]));
    for (const r of nameless) r.title = found.get(r.ref.id);
  }
  const [open, seen, names] = await Promise.all([sight.open(refs), seenBy(facts, sight), namesOf(rows.flatMap((f) => [String(f.assigneeId), String(f.createdBy)]))]);
  const risks = new Map(seen.map((r) => [r.key, r]));
  return rows.map((f) => {
    const record = open.get(`${f.recordType}:${f.recordId}`);
    const risk = record && risks.get(keyOf(f));
    return {
      ...presentFollowUp(f, names, viewer),
      title: record?.title ?? null,
      link: record?.link ?? null,
      /** Null once the risk is gone. */
      risk: risk ? { level: risk.level, score: risk.score, reasons: risk.hits.map((h) => h.reason) } : null,
    };
  });
}

export async function closeFollowUp(orgId: string, viewer: Viewer, id: string, outcome: unknown) {
  if (!mongoose.isObjectIdOrHexString(id)) throw new ApiError(404, 'Follow-up not found');
  const mine = { _id: id, taskflowOrganizationId: orgId, $or: [{ assigneeId: viewer.userId }, { createdBy: viewer.userId }] };
  const text = String(outcome ?? '').trim();
  if (text.length > 2000) throw new ApiError(400, 'The outcome is too long (2000 characters at most)');
  const doc = await RiskFollowUp.findOneAndUpdate({ ...mine, status: 'open' }, { $set: { status: 'done', outcome: text, doneBy: viewer.userId, doneAt: new Date() } }, { new: true }).lean<IRiskFollowUp>();
  if (!doc) throw (await RiskFollowUp.exists(mine)) ? new ApiError(409, 'This follow-up is already done') : new ApiError(404, 'Follow-up not found');
  logAudit({ userId: viewer.userId, action: 'radar.follow_up.done', resourceType: 'risk_follow_up', resourceId: id });
  const names = await namesOf([String(doc.assigneeId), String(doc.createdBy)]);
  if (String(doc.createdBy) !== viewer.userId) {
    // No record name: the asker may have lost access to it since.
    await notifyUser({ userId: String(doc.createdBy), eventKey: 'risk_follow_up', title: `${names.get(viewer.userId) ?? 'Someone'} finished a risk follow-up`, body: text, link: '/radar?tab=follow-ups' }).catch((err) => console.error('[radar] follow-up notification failed', err));
  }
  return presentFollowUp(doc, names, viewer);
}

// ── Weekly digest ─────────────────────────────────────────────────────────

/** What turned red since last week, as this person sees it. */
export async function newRedFor(orgId: string, viewer: Viewer, now = new Date()) {
  const facts = await factsOf(orgId);
  const [seen, then] = await Promise.all([seenBy(facts, await Sight.of(orgId, viewer)), weekAgo(orgId, now)]);
  const red = seen.filter((r) => r.level === 'red');
  return {
    total: red.length,
    items: red.filter((r) => {
      if (!then) return true;
      const before = pastScore(facts, then, r.key, new Set(then.signals.filter((s) => r.visible.has(s))));
      return before < facts.tuning.redScore;
    }),
  };
}

export async function digestAudience(orgId: string): Promise<Viewer[]> {
  const members = await OrganizationMember.find({ organization: orgId, status: 'active' }).distinct('user');
  const out: Viewer[] = [];
  for (const id of members) {
    const viewer = await viewerOf(orgId, String(id));
    if (viewer && canOpenRadar(viewer.permissions)) out.push(viewer);
  }
  return out;
}
export const digestSettings = async (orgId: string) => {
  const { digestEnabled, digestWeekday } = await tuningOf(orgId);
  return { digestEnabled, digestWeekday };
};
export const radarOrg = (orgId?: string | null) => requireWorkspaceId(orgId);
