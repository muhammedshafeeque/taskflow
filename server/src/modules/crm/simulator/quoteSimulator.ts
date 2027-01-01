/**
 * Quote simulator (AUT-107): can we deliver this quotation, when, and will we make money?
 *
 * Each line says which skill (or role) it needs and how many hours. For every line the person with that
 * skill who would finish first is chosen (or the people picked by hand), and the work is laid out day by day
 * over the hours they really have left: shift, holidays, leave, allocations, assigned tasks and meetings, as on
 * the engagement page. Cost is hours × each person's hourly cost; margin is against the price before tax.
 *
 * Who sees money: individual rates, costs and exact margins need the right to see hourly cost. Everyone else gets
 * a margin band worked out from an average of at least three people, rounded, and never from the people chosen.
 * So moving the discount until the colour changes, or swapping one person for another, tells nothing about a person.
 */
import mongoose from 'mongoose';
import { createHash } from 'crypto';
import { ApiError } from '../../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { getEngagement } from '../../resources/engagement.service';
import { getResourceSettings } from '../../resources/resourceSettings.service';
import { addDays, dayKey, loadMembers, normalizeSkill, parseDay, round1, today, type PlanningMember } from '../../resources/planning';
import { ResourceAllocation } from '../../resources/models/resourceAllocation.model';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { getHrSettings, hourlyCost } from '../../hrms/policy.service';
import { convert, ratesToUsd } from '../targets/salesTargets.service';
import { getSimulatorSettings, type SimulatorSettings } from './simulatorSettings';
import { currencyFor } from '../../core/baseCurrency';

/** How far ahead work is laid out (the engagement view's longest range). */
const HORIZON_DAYS = 184;
/** A day with less of a person left than this is too little to start on. */
const MIN_FREE_SHARE = 0.1;
/** An average over fewer people would give away what one of them costs. */
const MIN_POOL = 3;
const CACHE_MS = 20_000;
const MAX_LINES = 100;
const MAX_CONTRACTORS = 10;

const round2 = (n: number) => Math.round(n * 100) / 100;

export interface SimLineInput {
  description?: string;
  category?: string;
  skill?: string;
  hours?: number | null;
  quantity?: number;
  unitPrice?: number;
  billingType?: string;
  discountPercent?: number;
}

export interface SimInput {
  lineItems: SimLineInput[];
  currency: string;
  discountPercent?: number;
  issueDate?: string | Date | null;
  quoteId?: string;
  /** People chosen by hand, by line number. */
  team?: Array<{ line: number; userIds: string[] }>;
  delayWeeks?: number;
  contractors?: number;
  extraDiscountPercent?: number;
}

export type MarginBand = 'loss' | 'low' | 'near' | 'good' | 'unknown';
export type LineIssue = 'no_hours' | 'no_skill' | 'nobody' | 'too_long';

interface Person extends PlanningMember {
  employeeId?: string;
  designation?: string;
  lastDay?: string;
  /** Hours left per day of the horizon, before this quote's own reservation is given back. */
  free: number[];
  capacity: number[];
}

interface Grid {
  from: Date;
  days: string[];
  people: Person[];
  /** Company working day: when contractors work. */
  contractorDay: boolean[];
  contractorHours: number;
}

const cache = new Map<string, { at: number; grid: Promise<Grid> }>();
/** Forget worked-out availability, after bookings changed here. */
export function clearSimulatorCache(orgId?: string) {
  if (!orgId) return cache.clear();
  for (const k of cache.keys()) if (k.startsWith(`${orgId}|`)) cache.delete(k);
}

async function buildGrid(orgId: string, from: Date, ignoreQuoteId: string | undefined): Promise<Grid> {
  const orgOid = toOrgOid(orgId);
  const to = addDays(from, HORIZON_DAYS - 1);
  const settings = await getResourceSettings(orgId);
  const [engagement, members, employees, own] = await Promise.all([
    getEngagement(orgId, { from: dayKey(from), to: dayKey(to) }),
    loadMembers(orgOid, settings),
    HrmsEmployee.find({ taskflowOrganizationId: orgOid, userId: { $ne: null } }).select('userId designation status exitDate').lean(),
    ignoreQuoteId ? ResourceAllocation.find({ taskflowOrganizationId: orgOid, quoteId: ignoreQuoteId, softBooked: true }).lean() : [],
  ]);
  const emp = new Map<string, (typeof employees)[number]>();
  for (const e of employees) if (!emp.has(String(e.userId)) || e.status !== 'terminated') emp.set(String(e.userId), e);
  const memberById = new Map(members.map((m) => [m.userId, m]));
  const days = Array.from({ length: HORIZON_DAYS }, (_, i) => dayKey(addDays(from, i)));
  const holidays = new Set(engagement.team.filter((t) => t.holiday).map((t) => t.date));
  const weekend = new Set(engagement.weekendDays);

  const people: Person[] = [];
  for (const p of engagement.people) {
    const m = memberById.get(p.userId);
    if (!m) continue;
    const e = emp.get(p.userId);
    if (e?.status === 'terminated') continue;
    const lastDay = e?.exitDate ? dayKey(e.exitDate) : undefined;
    const availableFrom = m.availableFrom ? dayKey(m.availableFrom) : '';
    const mine = own.filter((a) => String(a.userId) === p.userId);
    const capacity: number[] = [];
    const free = p.days.map((d) => {
      const here = d.date >= availableFrom && (!lastDay || d.date <= lastDay);
      const cap = here && (d.kind === 'work' || d.kind === 'half_leave') ? d.capacityHours : 0;
      capacity.push(cap);
      if (cap <= 0) return 0;
      // This quotation's own reservation must not stand in its own way.
      const ownPct = mine.reduce((s, a) => (dayKey(a.startDate) <= d.date && (!a.endDate || dayKey(a.endDate) >= d.date) ? s + a.percent : s), 0) * (d.kind === 'half_leave' ? 2 : 1);
      const left = (cap * Math.max(0, 100 - d.engagementPct - Math.max(0, d.softPct - ownPct))) / 100;
      return left >= cap * MIN_FREE_SHARE ? left : 0;
    });
    people.push({ ...m, designation: e?.designation, lastDay, free, capacity });
  }
  return {
    from,
    days,
    people,
    contractorDay: days.map((d) => !weekend.has(new Date(`${d}T00:00:00Z`).getUTCDay()) && !holidays.has(d)),
    contractorHours: settings.defaultCapacityHoursPerWeek / Math.max(1, 7 - weekend.size),
  };
}

function loadGrid(orgId: string, quoteId: string | undefined, fresh: boolean): Promise<Grid> {
  const from = today();
  const key = `${orgId}|${quoteId ?? ''}|${dayKey(from)}`;
  const hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.grid;
  for (const [k, v] of cache) if (Date.now() - v.at >= CACHE_MS) cache.delete(k);
  const grid = buildGrid(orgId, from, quoteId);
  cache.set(key, { at: Date.now(), grid });
  grid.catch(() => cache.delete(key));
  return grid;
}

/** Does this person have the skill, or the role, a line asks for? */
function fits(p: Person, wanted: string): boolean {
  const w = normalizeSkill(wanted);
  if (p.skills.some((s) => normalizeSkill(s) === w)) return true;
  // A job title or department is text, not a skill: compare it with what the line says and with the skill's name.
  const raw = wanted.trim().toLowerCase();
  return [p.designation, p.department].some((v) => v && (v.toLowerCase().includes(w) || v.toLowerCase().includes(raw)));
}

/** Hours of work a line stands for: its effort when given, else the hours billed. */
export function lineHours(l: SimLineInput): number {
  const h = l.hours ?? (l.billingType === 'hourly' ? l.quantity : 0);
  return Math.max(0, Number(h) || 0);
}

const pct = (v: unknown) => Math.min(100, Math.max(0, Number(v) || 0));

function linePrice(l: SimLineInput, quoteDiscount: number, extra: number): number {
  const qty = l.billingType === 'milestone' ? 1 : Math.max(0, Number(l.quantity ?? 1) || 0);
  return qty * Math.max(0, Number(l.unitPrice) || 0) * (1 - pct(l.discountPercent) / 100) * (1 - quoteDiscount / 100) * (1 - extra / 100);
}

function bandOf(price: number, cost: number | null, s: SimulatorSettings): MarginBand {
  if (cost === null || price <= 0) return cost !== null && cost > 0 && price <= 0 ? 'loss' : 'unknown';
  const m = ((price - cost) / price) * 100;
  return m < 0 ? 'loss' : m < s.minimumMarginPercent ? 'low' : m < s.targetMarginPercent ? 'near' : 'good';
}

/** Rounded to steps of about 10%, so averages can't be subtracted from each other to find one person's cost. */
const coarse = (n: number) => (n > 0 ? 1.1 ** Math.round(Math.log(n) / Math.log(1.1)) : 0);

interface Work {
  hours: number;
  first: number;
  last: number;
}

function whole(v: unknown, max: number): number {
  return Math.min(max, Math.max(0, Math.round(Number(v) || 0)));
}

/** The plan and its costs, with everything in it. Callers outside this module get `simulateQuote`. */
async function plan(orgId: string, input: SimInput, fresh: boolean) {
  const lines = Array.isArray(input.lineItems) ? input.lineItems : [];
  if (lines.length > MAX_LINES) throw new ApiError(400, `A quotation can have at most ${MAX_LINES} lines here`);
  const quoteId = input.quoteId && mongoose.isValidObjectId(input.quoteId) ? String(input.quoteId) : undefined;
  const orgOid = toOrgOid(orgId);
  const [grid, settings, hr, employees, fx] = await Promise.all([
    loadGrid(orgId, quoteId, fresh),
    getSimulatorSettings(orgId),
    getHrSettings(orgId),
    HrmsEmployee.find({ taskflowOrganizationId: orgOid, userId: { $ne: null }, status: { $ne: 'terminated' } }).select('userId annualCtc hourlyCostRate currency').lean(),
    ratesToUsd(orgOid),
  ]);

  // Hourly cost per person in the quotation's currency; people without one are "unknown", never free.
  const rates = new Map<string, number>();
  for (const e of employees) {
    const own = hourlyCost(e, hr);
    const r = own > 0 ? convert(own, e.currency || input.currency, input.currency, fx) : null;
    if (r !== null) rates.set(String(e.userId), r);
  }
  const contractorRate =
    settings.contractorHourlyCost != null ? convert(settings.contractorHourlyCost, settings.contractorCurrency, input.currency, fx) : null;

  const byId = new Map(grid.people.map((p) => [p.userId, p]));
  const issue = input.issueDate ? parseDay(input.issueDate instanceof Date ? input.issueDate.toISOString() : input.issueDate, grid.from) : grid.from;
  // Never today: the day is already under way.
  const wantedStart = Math.max(1, Math.round((issue.getTime() - grid.from.getTime()) / 86_400_000)) + whole(input.delayWeeks, 52) * 7;
  const startIdx = Math.min(wantedStart, grid.days.length);
  const contractors = whole(input.contractors, MAX_CONTRACTORS);
  const quoteDiscount = pct(input.discountPercent);
  const extra = pct(input.extraDiscountPercent);

  const rows = lines.map((l, index) => {
    const wanted = String(l.skill ?? '').trim() || String(l.category ?? '').trim();
    const matching = wanted ? grid.people.filter((p) => fits(p, wanted)) : [];
    const chosenIds = input.team?.find((t) => Number(t.line) === index)?.userIds;
    const chosen = Array.isArray(chosenIds) ? [...new Set(chosenIds.map(String))].map((id) => byId.get(id)).filter((p): p is Person => Boolean(p)) : [];
    return {
      index,
      description: String(l.description ?? ''),
      skill: wanted,
      hours: lineHours(l),
      price: linePrice(l, quoteDiscount, extra),
      matching,
      chosen,
      team: [] as Person[],
      remaining: 0,
      work: new Map<string, Work>(),
      contractorWork: { hours: 0, first: -1, last: -1 } as Work,
    };
  });
  type Row = (typeof rows)[number];

  // Choose people: the biggest lines first, each to whoever with the skill would finish it first.
  const queued = new Map<string, number>();
  const finishOn = (p: Person, hours: number) => {
    let left = hours + (queued.get(p.userId) ?? 0);
    for (let i = startIdx; i < p.free.length; i++) {
      left -= p.free[i];
      if (left <= 0.01) return i;
    }
    return Infinity;
  };
  const finishes = new Map<Row, Map<string, number>>();
  const toStaff = rows.filter((r) => r.hours > 0 && (r.skill || r.chosen.length));
  for (const r of [...toStaff].sort((a, b) => b.chosen.length - a.chosen.length || b.hours - a.hours || a.index - b.index)) {
    const f = new Map([...r.matching, ...r.chosen].map((p) => [p.userId, finishOn(p, r.hours)]));
    finishes.set(r, f);
    if (r.chosen.length) r.team = r.chosen;
    else {
      const best = [...r.matching].sort((a, b) => f.get(a.userId)! - f.get(b.userId)! || a.name.localeCompare(b.name))[0];
      r.team = best && f.get(best.userId) !== Infinity ? [best] : best && best.free.slice(startIdx).some((h) => h > 0) ? [best] : [];
    }
    for (const p of r.team) queued.set(p.userId, (queued.get(p.userId) ?? 0) + r.hours / r.team.length);
    r.remaining = r.hours;
  }

  // Lay the work out day by day. People do their lines in order; contractors help where most is left.
  const note = (w: Work | undefined, hours: number, i: number): Work => ({ hours: (w?.hours ?? 0) + hours, first: w && w.first >= 0 ? w.first : i, last: i });
  const tasks = new Map<string, Row[]>();
  for (const r of rows) for (const p of r.team) tasks.set(p.userId, [...(tasks.get(p.userId) ?? []), r]);
  for (let i = startIdx; i < grid.days.length; i++) {
    if (!rows.some((r) => r.remaining > 0.01)) break;
    for (const [userId, list] of tasks) {
      let cap = byId.get(userId)!.free[i];
      for (const r of list) {
        if (cap <= 0.01) break;
        const take = Math.min(cap, r.remaining);
        if (take <= 0.01) continue;
        r.work.set(userId, note(r.work.get(userId), take, i));
        r.remaining -= take;
        cap -= take;
      }
    }
    if (!grid.contractorDay[i]) continue;
    for (let c = 0; c < contractors; c++) {
      let cap = grid.contractorHours;
      while (cap > 0.01) {
        const r = rows.reduce<Row | null>((m, x) => (x.remaining > 0.01 && (!m || x.remaining > m.remaining) ? x : m), null);
        if (!r) break;
        const take = Math.min(cap, r.remaining);
        r.contractorWork = note(r.contractorWork, take, i);
        r.remaining -= take;
        cap -= take;
      }
    }
  }

  /** Cost of a line: what was laid out, plus anything past the horizon at the average of its team. */
  const costOf = (r: Row, rateOf: (userId: string) => number | null | undefined): number | null => {
    if (r.hours <= 0) return null;
    let cost = 0;
    let done = 0;
    for (const [userId, w] of r.work) {
      const rate = rateOf(userId);
      if (rate == null) return null;
      cost += rate * w.hours;
      done += w.hours;
    }
    if (r.contractorWork.hours > 0) {
      if (contractorRate === null) return null;
      cost += contractorRate * r.contractorWork.hours;
      done += r.contractorWork.hours;
    }
    return done > 0.01 ? (cost * r.hours) / done : null;
  };
  const average = (people: Person[]): number | null => {
    const known = people.map((p) => rates.get(p.userId)).filter((n): n is number => n !== undefined);
    return known.length >= MIN_POOL ? coarse(known.reduce((s, n) => s + n, 0) / known.length) : null;
  };
  const everyone = average(grid.people);

  const result = rows.map((r) => {
    const works = [...r.work.values(), ...(r.contractorWork.hours > 0 ? [r.contractorWork] : [])];
    const done = r.hours > 0 && r.remaining <= 0.01;
    const issueKind: LineIssue | null =
      r.hours <= 0 ? 'no_hours' : !works.length ? (!r.skill && !r.chosen.length ? 'no_skill' : r.matching.length || r.chosen.length ? 'too_long' : 'nobody') : done ? null : 'too_long';
    const pooled = average(r.matching) ?? everyone;
    return {
      row: r,
      issue: issueKind,
      first: works.length ? Math.min(...works.map((w) => w.first)) : -1,
      last: done && works.length ? Math.max(...works.map((w) => w.last)) : -1,
      cost: costOf(r, (u) => rates.get(u)),
      averageCost: costOf(r, () => pooled),
      finishes: finishes.get(r),
    };
  });
  return { grid, settings, rates, contractorRate, contractors, startIdx, result };
}

type Plan = Awaited<ReturnType<typeof plan>>;

function totalsOf(p: Plan, which: 'cost' | 'averageCost') {
  const costed = p.result.filter((r) => r[which] !== null);
  const price = costed.reduce((s, r) => s + r.row.price, 0);
  const cost = costed.length ? costed.reduce((s, r) => s + r[which]!, 0) : null;
  return { price, cost, marginPercent: cost !== null && price > 0 ? round1(((price - cost) / price) * 100) : null, band: bandOf(price, cost, p.settings) };
}

/** What the screen shows. Money appears only with `seeCost`. */
export async function simulateQuote(workspaceId: string | null | undefined, input: SimInput, viewer: { seeCost: boolean }, opts: { fresh?: boolean } = {}) {
  const orgId = requireWorkspaceId(workspaceId);
  const currency = await currencyFor(orgId, input.currency);
  const p = await plan(orgId, { ...input, currency }, Boolean(opts.fresh));
  const { grid, result, rates } = p;
  const which = viewer.seeCost ? 'cost' : 'averageCost';
  const totals = totalsOf(p, which);
  const day = (i: number) => (i >= 0 ? grid.days[i] : null);
  const fourWeeks = (x: Person) => round1(x.free.slice(p.startIdx, p.startIdx + 28).reduce((s, h) => s + h, 0));
  const starts = result.filter((r) => r.first >= 0).map((r) => r.first);
  const withWork = result.filter((r) => r.row.hours > 0);
  const planned = withWork.length > 0 && withWork.every((r) => r.issue === null);
  const explain = await explainPlan(orgId, p, viewer.seeCost, totals);

  return {
    currency,
    earliestStart: p.startIdx < grid.days.length ? grid.days[p.startIdx] : null,
    horizonEnd: grid.days[grid.days.length - 1],
    start: starts.length ? day(Math.min(...starts)) : null,
    /** Known only when every line with hours can be finished. */
    end: planned ? day(Math.max(...result.map((r) => r.last))) : null,
    canSeeCost: viewer.seeCost,
    targetMarginPercent: p.settings.targetMarginPercent,
    minimumMarginPercent: p.settings.minimumMarginPercent,
    approveBelowMinimum: p.settings.approveBelowMinimum,
    /** Skills people here have, to choose from. */
    skills: [...new Map(grid.people.flatMap((x) => x.skills).map((s) => [normalizeSkill(s), s.trim()])).values()].filter(Boolean).sort((a, b) => a.localeCompare(b)).slice(0, 300),
    contractorCostKnown: p.contractorRate !== null,
    contractorHours: round1(result.reduce((s, r) => s + r.row.contractorWork.hours, 0)),
    lines: result.map((r) => ({
      index: r.row.index,
      description: r.row.description,
      skill: r.row.skill,
      hours: r.row.hours,
      price: round2(r.row.price),
      issue: r.issue,
      start: day(r.first),
      end: day(r.last),
      band: bandOf(r.row.price, r[which], p.settings),
      contractorHours: round1(r.row.contractorWork.hours),
      team: r.row.team.map((m) => ({
        userId: m.userId,
        name: m.name,
        hours: round1(r.row.work.get(m.userId)?.hours ?? 0),
        ...(viewer.seeCost ? { hourlyCost: rates.has(m.userId) ? round2(rates.get(m.userId)!) : null } : {}),
      })),
      candidates: r.row.matching
        .map((m) => ({ userId: m.userId, name: m.name, freeHours: fourWeeks(m), finish: Number.isFinite(r.finishes?.get(m.userId) ?? Infinity) ? day(r.finishes!.get(m.userId)!) : null }))
        .sort((a, b) => (a.finish ?? '9').localeCompare(b.finish ?? '9') || a.name.localeCompare(b.name))
        .slice(0, 20),
      ...(viewer.seeCost
        ? {
            cost: r.cost === null ? null : round2(r.cost),
            marginPercent: r.cost !== null && r.row.price > 0 ? round1(((r.row.price - r.cost) / r.row.price) * 100) : null,
          }
        : {}),
    })),
    ...explain,
    totals: {
      price: round2(result.reduce((s, r) => s + r.row.price, 0)),
      hours: round1(result.reduce((s, r) => s + r.row.hours, 0)),
      band: totals.band,
      /** Lines left out of the margin because their cost isn't known. */
      uncostedLines: result.filter((r) => r[which] === null).length,
      ...(viewer.seeCost
        ? { cost: totals.cost === null ? null : round2(totals.cost), margin: totals.cost === null ? null : round2(totals.price - totals.cost), marginPercent: totals.marginPercent }
        : {}),
    },
  };
}

/**
 * Why the panel says what it says (AUT-377): nobody has skills yet, who is too busy and what fills their time,
 * and what the margin is missing. Also everyone who can be picked, to choose one person for many lines at once.
 */
async function explainPlan(orgId: string, p: Plan, seeCost: boolean, totals: ReturnType<typeof totalsOf>) {
  const { grid, result } = p;
  const people = grid.people.map((x) => ({ userId: x.userId, name: x.name, skills: x.skills })).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 300);
  const nobodyHasSkills = grid.people.length > 0 && grid.people.every((x) => !(x.skills ?? []).length);

  // People on lines that can't be finished in time, and the bookings that fill their days.
  const busyIds = [...new Set(result.filter((r) => r.issue === 'too_long').flatMap((r) => [...r.row.team, ...(r.row.team.length ? [] : r.row.matching.slice(0, 3))]).map((x) => x.userId))];
  let busy: Array<{ userId: string; name: string; bookedPercent: number; bookings: Array<{ label: string; percent: number; soft: boolean; start: string; end: string | null; projectId: string | null }> }> = [];
  if (busyIds.length) {
    const from = grid.from;
    const to = addDays(from, grid.days.length - 1);
    const rows = await ResourceAllocation.find({
      taskflowOrganizationId: toOrgOid(orgId),
      userId: { $in: busyIds },
      startDate: { $lte: to },
      $or: [{ endDate: null }, { endDate: { $gte: from } }],
    })
      .populate('projectId', 'name key')
      .populate('quoteId', 'title')
      .sort({ percent: -1 })
      .lean();
    const todayKey = dayKey(from);
    busy = busyIds.map((id) => {
      const mine = rows.filter((a) => String(a.userId) === id);
      const label = (a: (typeof rows)[number]) => {
        const proj = a.projectId as unknown as { name?: string; key?: string } | null;
        const quote = a.quoteId as unknown as { title?: string } | null;
        return proj?.name ? `${proj.name}${proj.key ? ` (${proj.key})` : ''}` : quote?.title ? `Quotation: ${quote.title}` : a.notes || a.roleLabel || 'Booking with no project';
      };
      return {
        userId: id,
        name: grid.people.find((x) => x.userId === id)?.name ?? 'Someone',
        bookedPercent: mine.filter((a) => dayKey(a.startDate) <= todayKey && (!a.endDate || dayKey(a.endDate) >= todayKey)).reduce((s, a) => s + a.percent, 0),
        bookings: mine.slice(0, 8).map((a) => ({
          label: label(a),
          percent: a.percent,
          soft: Boolean(a.softBooked),
          start: dayKey(a.startDate),
          end: a.endDate ? dayKey(a.endDate) : null,
          projectId: a.projectId ? String((a.projectId as unknown as { _id?: unknown })._id ?? a.projectId) : null,
        })),
      };
    });
  }

  // What the margin is missing, when it can't be worked out.
  const marginMissing: Array<{ code: 'no_price' | 'not_planned' | 'no_hourly_cost' | 'contractor_cost' | 'too_few_costs'; count?: number; names?: string[] }> = [];
  if (totals.band === 'unknown') {
    if (result.reduce((s, r) => s + r.row.price, 0) <= 0) marginMissing.push({ code: 'no_price' });
    const unplanned = result.filter((r) => r.row.hours > 0 && !r.row.work.size && r.row.contractorWork.hours <= 0).length;
    if (unplanned) marginMissing.push({ code: 'not_planned', count: unplanned });
    if (seeCost) {
      const noCost = [...new Map(result.flatMap((r) => [...r.row.work.keys()]).filter((u) => !p.rates.has(u)).map((u) => [u, grid.people.find((x) => x.userId === u)?.name ?? 'Someone'])).values()];
      if (noCost.length) marginMissing.push({ code: 'no_hourly_cost', count: noCost.length, names: noCost.slice(0, 10) });
    } else if (grid.people.filter((x) => p.rates.has(x.userId)).length < MIN_POOL) {
      marginMissing.push({ code: 'too_few_costs', count: MIN_POOL });
    }
    if (result.some((r) => r.row.contractorWork.hours > 0) && p.contractorRate === null) marginMissing.push({ code: 'contractor_cost' });
  }
  return { people, nobodyHasSkills, busy, marginMissing };
}

export interface TeamBooking {
  userId: string;
  name: string;
  start: string;
  end: string;
  percent: number;
  skills: string[];
}

/** The plan as bookings: one per person, from their first to their last day of work on the quotation. */
export async function teamBookings(orgId: string, input: SimInput): Promise<TeamBooking[]> {
  const p = await plan(orgId, input, true);
  if (p.result.some((r) => r.issue === 'too_long')) {
    throw new ApiError(400, `This work can't be finished by ${p.grid.days[p.grid.days.length - 1]} with this team. Add people or start later.`);
  }
  const per = new Map<string, { person: Person; hours: number; first: number; last: number; skills: Set<string> }>();
  for (const r of p.result) {
    for (const [userId, w] of r.row.work) {
      const person = r.row.team.find((x) => x.userId === userId)!;
      const cur = per.get(userId) ?? { person, hours: 0, first: w.first, last: w.last, skills: new Set<string>() };
      cur.hours += w.hours;
      cur.first = Math.min(cur.first, w.first);
      cur.last = Math.max(cur.last, w.last);
      if (r.row.skill) cur.skills.add(r.row.skill);
      per.set(userId, cur);
    }
  }
  return [...per.values()].map((b) => {
    const capacity = b.person.capacity.slice(b.first, b.last + 1).reduce((s, h) => s + h, 0);
    return {
      userId: b.person.userId,
      name: b.person.name,
      start: p.grid.days[b.first],
      end: p.grid.days[b.last],
      percent: Math.min(100, Math.max(1, Math.ceil(capacity > 0 ? (b.hours / capacity) * 100 : 100))),
      skills: [...b.skills],
    };
  });
}

type QuoteLike = { _id: unknown; currency?: string; discountPercent?: number; issueDate?: Date | null; lineItems?: SimLineInput[] };

/** Same key = same price and same work; what an approved margin was approved for. */
export function marginKey(q: Pick<QuoteLike, 'currency' | 'discountPercent' | 'lineItems'>): string {
  const lines = (q.lineItems ?? []).map((l) => [l.skill ?? '', l.category ?? '', lineHours(l), l.billingType ?? '', Number(l.quantity ?? 1), Number(l.unitPrice ?? 0), Number(l.discountPercent ?? 0)]);
  return createHash('sha1').update(JSON.stringify([q.currency ?? '', Number(q.discountPercent ?? 0), lines])).digest('hex');
}

/**
 * Is this quotation's real margin below the minimum, with approval asked for? Uses the reserved team when there
 * is one, else the people who would be picked now. A margin that can't be worked out is not held back.
 */
export async function marginBelowMinimum(orgId: string, quote: QuoteLike): Promise<boolean> {
  const settings = await getSimulatorSettings(orgId);
  if (!settings.approveBelowMinimum) return false;
  const currency = String(quote.currency || 'USD').toUpperCase();
  const reserved = await ResourceAllocation.find({ taskflowOrganizationId: toOrgOid(orgId), quoteId: quote._id }).select('userId').lean();
  const input: SimInput = { lineItems: quote.lineItems ?? [], currency, discountPercent: quote.discountPercent, issueDate: quote.issueDate, quoteId: String(quote._id) };
  let p = await plan(orgId, input, true);
  if (reserved.length) {
    const ids = new Set(reserved.map((a) => String(a.userId)));
    const team = p.result
      .map((r) => ({ line: r.row.index, userIds: r.row.matching.filter((m) => ids.has(m.userId)).map((m) => m.userId) }))
      .filter((t) => t.userIds.length);
    if (team.length) p = await plan(orgId, { ...input, team }, false);
  }
  const { marginPercent, band } = totalsOf(p, 'cost');
  return band === 'loss' || (marginPercent !== null && marginPercent < p.settings.minimumMarginPercent);
}
