/**
 * AUT-188: the org chart from reporting lines, the headcount plan (approved positions against people and open
 * hiring), and people analytics from monthly snapshots. Pay figures need pay rights; diversity totals need
 * company-wide HR reach and are only shown for groups at or above the workspace's minimum size.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { User } from '../auth/user.model';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsHiringRequest } from './models/hrmsHiringRequest.model';
import { HrmsResignation } from './models/hrmsResignation.model';
import { HrmsOffer } from './models/hrmsOffer.model';
import { HrmsJobOpening } from './models/hrmsPeople.model';
import { HrmsHeadcountPlan, HrmsPeopleSnapshot } from './models/hrmsOrgPlanning.model';
import { employeeFilter, reaches, type Reach } from './dataScope';
import { minGroupSize, suppressSmall } from './groupSize';
import { requestJobChange } from './jobChange.service';
import type { GrantActor } from '../auth/grantGuard';
import { currencyFor } from '../core/baseCurrency';

type Oid = mongoose.Types.ObjectId;
const DAY = 86_400_000;
const OPEN_HIRING = ['approved', 'opened'];

// ── Org chart ───────────────────────────────────────────────────────────────

export type OrgNode = {
  id: string;
  name: string;
  designation?: string;
  level?: string | null;
  department?: string;
  managerId: string | null;
  avatarUrl?: string | null;
  open?: boolean;
  reports: number;
};

/**
 * Everyone the viewer may see, as a tree: each node's manager is its parent. Someone whose manager the viewer can't
 * see starts a tree of their own. Open positions from approved hiring requests show as placeholders in their
 * department, under the department's most senior person the viewer can see.
 */
export async function orgChart(workspaceId: string | null | undefined, opts: { department?: string } = {}, reach: Reach = null) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const people = await HrmsEmployee.find({ taskflowOrganizationId: orgOid, archivedAt: null, status: { $ne: 'terminated' }, ...employeeFilter(reach), ...(opts.department ? { department: opts.department } : {}) })
    .select('name designation level department managerId userId')
    .lean();
  const ids = new Set(people.map((p) => String(p._id)));
  const avatars = new Map(
    (await User.find({ _id: { $in: people.map((p) => p.userId).filter(Boolean) } }).select('avatarUrl').lean()).map((u) => [String(u._id), (u as { avatarUrl?: string }).avatarUrl ?? null])
  );
  const reportsOf = new Map<string, number>();
  for (const p of people) if (p.managerId && ids.has(String(p.managerId))) reportsOf.set(String(p.managerId), (reportsOf.get(String(p.managerId)) ?? 0) + 1);
  const nodes: OrgNode[] = people.map((p) => ({
    id: String(p._id),
    name: p.name,
    designation: p.designation ?? undefined,
    level: p.level ?? null,
    department: p.department ?? undefined,
    managerId: p.managerId && ids.has(String(p.managerId)) ? String(p.managerId) : null,
    avatarUrl: p.userId ? avatars.get(String(p.userId)) ?? null : null,
    reports: reportsOf.get(String(p._id)) ?? 0,
  }));
  // The head of a department here: the person in it with the most people under them, then the earliest record.
  const headOf = (dept?: string) =>
    nodes.filter((n) => n.department === dept && !n.open).sort((a, b) => b.reports - a.reports || a.id.localeCompare(b.id))[0]?.id ?? null;
  const hiring = await HrmsHiringRequest.find({ taskflowOrganizationId: orgOid, status: { $in: OPEN_HIRING }, ...(opts.department ? { department: opts.department } : {}) })
    .select('title department level headcount')
    .lean();
  for (const h of hiring) {
    for (let i = 0; i < (h.headcount ?? 1); i++) {
      nodes.push({ id: `open:${String(h._id)}:${i}`, name: 'Open position', designation: h.title, level: h.level ?? null, department: h.department ?? undefined, managerId: headOf(h.department ?? undefined), open: true, reports: 0 });
    }
  }
  const roots = nodes.filter((n) => !n.managerId).map((n) => n.id);
  return { nodes, roots, departments: [...new Set(people.map((p) => p.department).filter(Boolean))].sort() };
}

/** Dragging someone to a new manager proposes a job change, which goes through the usual approval (AUT-24). */
export async function moveOnChart(workspaceId: string | null | undefined, input: { employeeId?: unknown; managerId?: unknown; effectiveDate?: unknown }, actor: GrantActor, reach: Reach = null) {
  if (!input.employeeId || !input.managerId) throw new ApiError(400, 'Choose who moves and their new manager');
  if (!reaches(reach, input.managerId)) throw new ApiError(404, 'Manager not found');
  return requestJobChange(workspaceId, { employeeId: input.employeeId, managerId: input.managerId, kind: 'transfer', effectiveDate: input.effectiveDate, reason: 'Moved to a new manager on the org chart' }, actor, reach);
}

// ── Headcount plan ──────────────────────────────────────────────────────────

const QUARTER = /^\d{4}-Q[1-4]$/;
export function quarterOf(d: Date): string {
  return `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
}
function quarterEnd(q: string): Date {
  const y = Number(q.slice(0, 4));
  const n = Number(q.slice(6));
  return new Date(Date.UTC(y, n * 3, 1) - 1);
}

/** Save the approved positions and budget for a department in a quarter. */
export async function savePlan(workspaceId: string | null | undefined, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const department = String(input.department ?? '').trim();
  const quarter = String(input.quarter ?? '').trim().toUpperCase();
  const approvedPositions = Number(input.approvedPositions);
  if (!department) throw new ApiError(400, 'Choose a department');
  if (!QUARTER.test(quarter)) throw new ApiError(400, 'Quarter must look like 2027-Q1');
  if (!Number.isInteger(approvedPositions) || approvedPositions < 0 || approvedPositions > 100000) throw new ApiError(400, 'Approved positions must be a whole number');
  const budget = input.budget === undefined || input.budget === null || input.budget === '' ? undefined : Number(input.budget);
  if (budget !== undefined && (!Number.isFinite(budget) || budget < 0)) throw new ApiError(400, 'Budget must be a positive amount');
  const before = await HrmsHeadcountPlan.findOne({ taskflowOrganizationId: orgOid, department, quarter }).lean();
  await HrmsHeadcountPlan.updateOne(
    { taskflowOrganizationId: orgOid, department, quarter },
    { $set: { approvedPositions, ...(budget !== undefined ? { budget } : {}), currency: await currencyFor(orgOid, input.currency, before?.currency), notes: input.notes ? String(input.notes).slice(0, 1000) : undefined, updatedBy: userId } },
    { upsert: true }
  );
  logAudit({ userId, action: 'hr.headcount_plan.save', resourceType: 'hrms', meta: { department, quarter, before: before ? { approvedPositions: before.approvedPositions, budget: before.budget } : null, after: { approvedPositions, budget } } });
  return headcountPlan(workspaceId, { quarter }, true);
}

/**
 * Approved positions against people in post and open hiring, per department, for a quarter. Hiring requests that
 * are approved or open use up a position; what is left is still to be asked for.
 */
export async function headcountPlan(workspaceId: string | null | undefined, opts: { quarter?: string } = {}, canSeePay = false) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const quarter = opts.quarter && QUARTER.test(opts.quarter) ? opts.quarter : quarterOf(new Date());
  const end = quarterEnd(quarter);
  const [plans, filled, hiring] = await Promise.all([
    HrmsHeadcountPlan.find({ taskflowOrganizationId: orgOid, quarter }).lean(),
    HrmsEmployee.aggregate<{ _id: string | null; count: number; annualCost: number }>([
      { $match: { taskflowOrganizationId: orgOid, archivedAt: null, status: { $ne: 'terminated' }, joinedDate: { $lte: end } } },
      { $group: { _id: '$department', count: { $sum: 1 }, annualCost: { $sum: { $ifNull: ['$annualCtc', 0] } } } },
    ]),
    HrmsHiringRequest.aggregate<{ _id: string | null; open: number }>([
      { $match: { taskflowOrganizationId: orgOid, status: { $in: OPEN_HIRING } } },
      { $group: { _id: '$department', open: { $sum: { $ifNull: ['$headcount', 1] } } } },
    ]),
  ]);
  const depts = new Set<string>([...plans.map((p) => p.department), ...filled.map((f) => f._id ?? 'No department'), ...hiring.map((h) => h._id ?? 'No department')]);
  const rows = [...depts].sort().map((department) => {
    const plan = plans.find((p) => p.department === department);
    const f = filled.find((x) => (x._id ?? 'No department') === department);
    const o = hiring.find((x) => (x._id ?? 'No department') === department);
    const approved = plan?.approvedPositions ?? 0;
    const inPost = f?.count ?? 0;
    const open = o?.open ?? 0;
    return {
      department,
      approved,
      filled: inPost,
      open,
      available: Math.max(0, approved - inPost - open),
      overPlan: Math.max(0, inPost + open - approved),
      planned: Boolean(plan),
      ...(canSeePay ? { budget: plan?.budget ?? null, annualCost: f?.annualCost ?? 0, currency: plan?.currency ?? null } : {}),
    };
  });
  return { quarter, rows };
}

// ── People analytics ────────────────────────────────────────────────────────

const monthKey = (d: Date) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
const monthStart = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1, 1));
const monthEnd = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 1) - 1);

/** The numbers for one month, worked out from people's join and exit dates. */
export async function computeSnapshot(orgOid: Oid, month: string) {
  const start = monthStart(month);
  const end = monthEnd(month);
  const all = await HrmsEmployee.find({ taskflowOrganizationId: orgOid, joinedDate: { $lte: end } })
    .select('+diversity department joinedDate exitDate status managerId annualCtc currency')
    .lean();
  const inPost = all.filter((e) => !e.exitDate || new Date(e.exitDate) > end);
  const joiners = all.filter((e) => new Date(e.joinedDate) >= start);
  const leavers = all.filter((e) => e.exitDate && new Date(e.exitDate) >= start && new Date(e.exitDate) <= end);
  const resigned = await HrmsResignation.find({ taskflowOrganizationId: orgOid, status: 'accepted', employeeId: { $in: leavers.map((l) => l._id) } }).select('employeeId reason').lean();
  const voluntary = new Set(resigned.map((r) => String(r.employeeId)));
  const reasons = new Map<string, number>();
  for (const r of resigned) reasons.set(r.reason, (reasons.get(r.reason) ?? 0) + 1);

  const years = (e: { joinedDate: Date }) => (end.getTime() - new Date(e.joinedDate).getTime()) / (365.25 * DAY);
  const tenureBands = { under1: 0, from1to3: 0, from3to5: 0, over5: 0 };
  for (const e of inPost) {
    const y = years(e);
    if (y < 1) tenureBands.under1++;
    else if (y < 3) tenureBands.from1to3++;
    else if (y < 5) tenureBands.from3to5++;
    else tenureBands.over5++;
  }

  const direct = new Map<string, number>();
  const ids = new Set(inPost.map((e) => String(e._id)));
  for (const e of inPost) if (e.managerId && ids.has(String(e.managerId))) direct.set(String(e.managerId), (direct.get(String(e.managerId)) ?? 0) + 1);
  const spans = [...direct.values()];

  // Time to hire: from the job opening to the candidate accepting, for offers accepted this month.
  const accepted = await HrmsOffer.find({ taskflowOrganizationId: orgOid, status: 'accepted', 'response.at': { $gte: start, $lte: end } }).select('jobId response').lean();
  const jobs = new Map((await HrmsJobOpening.find({ _id: { $in: accepted.map((a) => a.jobId) } }).select('createdAt').lean()).map((j) => [String(j._id), (j as { createdAt?: Date }).createdAt]));
  const waits = accepted
    .map((a) => {
      const opened = jobs.get(String(a.jobId));
      const at = (a as { response?: { at?: Date } }).response?.at;
      return opened && at ? (new Date(at).getTime() - new Date(opened).getTime()) / DAY : null;
    })
    .filter((n): n is number => n !== null && n >= 0);

  const byDept = new Map<string, { headcount: number; joiners: number; leavers: number; monthlyCost: number; currency: string }>();
  const row = (d?: string | null) => {
    const k = d || 'No department';
    if (!byDept.has(k)) byDept.set(k, { headcount: 0, joiners: 0, leavers: 0, monthlyCost: 0, currency: '' });
    return byDept.get(k)!;
  };
  for (const e of inPost) {
    const r = row(e.department);
    r.headcount++;
    r.monthlyCost += Math.round(((e.annualCtc ?? 0) / 12) * 100) / 100;
    r.currency ||= e.currency ?? 'USD';
  }
  for (const e of joiners) row(e.department).joiners++;
  for (const e of leavers) row(e.department).leavers++;

  const gender: Record<string, number> = {};
  for (const e of inPost) {
    const g = (e as { diversity?: { gender?: string } }).diversity?.gender?.trim();
    if (g) gender[g] = (gender[g] ?? 0) + 1;
  }

  return {
    month,
    headcount: inPost.length,
    joiners: joiners.length,
    leavers: leavers.length,
    voluntaryLeavers: leavers.filter((l) => voluntary.has(String(l._id))).length,
    involuntaryLeavers: leavers.filter((l) => !voluntary.has(String(l._id))).length,
    leaverReasons: [...reasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    tenureBands,
    avgTimeToHireDays: waits.length ? Math.round((waits.reduce((s, n) => s + n, 0) / waits.length) * 10) / 10 : null,
    spanOfControl: { managers: spans.length, average: spans.length ? Math.round((spans.reduce((s, n) => s + n, 0) / spans.length) * 10) / 10 : 0, max: spans.length ? Math.max(...spans) : 0 },
    byDepartment: [...byDept.entries()].map(([department, v]) => ({ department, ...v })).sort((a, b) => a.department.localeCompare(b.department)),
    diversity: Object.keys(gender).length ? { gender } : undefined,
  };
}

/**
 * The last `months` months, oldest first. A past month is taken once and kept; the current month is worked out
 * again each time. Pay and diversity are left out for people without the right to see them.
 */
export async function peopleAnalytics(
  workspaceId: string | null | undefined,
  opts: { months?: number; now?: Date } = {},
  access: { canSeePay: boolean; canSeeDiversity: boolean }
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const n = Math.min(36, Math.max(1, Math.floor(Number(opts.months) || 12)));
  const now = opts.now ?? new Date();
  const current = monthKey(now);
  const months: string[] = [];
  for (let i = n - 1; i >= 0; i--) months.push(monthKey(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))));
  const kept = new Map((await HrmsPeopleSnapshot.find({ taskflowOrganizationId: orgOid, month: { $in: months } }).lean()).map((s) => [s.month, s]));
  const min = await minGroupSize(orgOid);
  const series = [];
  for (const m of months) {
    let snap = kept.get(m) as Record<string, unknown> | undefined;
    if (!snap || m === current) {
      const fresh = await computeSnapshot(orgOid, m);
      if (m !== current) {
        await HrmsPeopleSnapshot.updateOne({ taskflowOrganizationId: orgOid, month: m }, { $setOnInsert: { taskflowOrganizationId: orgOid, ...fresh, final: true } }, { upsert: true });
      }
      snap = fresh as unknown as Record<string, unknown>;
    }
    const { _id, taskflowOrganizationId, __v, createdAt, updatedAt, final, diversity, byDepartment, ...rest } = snap as Record<string, unknown>;
    const headcount = Number(rest.headcount ?? 0);
    series.push({
      ...rest,
      attritionRate: headcount + Number(rest.leavers ?? 0) ? Math.round((Number(rest.leavers ?? 0) / Math.max(1, headcount + Number(rest.leavers ?? 0))) * 1000) / 10 : 0,
      byDepartment: ((byDepartment as Array<Record<string, unknown>>) ?? []).map((d) => (access.canSeePay ? d : { department: d.department, headcount: d.headcount, joiners: d.joiners, leavers: d.leavers })),
      ...(access.canSeeDiversity && diversity
        ? { diversity: Object.fromEntries(Object.entries(diversity as Record<string, Record<string, number>>).map(([k, v]) => [k, suppressSmall(v, min)])) }
        : {}),
    });
  }
  return { months, minGroupSize: min, series };
}
