/**
 * Lead score learned from the workspace's own wins and losses (AUT-114).
 *
 * A small, explainable model: for each factor (source, industry, size, budget, how fast the lead was first contacted,
 * territory, timeline, the contact's role, an RFP), the share of closed leads with that value that were won, pulled
 * towards the overall win rate when few leads had it. The score adds up how far each of a lead's values moves the
 * odds of winning (naive Bayes in log odds, damped because the factors overlap), so every point can be explained.
 *
 * Below MIN_CLOSED closed leads, or without enough wins and losses, the rule-based score is used instead.
 */
import { CRM_LEAD_DECISION_ROLES } from '../leads/leads.constants';

/** Closed leads needed before the learned score replaces the rule-based one. */
export const MIN_CLOSED = 20;
/** Wins and losses each needed, so a rate can move both ways. */
export const MIN_EACH = 3;
/** A value seen fewer times than this is not given as a reason. */
const MIN_REASON_COUNT = 3;
/** How many leads' worth of "average" each value starts with (smoothing). */
const PRIOR_WEIGHT = 2;
/** Factors overlap (big companies bring big budgets), so their effects are damped. */
const DAMPING = 0.6;

export const LEAD_FACTORS = ['source', 'industry', 'companySize', 'budget', 'response', 'territory', 'timeline', 'decisionRole', 'rfp'] as const;
export type LeadFactor = (typeof LEAD_FACTORS)[number];
export type FactorValues = Partial<Record<LeadFactor, string>>;

export interface LeadFacts {
  source?: string | null;
  industry?: string | null;
  companySize?: string | null;
  estimatedBudget?: number | null;
  territoryId?: unknown;
  timeline?: string | null;
  decisionRole?: string | null;
  additionalContacts?: Array<{ decisionRole?: string | null }>;
  rfpReceived?: boolean | null;
  createdAt?: Date | string | null;
  /** When someone first logged a call, email, meeting or note on the lead. */
  firstContactAt?: Date | string | null;
}

const HOUR = 3_600_000;

export function budgetBand(budget: number | null | undefined): string {
  const b = Number(budget) || 0;
  if (b <= 0) return 'none';
  if (b < 10_000) return 'under_10k';
  if (b < 50_000) return '10k_50k';
  if (b < 200_000) return '50k_200k';
  return '200k_plus';
}

/** How fast the lead was first contacted. Unknown while a new lead is still within its first day. */
export function responseBand(createdAt: Date | string | null | undefined, firstContactAt: Date | string | null | undefined, now = new Date()): string | undefined {
  if (!createdAt) return undefined;
  const created = new Date(createdAt).getTime();
  if (firstContactAt) {
    const hours = (new Date(firstContactAt).getTime() - created) / HOUR;
    if (hours <= 24) return 'within_day';
    if (hours <= 72) return 'within_3_days';
    return 'slower';
  }
  return now.getTime() - created > 24 * HOUR ? 'not_contacted' : undefined;
}

/** The contact who decides, if anyone on the lead is marked so; else the main contact's role. */
function roleOf(facts: LeadFacts): string | undefined {
  if (facts.decisionRole === 'decision_maker' || facts.additionalContacts?.some((c) => c.decisionRole === 'decision_maker')) return 'decision_maker';
  const r = facts.decisionRole ?? undefined;
  return r && (CRM_LEAD_DECISION_ROLES as readonly string[]).includes(r) && r !== 'unknown' ? r : undefined;
}

const clean = (v: unknown) => {
  const s = String(v ?? '').trim().toLowerCase();
  return s || undefined;
};

/** A lead's value for each factor. A factor with no value is left out and moves nothing. */
export function factorsOf(facts: LeadFacts, now = new Date()): FactorValues {
  const out: FactorValues = {
    source: clean(facts.source),
    industry: clean(facts.industry),
    companySize: clean(facts.companySize),
    budget: budgetBand(facts.estimatedBudget),
    response: responseBand(facts.createdAt, facts.firstContactAt, now),
    territory: facts.territoryId ? String(facts.territoryId) : undefined,
    timeline: facts.timeline && facts.timeline !== 'unknown' ? facts.timeline : undefined,
    decisionRole: roleOf(facts),
    rfp: facts.rfpReceived ? 'yes' : 'no',
  };
  for (const k of LEAD_FACTORS) if (out[k] === undefined) delete out[k];
  return out;
}

export interface Example {
  factors: FactorValues;
  won: boolean;
}

/** Wins and totals per factor value. */
export type Counts = Record<string, Record<string, { won: number; n: number }>>;

export interface LeadModel {
  closed: number;
  won: number;
  counts: Counts;
}

export interface ModelQuality {
  /** Chance a won lead scores above a lost one, each scored by a model that never saw it (0.5 = no better than a coin). */
  auc: number | null;
  /** Win rate of closed leads by the score they would have had. */
  bands: Array<{ band: 'low' | 'medium' | 'high'; from: number; to: number; leads: number; won: number; winRate: number | null }>;
}

export function trainLeadModel(examples: Example[]): LeadModel {
  const counts: Counts = {};
  let won = 0;
  for (const e of examples) {
    if (e.won) won += 1;
    for (const [f, v] of Object.entries(e.factors)) {
      const byValue = (counts[f] ??= {});
      const c = (byValue[v as string] ??= { won: 0, n: 0 });
      c.n += 1;
      if (e.won) c.won += 1;
    }
  }
  return { closed: examples.length, won, counts };
}

export const isUsable = (m: Pick<LeadModel, 'closed' | 'won'> | null | undefined): boolean =>
  Boolean(m && m.closed >= MIN_CLOSED && m.won >= MIN_EACH && m.closed - m.won >= MIN_EACH);

const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
const clampP = (p: number) => Math.min(0.99, Math.max(0.01, p));

export interface Contribution {
  factor: LeadFactor;
  value: string;
  won: number;
  n: number;
  /** Smoothed win rate of leads with this value. */
  rate: number;
  /** How far it moves the log odds of winning. */
  effect: number;
}

/**
 * Score 0-100 and what moved it. `leaveOut` takes one closed lead's own counts away first, so the model is checked
 * on leads it did not learn from.
 */
export function scoreLead(model: LeadModel, factors: FactorValues, leaveOut?: Example): { score: number; base: number; contributions: Contribution[] } {
  const closed = model.closed - (leaveOut ? 1 : 0);
  const wonAll = model.won - (leaveOut?.won ? 1 : 0);
  const p0 = clampP((wonAll + 1) / (closed + 2));
  const base = logit(p0);
  const contributions: Contribution[] = [];
  for (const [f, v] of Object.entries(factors) as Array<[LeadFactor, string]>) {
    const c = model.counts[f]?.[v];
    let won = c?.won ?? 0;
    let n = c?.n ?? 0;
    if (leaveOut && leaveOut.factors[f] === v) {
      n -= 1;
      if (leaveOut.won) won -= 1;
    }
    if (n <= 0) continue;
    const rate = clampP((won + PRIOR_WEIGHT * p0) / (n + PRIOR_WEIGHT));
    contributions.push({ factor: f, value: v, won, n, rate, effect: DAMPING * (logit(rate) - base) });
  }
  const score = Math.round(100 * sigmoid(base + contributions.reduce((s, c) => s + c.effect, 0)));
  return { score: Math.max(0, Math.min(100, score)), base: Math.round(p0 * 100), contributions };
}

/** Mann-Whitney AUC: the chance a random won lead outscores a random lost one. */
export function auc(scored: Array<{ score: number; won: boolean }>): number | null {
  const wins = scored.filter((s) => s.won).map((s) => s.score);
  const losses = scored.filter((s) => !s.won).map((s) => s.score);
  if (!wins.length || !losses.length) return null;
  let sum = 0;
  for (const w of wins) for (const l of losses) sum += w > l ? 1 : w === l ? 0.5 : 0;
  return Math.round((sum / (wins.length * losses.length)) * 100) / 100;
}

export function qualityOf(model: LeadModel, examples: Example[]): ModelQuality {
  const scored = examples.map((e) => ({ score: scoreLead(model, e.factors, e).score, won: e.won }));
  const bands = ([['low', 0, 33], ['medium', 34, 66], ['high', 67, 100]] as const).map(([band, from, to]) => {
    const inBand = scored.filter((s) => s.score >= from && s.score <= to);
    const won = inBand.filter((s) => s.won).length;
    return { band, from, to, leads: inBand.length, won, winRate: inBand.length ? Math.round((won / inBand.length) * 100) : null };
  });
  return { auc: auc(scored), bands };
}

// ── Reasons in words ─────────────────────────────────────────────────────

const SOURCE: Record<string, string> = { website: 'the website', email: 'email', referral: 'referrals', linkedin: 'LinkedIn', cold: 'cold outreach', partner: 'partners', event: 'events', rfp: 'RFPs', other: 'other sources' };
const SIZE: Record<string, string> = { startup: 'Startups', smb: 'Small businesses', mid_market: 'Mid-market companies', enterprise: 'Enterprises' };
const BUDGET: Record<string, string> = { none: 'Leads with no budget given', under_10k: 'Leads with a budget under 10k', '10k_50k': 'Leads with a budget of 10k-50k', '50k_200k': 'Leads with a budget of 50k-200k', '200k_plus': 'Leads with a budget over 200k' };
const RESPONSE: Record<string, string> = { within_day: 'Leads first contacted within a day', within_3_days: 'Leads first contacted within 3 days', slower: 'Leads first contacted after 3 days', not_contacted: 'Leads nobody contacted' };
const TIMELINE: Record<string, string> = { immediate: 'Leads that need it now', '1_3_months': 'Leads starting in 1-3 months', '3_6_months': 'Leads starting in 3-6 months', '6_plus': 'Leads starting in 6 months or more' };
const ROLE: Record<string, string> = { decision_maker: 'Leads where we talk to the decision maker', influencer: 'Leads where our contact is an influencer', champion: 'Leads with a champion', end_user: 'Leads where our contact is an end user' };

const title = (s: string) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** Who the reason is about, e.g. "Retail leads from referrals". */
export function subjectOf(factor: LeadFactor, value: string, names: { territories?: Map<string, string> } = {}): string {
  switch (factor) {
    case 'source': return `Leads from ${SOURCE[value] ?? title(value)}`;
    case 'industry': return `${title(value)} leads`;
    case 'companySize': return SIZE[value] ?? `${title(value)} companies`;
    case 'budget': return BUDGET[value] ?? 'Leads with this budget';
    case 'response': return RESPONSE[value] ?? 'Leads with this response time';
    case 'territory': return `Leads in ${names.territories?.get(value) ?? 'this territory'}`;
    case 'timeline': return TIMELINE[value] ?? 'Leads with this timeline';
    case 'decisionRole': return ROLE[value] ?? 'Leads with this contact';
    case 'rfp': return value === 'yes' ? 'Leads that sent an RFP' : 'Leads without an RFP';
  }
}

export interface Reason {
  factor: LeadFactor;
  value: string;
  direction: 'up' | 'down';
  text: string;
  won: number;
  n: number;
}

/** The values that moved the score most, in plain words, with the counts behind them. */
export function reasonsOf(contributions: Contribution[], baseRate: number, names: { territories?: Map<string, string> } = {}, max = 4): Reason[] {
  return contributions
    .filter((c) => c.n >= MIN_REASON_COUNT && Math.abs(c.effect) >= 0.05)
    .sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect))
    .slice(0, max)
    .map((c) => {
      const subject = subjectOf(c.factor, c.value, names);
      const raw = c.won / c.n;
      const ratio = baseRate > 0 ? raw / (baseRate / 100) : 0;
      const counts = `${c.won} of ${c.n} won`;
      const text = c.effect > 0
        ? ratio >= 1.5 ? `${subject} win ${ratio >= 10 ? Math.round(ratio) : Math.round(ratio * 10) / 10}x more often than average (${counts})` : `${subject} win more often than average (${counts})`
        : `${subject} win less often than average (${counts}, against ${baseRate}% overall)`;
      return { factor: c.factor, value: c.value, direction: c.effect > 0 ? 'up' : 'down', text, won: c.won, n: c.n };
    });
}
