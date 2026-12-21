/**
 * Sales copilot on a deal (AUT-114): risks with a fix, the next best action as a one-click follow-up, and writing
 * help (follow-up email, call notes to field changes, a proposal draft). AI text is a suggestion: nothing is saved
 * until the person accepts it, and the AI only sees the deal through the shared AI layer, which checks the person's
 * CRM reach (AUT-29) and holds private details back.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { runAiJson, type AiActor, type AiNote } from '../../ai/layer/ai.layer';
import { plain, tokens } from '../../ai/ai.service';
import { createActivity } from '../activities/activities.service';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmActivity } from '../models/crmActivity.model';
import { CrmContact } from '../models/crmContact.model';
import { CrmDeal } from '../models/crmDeal.model';
import { CrmLead } from '../models/crmLead.model';
import { CrmPipeline } from '../models/crmPipeline.model';
import { CrmQuote } from '../models/crmQuote.model';
import { createQuote } from '../quotes/quotes.service';
import { dealRisks, effectiveDiscount, nextActions, usualDiscountOf, type ActivityKind, type DealFacts, type NextAction, type Risk } from './dealRisk';

const DAY = 86_400_000;

// ── Facts ────────────────────────────────────────────────────────────────

type DealRow = {
  _id: mongoose.Types.ObjectId; title: string; status: 'open' | 'won' | 'lost'; value: number; currency: string; probability: number;
  createdAt: Date; expectedCloseDate?: Date; contactId?: mongoose.Types.ObjectId; accountId?: mongoose.Types.ObjectId; leadId?: mongoose.Types.ObjectId;
  pipelineId: mongoose.Types.ObjectId; stageId: mongoose.Types.ObjectId; competitorNotes?: string; lineItems?: Array<{ description: string; quantity: number; unitPrice: number }>;
};

async function loadDeal(orgOid: mongoose.Types.ObjectId, dealId: string): Promise<DealRow> {
  if (!mongoose.isValidObjectId(dealId)) throw new ApiError(404, 'Deal not found');
  const deal = (await CrmDeal.findOne({ _id: dealId, taskflowOrganizationId: orgOid }).lean()) as unknown as DealRow | null;
  if (!deal) throw new ApiError(404, 'Deal not found');
  return deal;
}

/** The value band a deal falls in, for comparing discounts with deals of about the same size. */
const sizeBand = (v: number) => (v < 10_000 ? [0, 10_000] : v < 50_000 ? [10_000, 50_000] : v < 200_000 ? [50_000, 200_000] : [200_000, Number.MAX_SAFE_INTEGER]);

async function usualDiscount(orgOid: mongoose.Types.ObjectId, currency: string, value: number) {
  const [lo, hi] = sizeBand(value);
  const won = await CrmQuote.find({ taskflowOrganizationId: orgOid, status: 'accepted', currency, total: { $gte: lo, $lt: hi } })
    .select('lineItems subtotal discountAmount')
    .sort({ updatedAt: -1 })
    .limit(200)
    .lean();
  return usualDiscountOf(won.map(effectiveDiscount));
}

type Gathered = { facts: DealFacts; deal: DealRow; stage: string; account: string | null; activities: Array<{ type: string; subject: string; body?: string; at: Date; done: boolean }> };

export async function gatherDeal(workspaceId: string | null | undefined, dealId: string, now = new Date()): Promise<Gathered> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const deal = await loadDeal(orgOid, dealId);
  const [lead, contact, account, pipeline, quote] = await Promise.all([
    deal.leadId ? CrmLead.findOne({ _id: deal.leadId, taskflowOrganizationId: orgOid }).select('decisionRole additionalContacts industry contactName').lean() : null,
    deal.contactId ? CrmContact.findOne({ _id: deal.contactId, taskflowOrganizationId: orgOid }).select('name title').lean() : null,
    deal.accountId ? CrmAccount.findOne({ _id: deal.accountId, taskflowOrganizationId: orgOid }).select('name industry').lean() : null,
    CrmPipeline.findOne({ _id: deal.pipelineId, taskflowOrganizationId: orgOid }).select('stages').lean(),
    CrmQuote.findOne({ taskflowOrganizationId: orgOid, dealId: deal._id, status: { $ne: 'draft' } })
      .select('title status lineItems subtotal discountAmount history lastViewedAt')
      .sort({ createdAt: -1 })
      .lean(),
  ]);
  const related = [{ relatedType: 'deal', relatedId: deal._id }, ...(deal.leadId ? [{ relatedType: 'lead', relatedId: deal.leadId }] : [])];
  const acts = await CrmActivity.find({ taskflowOrganizationId: orgOid, $or: related }).select('type subject body dueAt completedAt createdAt').sort({ createdAt: -1 }).limit(200).lean();
  const activities = acts.map((a) => ({
    type: a.type as ActivityKind,
    subject: a.subject,
    body: a.body,
    // Notes, emails and calls logged after the fact have no due date and count as done when logged.
    done: Boolean(a.completedAt) || !a.dueAt,
    at: a.completedAt ?? (a.dueAt ? a.dueAt : a.createdAt),
    dueAt: a.dueAt ?? null,
  }));
  const titleish = /\b(ceo|cto|cfo|coo|cio|founder|owner|director|head|vp|vice president|president|partner)\b/i;
  const decisionMakerKnown =
    lead?.decisionRole === 'decision_maker' ||
    Boolean(lead?.additionalContacts?.some((c) => c.decisionRole === 'decision_maker')) ||
    Boolean(contact?.title && titleish.test(contact.title));
  const industry = account?.industry || lead?.industry || null;
  let wonInIndustry: DealFacts['wonInIndustry'] = null;
  if (industry) {
    const sameIndustry = await CrmAccount.find({ taskflowOrganizationId: orgOid, industry: new RegExp(`^${industry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).select('_id').limit(500).lean();
    const won = await CrmDeal.findOne({ taskflowOrganizationId: orgOid, status: 'won', _id: { $ne: deal._id }, accountId: { $in: sameIndustry.map((a) => a._id) } }).select('title').sort({ wonAt: -1, updatedAt: -1 }).lean();
    if (won) wonInIndustry = { id: String(won._id), title: won.title };
  }
  const sentAt = quote?.history?.filter((h) => h.action === 'sent' || h.action === 'emailed').map((h) => new Date(h.at)).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;
  const viewedAt = quote?.lastViewedAt && sentAt && quote.lastViewedAt >= sentAt ? quote.lastViewedAt : null;
  const facts: DealFacts = {
    now,
    title: deal.title,
    status: deal.status,
    value: deal.value ?? 0,
    currency: deal.currency ?? 'USD',
    probability: deal.probability ?? 0,
    createdAt: deal.createdAt,
    expectedCloseDate: deal.expectedCloseDate ?? null,
    contactName: contact?.name ?? lead?.contactName ?? null,
    industry,
    decisionMakerKnown,
    activities: activities.map(({ body: _b, ...a }) => a),
    quote: quote ? { id: String(quote._id), title: quote.title, status: quote.status, sentAt, viewedAt, discountPercent: effectiveDiscount(quote) } : null,
    usualDiscount: quote ? await usualDiscount(orgOid, deal.currency ?? 'USD', deal.value ?? 0) : null,
    wonInIndustry,
  };
  const stage = pipeline?.stages?.find((s) => String(s._id) === String(deal.stageId))?.name ?? '';
  return { facts, deal, stage, account: account?.name ?? null, activities };
}

// ── Measuring ────────────────────────────────────────────────────────────

/** How often each suggested action was taken, per workspace and month. */
const statSchema = new Schema({
  taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
  month: { type: String, required: true },
  key: { type: String, required: true },
  shown: { type: Number, default: 0 },
  accepted: { type: Number, default: 0 },
});
statSchema.index({ taskflowOrganizationId: 1, month: 1, key: 1 }, { unique: true });
export const CrmCopilotStat = mongoose.model('CrmCopilotStat', statSchema);
const month = () => new Date().toISOString().slice(0, 7);

async function countShown(orgOid: mongoose.Types.ObjectId, actions: NextAction[]) {
  if (!actions.length) return;
  await CrmCopilotStat.bulkWrite(actions.map((a) => ({ updateOne: { filter: { taskflowOrganizationId: orgOid, month: month(), key: a.key }, update: { $inc: { shown: 1 } }, upsert: true } })));
}

export async function copilotStats(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const rows = await CrmCopilotStat.find({ taskflowOrganizationId: orgOid }).sort({ month: -1 }).limit(120).lean();
  const byKey = new Map<string, { key: string; shown: number; accepted: number }>();
  for (const r of rows) {
    const k = byKey.get(r.key) ?? { key: r.key, shown: 0, accepted: 0 };
    k.shown += r.shown;
    k.accepted += r.accepted;
    byKey.set(r.key, k);
  }
  return [...byKey.values()].map((k) => ({ ...k, acceptRate: k.shown ? Math.round((k.accepted / k.shown) * 100) : null })).sort((a, b) => b.shown - a.shown);
}

// ── Risks and actions ────────────────────────────────────────────────────

export async function dealCopilot(workspaceId: string | null | undefined, dealId: string): Promise<{ risks: Risk[]; actions: NextAction[]; lastContactDays: number | null }> {
  const { facts } = await gatherDeal(workspaceId, dealId);
  const risks = dealRisks(facts);
  const actions = nextActions(facts, risks);
  await countShown(toOrgOid(requireWorkspaceId(workspaceId)), actions).catch(() => undefined);
  const done = facts.activities.filter((a) => a.done && ['call', 'meeting', 'email', 'demo'].includes(a.type)).map((a) => a.at.getTime());
  return { risks, actions, lastContactDays: done.length ? Math.floor((Date.now() - Math.max(...done)) / DAY) : null };
}

/** One click: the suggested action becomes a follow-up on the deal, assigned to the person. */
export async function takeAction(workspaceId: string | null | undefined, dealId: string, key: string, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const { facts } = await gatherDeal(workspaceId, dealId);
  const action = nextActions(facts, dealRisks(facts), 10).find((a) => a.key === key);
  if (!action) throw new ApiError(409, 'That suggestion no longer applies to this deal');
  const activity = await createActivity(workspaceId, {
    relatedType: 'deal',
    relatedId: dealId,
    type: action.followUp.type,
    subject: action.followUp.subject,
    body: action.why,
    dueAt: new Date(Date.now() + action.followUp.dueInDays * DAY).toISOString(),
    assigneeId: userId,
  }, userId);
  await CrmCopilotStat.updateOne({ taskflowOrganizationId: orgOid, month: month(), key }, { $inc: { accepted: 1 } }, { upsert: true });
  return activity;
}

// ── Writing help ─────────────────────────────────────────────────────────

function contextOf(g: Gathered, risks: Risk[]): string {
  const d = g.deal;
  const recent = g.activities.slice(0, 12).map((a) => `- ${a.at.toISOString().slice(0, 10)} ${a.type}${a.done ? '' : ' (planned)'}: ${a.subject}${a.body ? ` - ${plain(a.body, 300)}` : ''}`).join('\n');
  return `Deal: ${d.title}
Customer: ${g.account ?? 'unknown'}${g.facts.industry ? ` (${g.facts.industry})` : ''}
Contact: ${g.facts.contactName ?? 'unknown'}
Stage: ${g.stage || 'unknown'} · Probability: ${d.probability}% · Value: ${d.currency} ${d.value}
Expected close: ${d.expectedCloseDate ? new Date(d.expectedCloseDate).toISOString().slice(0, 10) : 'not set'}
${g.facts.quote ? `Latest quotation: ${g.facts.quote.title} (${g.facts.quote.status}${g.facts.quote.viewedAt ? ', opened' : g.facts.quote.sentAt ? ', not opened yet' : ''})` : 'No quotation sent yet'}
Risks: ${risks.length ? risks.map((r) => r.text).join('; ') : 'none'}

Recent activity (newest first):
${recent || '(none)'}`;
}

const used = (g: Gathered) => [`The deal "${g.deal.title}", its stage, value and close date`, `Its last ${Math.min(12, g.activities.length)} activities`, 'Its latest quotation'];
const dealRef = (id: string) => [{ type: 'deal' as const, id }];

export async function draftFollowUpEmail(actor: AiActor, dealId: string, purpose?: string): Promise<{ subject: string; body: string; ai: AiNote }> {
  const g = await gatherDeal(actor.orgId, dealId);
  const risks = dealRisks(g.facts);
  const { data, ai } = await runAiJson<{ subject?: unknown; body?: unknown }>(actor, {
    feature: 'sales_copilot',
    records: dealRef(dealId),
    used: used(g),
    system: `You write short follow-up emails for a salesperson, in their voice, to the customer on a deal.
Return JSON: {"subject": string (<= 80 chars), "body": string (plain text, 60-160 words, greeting with the contact's first name if known, one clear ask with a proposed next step, no placeholders like [Name])}.
Use only facts from the deal context. Never invent prices, dates or promises that are not in it.`,
    user: `${contextOf(g, risks)}

${purpose?.trim() ? `What the email is for: ${purpose.trim().slice(0, 500)}` : 'What the email is for: move the deal to its next step.'}`,
    maxTokens: 1200,
  });
  const subject = String(data.subject ?? '').trim().slice(0, 150);
  const body = String(data.body ?? '').trim();
  if (!body) throw new ApiError(502, 'The AI returned an empty email. Try again.');
  return { subject: subject || `Following up: ${g.deal.title}`, body, ai };
}

export interface NotesUpdate {
  summary: string;
  /** Changes to the deal the notes support. Only fields that are present were found. */
  fields: { probability?: number; expectedCloseDate?: string; value?: number; competitorNotes?: string };
  nextSteps: Array<{ type: ActivityKind; subject: string; dueInDays: number }>;
}

const STEP_TYPES: ActivityKind[] = ['call', 'meeting', 'email', 'task', 'demo', 'follow_up'];

/** Checks what the AI proposed: only known fields, in range. Anything else is dropped. */
export function cleanNotesUpdate(raw: Record<string, unknown>, today = new Date()): NotesUpdate {
  const f = (raw.fields ?? {}) as Record<string, unknown>;
  const fields: NotesUpdate['fields'] = {};
  const p = Number(f.probability);
  if (f.probability !== undefined && f.probability !== null && Number.isFinite(p) && p >= 0 && p <= 100) fields.probability = Math.round(p);
  const v = Number(f.value);
  if (f.value !== undefined && f.value !== null && Number.isFinite(v) && v > 0) fields.value = Math.round(v * 100) / 100;
  const d = typeof f.expectedCloseDate === 'string' ? new Date(f.expectedCloseDate) : null;
  if (d && !Number.isNaN(d.getTime()) && d.getTime() > today.getTime() - DAY) fields.expectedCloseDate = d.toISOString().slice(0, 10);
  if (typeof f.competitorNotes === 'string' && f.competitorNotes.trim()) fields.competitorNotes = f.competitorNotes.trim().slice(0, 1000);
  const steps = Array.isArray(raw.nextSteps) ? raw.nextSteps : [];
  const nextSteps = steps.slice(0, 5).flatMap((s) => {
    const r = (s ?? {}) as Record<string, unknown>;
    const subject = String(r.subject ?? '').trim().slice(0, 200);
    if (!subject) return [];
    const type = STEP_TYPES.includes(r.type as ActivityKind) ? (r.type as ActivityKind) : 'follow_up';
    const due = Math.round(Number(r.dueInDays));
    return [{ type, subject, dueInDays: Number.isFinite(due) ? Math.max(0, Math.min(90, due)) : 3 }];
  });
  return { summary: String(raw.summary ?? '').trim().slice(0, 2000), fields, nextSteps };
}

export async function notesToUpdates(actor: AiActor, dealId: string, notes: string): Promise<NotesUpdate & { ai: AiNote }> {
  if (!notes.trim()) throw new ApiError(400, 'Paste the call or meeting notes first');
  const g = await gatherDeal(actor.orgId, dealId);
  const { data, ai } = await runAiJson<Record<string, unknown>>(actor, {
    feature: 'sales_copilot',
    records: dealRef(dealId),
    used: ['Your notes', ...used(g)],
    system: `You turn a salesperson's call or meeting notes into updates to a CRM deal. Today is ${new Date().toISOString().slice(0, 10)}.
Return JSON: {"summary": string (2-4 short bullet lines, Markdown), "fields": {"probability"?: number 0-100, "expectedCloseDate"?: "YYYY-MM-DD", "value"?: number, "competitorNotes"?: string}, "nextSteps": [{"type": one of ${JSON.stringify(STEP_TYPES)}, "subject": string, "dueInDays": number}]}.
Only include a field when the notes clearly support the new value. Leave fields out rather than guess.`,
    user: `${contextOf(g, dealRisks(g.facts))}

Notes:
${notes.slice(0, 8000)}`,
    maxTokens: 1500,
  });
  return { ...cleanNotesUpdate(data), ai };
}

// ── Proposal draft ───────────────────────────────────────────────────────

export interface ProposalLine { description: string; category?: string; skill: string; hours: number; billingType: 'fixed' | 'hourly' | 'milestone' }
export interface ProposalDraft {
  title: string;
  scope: string;
  timeline: Array<{ phase: string; weeks: number }>;
  lineItems: ProposalLine[];
  assumptions: string[];
  /** Won quotations the draft was based on. */
  basedOn: Array<{ id: string; title: string }>;
}

/** Won quotations most like these notes, with their lines, to draft from. */
async function similarWonQuotes(orgOid: mongoose.Types.ObjectId, text: string, industry: string | null) {
  const won = await CrmQuote.find({ taskflowOrganizationId: orgOid, status: 'accepted' })
    .select('title lineItems accountId currency')
    .sort({ updatedAt: -1 })
    .limit(300)
    .lean();
  const industryAccounts = industry
    ? new Set((await CrmAccount.find({ taskflowOrganizationId: orgOid, industry: new RegExp(`^${industry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') }).select('_id').lean()).map((a) => String(a._id)))
    : new Set<string>();
  const want = tokens(text);
  const overlap = (a: Set<string>, b: Set<string>) => {
    let n = 0;
    for (const w of a) if (b.has(w)) n += 1;
    return a.size && b.size ? n / Math.sqrt(a.size * b.size) : 0;
  };
  return won
    .map((q) => ({ q, score: overlap(want, tokens(`${q.title} ${q.lineItems.map((l) => `${l.description} ${l.category ?? ''} ${l.skill ?? ''}`).join(' ')}`)) + (industryAccounts.has(String(q.accountId)) ? 0.15 : 0) }))
    .filter((x) => x.score > 0.05)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((x) => x.q);
}

const BILLING = ['fixed', 'hourly', 'milestone'] as const;

export function cleanProposal(raw: Record<string, unknown>, basedOn: ProposalDraft['basedOn'], fallbackTitle: string): ProposalDraft {
  const lines = (Array.isArray(raw.lineItems) ? raw.lineItems : []).slice(0, 40).flatMap((x) => {
    const r = (x ?? {}) as Record<string, unknown>;
    const description = String(r.description ?? '').trim().slice(0, 300);
    const hours = Math.round(Number(r.hours) * 10) / 10;
    if (!description || !Number.isFinite(hours) || hours <= 0) return [];
    const billingType = BILLING.includes(r.billingType as never) ? (r.billingType as ProposalLine['billingType']) : 'hourly';
    return [{ description, category: String(r.category ?? '').trim().slice(0, 80) || undefined, skill: String(r.skill ?? '').trim().slice(0, 80), hours: Math.min(hours, 5000), billingType }];
  });
  const timeline = (Array.isArray(raw.timeline) ? raw.timeline : []).slice(0, 12).flatMap((x) => {
    const r = (x ?? {}) as Record<string, unknown>;
    const phase = String(r.phase ?? '').trim().slice(0, 120);
    const weeks = Number(r.weeks);
    return phase && Number.isFinite(weeks) && weeks > 0 ? [{ phase, weeks: Math.min(104, Math.round(weeks * 2) / 2) }] : [];
  });
  const assumptions = (Array.isArray(raw.assumptions) ? raw.assumptions : []).map((a) => String(a ?? '').trim().slice(0, 300)).filter(Boolean).slice(0, 10);
  return { title: String(raw.title ?? '').trim().slice(0, 200) || fallbackTitle, scope: String(raw.scope ?? '').trim().slice(0, 8000), timeline, lineItems: lines, assumptions, basedOn };
}

export async function draftProposal(actor: AiActor, dealId: string, discoveryNotes: string): Promise<ProposalDraft & { ai: AiNote }> {
  const g = await gatherDeal(actor.orgId, dealId);
  const orgOid = toOrgOid(actor.orgId);
  const notes = discoveryNotes.trim() || g.activities.filter((a) => a.type === 'meeting' || a.type === 'note' || a.type === 'call').slice(0, 8).map((a) => `${a.subject}\n${plain(a.body ?? '', 1500)}`).join('\n\n');
  if (!notes.trim()) throw new ApiError(400, 'Add discovery notes, or log the discovery meeting on the deal first');
  const past = await similarWonQuotes(orgOid, notes, g.facts.industry ?? null);
  const pastText = past.map((q) => `"${q.title}" (${q.currency}):\n${q.lineItems.slice(0, 25).map((l) => `- ${l.description}${l.category ? ` [${l.category}]` : ''}${l.skill ? ` skill: ${l.skill}` : ''}${l.hours ? `, ${l.hours}h` : l.billingType === 'hourly' ? `, ${l.quantity}h` : ''}`).join('\n')}`).join('\n\n');
  const skills = [...new Set(past.flatMap((q) => q.lineItems.map((l) => l.skill).filter(Boolean)))].slice(0, 30);
  const { data, ai } = await runAiJson<Record<string, unknown>>(actor, {
    feature: 'sales_copilot',
    records: dealRef(dealId),
    used: [discoveryNotes.trim() ? 'Your discovery notes' : 'The meetings and notes logged on the deal', `The deal "${g.deal.title}"`, ...(past.length ? [`${past.length} similar won quotation${past.length === 1 ? '' : 's'}`] : [])],
    system: `You draft a project proposal for a software services company from discovery notes, using similar past won quotations as a guide for structure and effort.
Return JSON: {"title": string, "scope": string (Markdown: "In scope" and "Out of scope" lists), "timeline": [{"phase": string, "weeks": number}], "lineItems": [{"description": string, "category": string, "skill": string, "hours": number, "billingType": "fixed"|"hourly"|"milestone"}], "assumptions": string[]}.
Each line is one deliverable with the hours of work it needs and the one skill or role that does it${skills.length ? `; prefer these skills: ${JSON.stringify(skills)}` : ''}. Estimate hours realistically from the past quotations. Do not give prices. Only include what the notes ask for.`,
    user: `${contextOf(g, [])}

Discovery notes:
${notes.slice(0, 10_000)}

Similar won quotations:
${pastText || '(none yet)'}`,
    maxTokens: 6000,
  });
  return { ...cleanProposal(data, past.map((q) => ({ id: String(q._id), title: q.title })), `Proposal for ${g.deal.title}`), ai };
}

/** The accepted proposal becomes a draft quotation, priced from what the same skills sold for in won quotations. */
export async function proposalToQuote(workspaceId: string | null | undefined, dealId: string, draft: Partial<ProposalDraft>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const deal = await loadDeal(orgOid, dealId);
  const clean = cleanProposal(draft as Record<string, unknown>, [], `Quote for ${deal.title}`);
  if (!clean.lineItems.length) throw new ApiError(400, 'The proposal has no lines with hours');
  const won = await CrmQuote.find({ taskflowOrganizationId: orgOid, status: 'accepted', currency: deal.currency ?? 'USD' }).select('lineItems').sort({ updatedAt: -1 }).limit(200).lean();
  const rates = new Map<string, number[]>();
  for (const q of won) {
    for (const l of q.lineItems) {
      const hours = l.billingType === 'hourly' ? l.quantity : l.hours;
      if (!l.skill || !hours || hours <= 0) continue;
      const key = l.skill.trim().toLowerCase();
      rates.set(key, [...(rates.get(key) ?? []), (l.quantity * l.unitPrice) / hours]);
    }
  }
  const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  };
  const scope = [clean.scope, clean.timeline.length ? `Timeline:\n${clean.timeline.map((t) => `- ${t.phase}: ${t.weeks} week${t.weeks === 1 ? '' : 's'}`).join('\n')}` : '', clean.assumptions.length ? `Assumptions:\n${clean.assumptions.map((a) => `- ${a}`).join('\n')}` : ''].filter(Boolean).join('\n\n');
  return createQuote(workspaceId, {
    dealId,
    issueDate: new Date().toISOString().slice(0, 10),
    title: clean.title,
    currency: deal.currency ?? 'USD',
    notes: scope,
    lineItems: clean.lineItems.map((l) => {
      const r = rates.get(l.skill.toLowerCase());
      const rate = r?.length ? Math.round(median(r) * 100) / 100 : 0;
      return l.billingType === 'hourly'
        ? { description: l.description, category: l.category, skill: l.skill, billingType: 'hourly', quantity: l.hours, unitPrice: rate }
        : { description: l.description, category: l.category, skill: l.skill, billingType: l.billingType, quantity: 1, unitPrice: Math.round(rate * l.hours * 100) / 100, hours: l.hours };
    }),
  }, userId);
}

