/**
 * Sales targets per person or team (AUT-48).
 *
 * A target is an amount for one person or one internal team (Resources → Teams), for one month or quarter,
 * on one metric:
 *   won_value — value of deals won in the period, converted to the target's currency
 *   won_count — number of deals won in the period
 *   new_leads — leads created in the period
 * Deals count for their owner and leads for their assignee; a team counts its members. A deal is won in the
 * period its `wonAt` falls in (deals won before AUT-48 use their last update).
 *
 * Who sees what follows the AUT-29 CRM scope: everyone sees their own targets and those of teams they belong
 * to; with a wider scope, the people within it and teams they lead or whose members are all within it;
 * "all" sees every target. Setting targets needs the target permission and the same reach.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmLead } from '../models/crmLead.model';
import { ResourceTeam } from '../../resources/models/resourceTeam.model';
import { CurrencyExchangeRate } from '../../core/models/currencyExchangeRate.model';
import { fxFor } from '../../core/fx.service';
import { CoreCompanySettings } from '../../core/models/coreCompanySettings.model';
import { crmReaches, type CrmReach } from '../crmScope';

type Oid = mongoose.Types.ObjectId;
type Ws = string | null | undefined;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const isId = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);

export const TARGET_METRICS = ['won_value', 'won_count', 'new_leads'] as const;
export type TargetMetric = (typeof TARGET_METRICS)[number];
export type PeriodType = 'month' | 'quarter';

export interface ICrmSalesTarget {
  taskflowOrganizationId: Oid;
  subjectType: 'person' | 'team';
  userId?: Oid;
  teamId?: Oid;
  periodType: PeriodType;
  /** First day of the month or quarter, UTC. */
  periodStart: Date;
  metric: TargetMetric;
  amount: number;
  /** For won_value. */
  currency?: string;
  notes?: string;
  createdBy?: Oid;
  updatedBy?: Oid;
  createdAt?: Date;
  updatedAt?: Date;
}

const targetSchema = new Schema<ICrmSalesTarget>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    subjectType: { type: String, enum: ['person', 'team'], required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'User' },
    teamId: { type: Schema.Types.ObjectId, ref: 'ResourceTeam' },
    periodType: { type: String, enum: ['month', 'quarter'], required: true },
    periodStart: { type: Date, required: true },
    metric: { type: String, enum: TARGET_METRICS, required: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, uppercase: true, trim: true },
    notes: { type: String, trim: true },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
// One target per subject, period and metric.
targetSchema.index(
  { taskflowOrganizationId: 1, subjectType: 1, userId: 1, teamId: 1, periodType: 1, periodStart: 1, metric: 1 },
  { unique: true }
);
targetSchema.index({ taskflowOrganizationId: 1, periodStart: 1 });

export const CrmSalesTarget = mongoose.model<ICrmSalesTarget>('CrmSalesTarget', targetSchema);

// ── Periods (pure) ────────────────────────────────────────────────────────

/** "2026-11" (month) or "2026-Q4" (quarter) → start and end (exclusive), UTC. */
export function parsePeriod(period: string): { periodType: PeriodType; start: Date; end: Date; label: string } {
  const q = /^(\d{4})-Q([1-4])$/i.exec(period.trim());
  if (q) {
    const y = Number(q[1]);
    const m = (Number(q[2]) - 1) * 3;
    return { periodType: 'quarter', start: new Date(Date.UTC(y, m, 1)), end: new Date(Date.UTC(y, m + 3, 1)), label: `${y}-Q${q[2]}` };
  }
  const mo = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(period.trim());
  if (mo) {
    const y = Number(mo[1]);
    const m = Number(mo[2]) - 1;
    return { periodType: 'month', start: new Date(Date.UTC(y, m, 1)), end: new Date(Date.UTC(y, m + 1, 1)), label: `${mo[1]}-${mo[2]}` };
  }
  throw new ApiError(400, 'Period must look like 2026-11 (month) or 2026-Q4 (quarter)');
}

export function periodLabel(periodType: PeriodType, start: Date): string {
  const y = start.getUTCFullYear();
  return periodType === 'quarter' ? `${y}-Q${Math.floor(start.getUTCMonth() / 3) + 1}` : `${y}-${String(start.getUTCMonth() + 1).padStart(2, '0')}`;
}

/** The current month or quarter. */
export function currentPeriod(periodType: PeriodType, now = new Date()): string {
  return periodLabel(periodType, new Date(Date.UTC(now.getUTCFullYear(), periodType === 'quarter' ? Math.floor(now.getUTCMonth() / 3) * 3 : now.getUTCMonth(), 1)));
}

// ── Who is in a target, and who may see or set it ─────────────────────────

type TeamRow = { _id: Oid; name: string; memberIds?: Oid[]; leadId?: Oid | null };

/** The people a target counts: the person, or the team's members. */
function peopleOf(t: Pick<ICrmSalesTarget, 'subjectType' | 'userId' | 'teamId'>, teams: Map<string, TeamRow>): string[] {
  if (t.subjectType === 'person') return t.userId ? [String(t.userId)] : [];
  return (teams.get(String(t.teamId))?.memberIds ?? []).map(String);
}

/** Whether a viewer may see (or, with the target permission, set) a target for this person or team. */
export function reachesSubject(reach: CrmReach, viewerId: string, t: Pick<ICrmSalesTarget, 'subjectType' | 'userId' | 'teamId'>, teams: Map<string, TeamRow>, mode: 'see' | 'set'): boolean {
  if (reach === null) return true;
  if (t.subjectType === 'person') return crmReaches(reach, t.userId);
  const team = teams.get(String(t.teamId));
  if (!team) return false;
  if (String(team.leadId ?? '') === viewerId) return true;
  const members = (team.memberIds ?? []).map(String);
  // Members see their own team's target; setting it needs reach over everyone in the team.
  if (mode === 'see' && members.includes(viewerId)) return true;
  return members.length > 0 && members.every((m) => crmReaches(reach, m));
}

// ── Progress ──────────────────────────────────────────────────────────────

/** Latest rate to USD per currency for the workspace (USD = 1). */
export async function ratesToUsd(orgOid: Oid): Promise<Map<string, number>> {
  // Through the shared conversion service (AUT-194), so rates saved against any base still count.
  const [codes, fx] = await Promise.all([CurrencyExchangeRate.distinct('currencyCode', { taskflowOrganizationId: orgOid }), fxFor(orgOid, { base: 'USD' })]);
  const map = new Map<string, number>([['USD', 1]]);
  for (const c of codes as string[]) {
    const r = fx.rate(c);
    if (r) map.set(c, r);
  }
  return map;
}

/** Convert an amount between currencies through USD; null when a rate is missing. */
export function convert(amount: number, from: string, to: string, rates: Map<string, number>): number | null {
  const f = (from || 'USD').toUpperCase();
  const t = (to || 'USD').toUpperCase();
  if (f === t) return amount;
  const rf = rates.get(f);
  const rt = rates.get(t);
  if (!rf || !rt) return null;
  return (amount * rf) / rt;
}

type Wins = Array<{ ownerId?: Oid; value?: number; currency?: string }>;

async function periodFacts(orgOid: Oid, people: string[], start: Date, end: Date) {
  const ids = people.map(oid);
  const [wins, leads] = await Promise.all([
    CrmDeal.find({
      taskflowOrganizationId: orgOid,
      status: 'won',
      ownerId: { $in: ids },
      $or: [{ wonAt: { $gte: start, $lt: end } }, { wonAt: null, updatedAt: { $gte: start, $lt: end } }],
    })
      .select('ownerId value currency')
      .lean() as Promise<Wins>,
    CrmLead.aggregate<{ _id: Oid; n: number }>([
      { $match: { taskflowOrganizationId: orgOid, assigneeId: { $in: ids }, createdAt: { $gte: start, $lt: end } } },
      { $group: { _id: '$assigneeId', n: { $sum: 1 } } },
    ]),
  ]);
  return { wins, leads };
}

function progressFor(
  t: ICrmSalesTarget & { _id: unknown },
  people: string[],
  facts: { wins: Wins; leads: Array<{ _id: Oid; n: number }> },
  rates: Map<string, number>
) {
  const mine = new Set(people);
  if (t.metric === 'new_leads') {
    return { actual: facts.leads.filter((l) => mine.has(String(l._id))).reduce((s, l) => s + l.n, 0), unconverted: 0 };
  }
  const wins = facts.wins.filter((d) => mine.has(String(d.ownerId)));
  if (t.metric === 'won_count') return { actual: wins.length, unconverted: 0 };
  let actual = 0;
  let unconverted = 0;
  for (const d of wins) {
    const v = convert(d.value ?? 0, d.currency ?? 'USD', t.currency ?? 'USD', rates);
    if (v === null) unconverted++;
    else actual += v;
  }
  return { actual: Math.round(actual * 100) / 100, unconverted };
}

/** How far through the period we are (0–1), to judge "on track". */
function elapsed(start: Date, end: Date, now = new Date()): number {
  return Math.min(1, Math.max(0, (now.getTime() - start.getTime()) / (end.getTime() - start.getTime())));
}

// ── Listing ───────────────────────────────────────────────────────────────

async function teamsMap(orgOid: Oid): Promise<Map<string, TeamRow>> {
  const rows = (await ResourceTeam.find({ taskflowOrganizationId: orgOid }).select('name memberIds leadId').lean()) as TeamRow[];
  return new Map(rows.map((t) => [String(t._id), t]));
}

/**
 * Targets for a period that the viewer may see, with progress. `onlyMine` keeps the viewer's own targets and
 * those of teams they are in (for My work).
 */
export async function listTargets(ws: Ws, viewer: { id: string; reach: CrmReach }, opts: { period?: string; onlyMine?: boolean } = {}) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const p = parsePeriod(opts.period || currentPeriod('month'));
  const teams = await teamsMap(orgOid);
  const rows = (await CrmSalesTarget.find({ taskflowOrganizationId: orgOid, periodType: p.periodType, periodStart: p.start })
    .populate('userId', 'name email')
    .lean()) as unknown as Array<ICrmSalesTarget & { _id: Oid; userId?: { _id: Oid; name?: string; email?: string } }>;
  const plain = (t: (typeof rows)[number]) => ({ ...t, userId: t.userId?._id });
  const visible = rows.filter((t) => {
    if (opts.onlyMine) {
      return t.subjectType === 'person' ? String(t.userId?._id) === viewer.id : (teams.get(String(t.teamId))?.memberIds ?? []).map(String).includes(viewer.id) || String(teams.get(String(t.teamId))?.leadId ?? '') === viewer.id;
    }
    return reachesSubject(viewer.reach, viewer.id, plain(t), teams, 'see');
  });
  const everyone = [...new Set(visible.flatMap((t) => peopleOf(plain(t), teams)))];
  const [facts, rates] = await Promise.all([periodFacts(orgOid, everyone, p.start, p.end), ratesToUsd(orgOid)]);
  const done = elapsed(p.start, p.end);
  const data = visible.map((t) => {
    const people = peopleOf(plain(t), teams);
    const { actual, unconverted } = progressFor(plain(t) as never, people, facts, rates);
    const percent = t.amount > 0 ? Math.round((actual / t.amount) * 1000) / 10 : null;
    return {
      _id: String(t._id),
      subjectType: t.subjectType,
      person: t.userId ? { _id: String(t.userId._id), name: t.userId.name, email: t.userId.email } : null,
      team: t.teamId ? { _id: String(t.teamId), name: teams.get(String(t.teamId))?.name ?? 'Deleted team', memberCount: people.length } : null,
      metric: t.metric,
      amount: t.amount,
      currency: t.metric === 'won_value' ? t.currency : undefined,
      notes: t.notes,
      actual,
      percent,
      /** Expected progress at this point of the period, for "on track" (null once the period is over). */
      expectedPercent: done >= 1 ? null : Math.round(done * 1000) / 10,
      status: percent === null ? 'no_target' : percent >= 100 ? 'met' : done >= 1 ? 'missed' : percent >= done * 100 ? 'on_track' : 'behind',
      /** Won deals whose currency had no exchange rate, left out of won value. */
      unconvertedDeals: unconverted,
      canManage: false,
    };
  });
  data.sort((a, b) => (a.subjectType === b.subjectType ? (a.person?.name ?? a.team?.name ?? '').localeCompare(b.person?.name ?? b.team?.name ?? '') : a.subjectType === 'team' ? -1 : 1));
  return { period: p.label, periodType: p.periodType, start: p.start, end: p.end, targets: data };
}

/** listTargets plus which rows the viewer may edit. */
export async function listTargetsForManager(ws: Ws, viewer: { id: string; reach: CrmReach; canManage: boolean }, period?: string) {
  const res = await listTargets(ws, viewer, { period });
  if (!viewer.canManage) return { ...res, settableTeams: [] as Array<{ _id: string; name: string }> };
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const teams = await teamsMap(orgOid);
  for (const t of res.targets) {
    t.canManage = reachesSubject(viewer.reach, viewer.id, { subjectType: t.subjectType, userId: t.person ? oid(t.person._id) : undefined, teamId: t.team ? oid(t.team._id) : undefined }, teams, 'set');
  }
  // Teams the viewer may set targets for, for the form's picker.
  const settableTeams = [...teams.values()]
    .filter((t) => reachesSubject(viewer.reach, viewer.id, { subjectType: 'team', teamId: t._id }, teams, 'set'))
    .map((t) => ({ _id: String(t._id), name: t.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return { ...res, settableTeams };
}

// ── Setting targets ───────────────────────────────────────────────────────

async function defaultCurrency(orgOid: Oid): Promise<string> {
  return (await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('baseCurrencyCode').lean())?.baseCurrencyCode ?? 'USD';
}

async function assertCanSet(orgOid: Oid, viewer: { id: string; reach: CrmReach }, subject: Pick<ICrmSalesTarget, 'subjectType' | 'userId' | 'teamId'>) {
  const teams = await teamsMap(orgOid);
  if (subject.subjectType === 'team' && !teams.has(String(subject.teamId))) throw new ApiError(400, 'Team not found');
  if (!reachesSubject(viewer.reach, viewer.id, subject, teams, 'set')) {
    throw new ApiError(403, subject.subjectType === 'person' ? 'You can only set targets for people in your reach' : 'You can only set targets for teams you lead or whose members are all in your reach');
  }
}

export async function createTarget(ws: Ws, input: Record<string, unknown>, viewer: { id: string; reach: CrmReach }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const subjectType = input.subjectType === 'team' ? 'team' : 'person';
  const subjectId = String(subjectType === 'team' ? input.teamId ?? '' : input.userId ?? '');
  if (!isId(subjectId)) throw new ApiError(400, subjectType === 'team' ? 'Choose a team' : 'Choose a person');
  const metric = String(input.metric ?? '') as TargetMetric;
  if (!TARGET_METRICS.includes(metric)) throw new ApiError(400, 'Metric must be won value, won deals or new leads');
  const p = parsePeriod(String(input.period ?? ''));
  const amount = Number(input.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new ApiError(400, 'The target must be more than zero');
  if (metric !== 'won_value' && !Number.isInteger(amount)) throw new ApiError(400, 'A count target must be a whole number');
  const subject = { subjectType, ...(subjectType === 'team' ? { teamId: oid(subjectId) } : { userId: oid(subjectId) }) } as Pick<ICrmSalesTarget, 'subjectType' | 'userId' | 'teamId'>;
  await assertCanSet(orgOid, viewer, subject);
  try {
    const doc = await CrmSalesTarget.create({
      taskflowOrganizationId: orgOid,
      ...subject,
      periodType: p.periodType,
      periodStart: p.start,
      metric,
      amount,
      currency: metric === 'won_value' ? String(input.currency || (await defaultCurrency(orgOid))).toUpperCase().slice(0, 3) : undefined,
      notes: input.notes ? String(input.notes).slice(0, 500) : undefined,
      createdBy: isId(viewer.id) ? oid(viewer.id) : undefined,
    });
    return doc.toObject();
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw new ApiError(409, 'There is already a target for this metric and period. Edit it instead.');
    throw err;
  }
}

export async function updateTarget(ws: Ws, id: string, input: Record<string, unknown>, viewer: { id: string; reach: CrmReach }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!isId(id)) throw new ApiError(404, 'Target not found');
  const t = await CrmSalesTarget.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!t) throw new ApiError(404, 'Target not found');
  await assertCanSet(orgOid, viewer, t);
  if (input.amount !== undefined) {
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0) throw new ApiError(400, 'The target must be more than zero');
    if (t.metric !== 'won_value' && !Number.isInteger(amount)) throw new ApiError(400, 'A count target must be a whole number');
    t.amount = amount;
  }
  if (input.currency !== undefined && t.metric === 'won_value') t.currency = String(input.currency || 'USD').toUpperCase().slice(0, 3);
  if (input.notes !== undefined) t.notes = String(input.notes ?? '').slice(0, 500) || undefined;
  if (isId(viewer.id)) t.updatedBy = oid(viewer.id);
  await t.save();
  return t.toObject();
}

export async function deleteTarget(ws: Ws, id: string, viewer: { id: string; reach: CrmReach }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!isId(id)) throw new ApiError(404, 'Target not found');
  const t = await CrmSalesTarget.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!t) throw new ApiError(404, 'Target not found');
  await assertCanSet(orgOid, viewer, t);
  await t.deleteOne();
  return { ok: true };
}
