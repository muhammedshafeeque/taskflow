/**
 * Deal risks and the next best action (AUT-114). Plain rules over what the deal's records show, so every alert says
 * what it saw, and every action can become a follow-up in one click. Nothing here changes a record.
 */

const DAY = 86_400_000;
/** Days without contact before a deal is at risk, and before it is at high risk. */
export const QUIET_DAYS = 14;
export const SILENT_DAYS = 30;
/** Days a sent quotation may wait unopened. */
export const UNOPENED_DAYS = 7;
/** Points above the usual discount for deals of this size before it is called out. */
export const DISCOUNT_MARGIN = 5;
/** Won quotations of a size needed before "usual" means anything. */
export const MIN_DISCOUNT_SAMPLES = 5;

export type ActivityKind = 'call' | 'meeting' | 'email' | 'task' | 'note' | 'demo' | 'follow_up';

export interface DealFacts {
  now?: Date;
  title: string;
  status: 'open' | 'won' | 'lost';
  value: number;
  currency: string;
  probability: number;
  createdAt: Date;
  expectedCloseDate?: Date | null;
  /** Who the deal is with, for the wording of actions. */
  contactName?: string | null;
  industry?: string | null;
  /** Someone on the deal or its lead is marked as the decision maker. */
  decisionMakerKnown: boolean;
  activities: Array<{ type: ActivityKind; subject: string; at: Date; done: boolean; dueAt?: Date | null }>;
  /** The newest quotation of the deal, if any. */
  quote?: { id: string; title: string; status: string; sentAt?: Date | null; viewedAt?: Date | null; discountPercent: number } | null;
  /** Usual discount of won quotations of about this value, when there are enough of them. */
  usualDiscount?: { percent: number; samples: number } | null;
  /** A won deal in the same industry to point to, e.g. for a case study. */
  wonInIndustry?: { id: string; title: string } | null;
}

export type RiskKey = 'no_contact' | 'decision_maker_unknown' | 'decision_maker_not_met' | 'quote_not_opened' | 'discount_high' | 'close_date_passed';

export interface Risk {
  key: RiskKey;
  severity: 'high' | 'medium';
  text: string;
  fix: string;
}

export interface FollowUp {
  type: ActivityKind;
  subject: string;
  /** Due this many days from now. */
  dueInDays: number;
}

export interface NextAction {
  key: string;
  label: string;
  why: string;
  followUp: FollowUp;
}

const CONTACT: ActivityKind[] = ['call', 'meeting', 'email', 'demo'];
const daysBetween = (a: Date, b: Date) => Math.floor((b.getTime() - a.getTime()) / DAY);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

export function lastContactAt(f: DealFacts): Date | null {
  const done = f.activities.filter((a) => a.done && CONTACT.includes(a.type)).map((a) => a.at.getTime());
  return done.length ? new Date(Math.max(...done)) : null;
}

/** An open call, meeting or follow-up already booked within the next week. */
function nextBooked(f: DealFacts, now: Date) {
  return f.activities.find((a) => !a.done && a.dueAt && a.dueAt.getTime() >= now.getTime() - DAY && a.dueAt.getTime() <= now.getTime() + 7 * DAY);
}

export function dealRisks(f: DealFacts): Risk[] {
  if (f.status !== 'open') return [];
  const now = f.now ?? new Date();
  const risks: Risk[] = [];
  const who = f.contactName?.trim() || 'the customer';

  const last = lastContactAt(f);
  const quiet = daysBetween(last ?? f.createdAt, now);
  if (quiet >= QUIET_DAYS && !nextBooked(f, now)) {
    risks.push({
      key: 'no_contact',
      severity: quiet >= SILENT_DAYS ? 'high' : 'medium',
      text: last ? `No contact in ${plural(quiet, 'day')}` : `No call, email or meeting logged in the ${plural(quiet, 'day')} since the deal was opened`,
      fix: `Call ${who} this week, or book the next meeting so the deal keeps moving.`,
    });
  }

  const age = daysBetween(f.createdAt, now);
  const met = f.activities.some((a) => a.done && (a.type === 'meeting' || a.type === 'demo'));
  if (age >= 7 || f.probability >= 30) {
    if (!f.decisionMakerKnown) {
      risks.push({ key: 'decision_maker_unknown', severity: f.probability >= 50 ? 'high' : 'medium', text: 'Decision maker not identified', fix: `Ask ${who} who signs off, and add them as a contact marked as the decision maker.` });
    } else if (!met) {
      risks.push({ key: 'decision_maker_not_met', severity: f.probability >= 50 ? 'high' : 'medium', text: 'Decision maker not met', fix: 'Book a meeting or demo with the decision maker before the proposal stage.' });
    }
  }

  const q = f.quote;
  if (q && q.status === 'sent' && q.sentAt && !q.viewedAt) {
    const waiting = daysBetween(q.sentAt, now);
    if (waiting >= UNOPENED_DAYS) {
      const weeks = Math.floor(waiting / 7);
      risks.push({
        key: 'quote_not_opened',
        severity: waiting >= 21 ? 'high' : 'medium',
        text: `Quotation sent ${weeks >= 2 ? `${weeks} weeks` : plural(waiting, 'day')} ago, not opened`,
        fix: `Check it reached the right person, and send it again with a short note to ${who}.`,
      });
    }
  }

  if (q && f.usualDiscount && f.usualDiscount.samples >= MIN_DISCOUNT_SAMPLES && q.discountPercent > f.usualDiscount.percent + DISCOUNT_MARGIN) {
    risks.push({
      key: 'discount_high',
      severity: q.discountPercent > f.usualDiscount.percent + 2 * DISCOUNT_MARGIN ? 'high' : 'medium',
      text: `Discount of ${round1(q.discountPercent)}% is above the usual ${round1(f.usualDiscount.percent)}% for deals of this size`,
      fix: 'Trade the discount for something in return (a longer term, upfront payment, a case study), or bring it back towards the usual.',
    });
  }

  if (f.expectedCloseDate && f.expectedCloseDate.getTime() < now.getTime() - DAY) {
    const late = daysBetween(f.expectedCloseDate, now);
    risks.push({ key: 'close_date_passed', severity: late >= 30 ? 'high' : 'medium', text: `Expected close date passed ${plural(late, 'day')} ago`, fix: `Agree a realistic close date with ${who} and update the deal, so the forecast stays right.` });
  }

  const order = { high: 0, medium: 1 } as const;
  return risks.sort((a, b) => order[a.severity] - order[b.severity]);
}

const round1 = (n: number) => Math.round(n * 10) / 10;

/** What to do next, most useful first. At most `max`. */
export function nextActions(f: DealFacts, risks = dealRisks(f), max = 3): NextAction[] {
  if (f.status !== 'open') return [];
  const who = f.contactName?.trim() || 'the customer';
  const has = (k: RiskKey) => risks.some((r) => r.key === k);
  const out: NextAction[] = [];
  if (has('decision_maker_unknown')) out.push({ key: 'find_decision_maker', label: `Ask ${who} who signs off`, why: 'Nobody on this deal is marked as the decision maker.', followUp: { type: 'call', subject: `Find out who signs off on ${f.title}`, dueInDays: 2 } });
  if (has('decision_maker_not_met')) out.push({ key: 'demo_decision_maker', label: 'Book a demo with the decision maker', why: 'The decision maker has not been in a meeting or demo yet.', followUp: { type: 'demo', subject: `Demo for the decision maker: ${f.title}`, dueInDays: 5 } });
  if (has('quote_not_opened')) out.push({ key: 'resend_quote', label: 'Send the quotation again with a short note', why: 'The quotation has not been opened.', followUp: { type: 'email', subject: `Resend the quotation: ${f.quote?.title ?? f.title}`, dueInDays: 1 } });
  if (has('no_contact')) out.push({ key: 'restart', label: `Call ${who}`, why: 'Nobody has talked to the customer for a while.', followUp: { type: 'call', subject: `Check in with ${who} about ${f.title}`, dueInDays: 1 } });
  if (has('close_date_passed')) out.push({ key: 'new_close_date', label: 'Agree a new close date', why: 'The expected close date has passed.', followUp: { type: 'call', subject: `Agree a new close date for ${f.title}`, dueInDays: 2 } });
  if (!f.quote && f.probability >= 50) out.push({ key: 'send_quote', label: 'Send a quotation', why: `The deal is at ${f.probability}% and has no quotation yet.`, followUp: { type: 'task', subject: `Prepare the quotation for ${f.title}`, dueInDays: 3 } });
  if (f.wonInIndustry && f.industry) {
    out.push({ key: 'case_study', label: `Send the case study for ${titleCase(f.industry)}`, why: `"${f.wonInIndustry.title}" was won in the same industry.`, followUp: { type: 'email', subject: `Send the ${titleCase(f.industry)} case study (${f.wonInIndustry.title})`, dueInDays: 2 } });
  }
  if (!out.length && !nextBooked(f, f.now ?? new Date())) out.push({ key: 'next_step', label: 'Book the next step', why: 'Nothing is booked for the coming week.', followUp: { type: 'follow_up', subject: `Next step on ${f.title}`, dueInDays: 3 } });
  return out.slice(0, max);
}

const titleCase = (s: string) => s.trim().replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

/** Median of the effective discounts of won quotations, in percent. */
export function usualDiscountOf(discounts: number[]): { percent: number; samples: number } | null {
  if (!discounts.length) return null;
  const s = [...discounts].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return { percent: s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2, samples: s.length };
}

/** Discount over the list price, lines and quote together, in percent. */
export function effectiveDiscount(q: { lineItems?: Array<{ quantity?: number; unitPrice?: number }>; subtotal?: number; discountAmount?: number }): number {
  const list = (q.lineItems ?? []).reduce((s, l) => s + (Number(l.quantity) || 0) * (Number(l.unitPrice) || 0), 0);
  if (list <= 0) return 0;
  const net = (Number(q.subtotal) || 0) - (Number(q.discountAmount) || 0);
  return Math.max(0, Math.min(100, round1((1 - net / list) * 100)));
}
