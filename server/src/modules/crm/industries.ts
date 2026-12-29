/**
 * Industries (AUT-263): one editable list for leads, customers, vendors, territories and lead assignment rules, so
 * "Fintech", "FinTech company" and "Financial technology" are one industry.
 *
 * The list starts from the shipped file (NAICS 2022 sectors plus everyday names that point to a sector, see
 * reference-data/industries.mjs) as an AUT-245 pick list, so each workspace can add, rename and switch off industries.
 * Records keep the industry text people see and save the option's key beside it as `industryCode`, the way countries
 * keep their name and code (AUT-258). Old text gets a code only where the match is certain; the rest is listed so an
 * administrator can join it to an industry. No text is ever lost.
 */
import mongoose from 'mongoose';
import { logAudit } from '../auditLogs/logAudit';
import { ApiError } from '../../utils/ApiError';
import { registerPickList, pickListOptions, type PickOption } from '../core/pickLists';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import file from '../core/referenceData/lists/industries.json';
import { CrmLead } from './models/crmLead.model';
import { CrmAccount } from './models/crmAccount.model';

type Oid = mongoose.Types.ObjectId;
export const INDUSTRY_LIST = 'crm.industry';
const MARKER = 'industry-codes-v1';

/** Pick list labels are at most 60 characters. */
const SHORT: Record<string, string> = {
  '56': 'Administrative, Support and Waste Management Services',
};

const data = file as unknown as {
  sectors: Array<{ code: string; name: string }>;
  everyday: Array<{ key: string; label: string; naics: string; otherNames: string[] }>;
};

export const INDUSTRY_DEFAULTS = [
  ...data.everyday.map((e) => ({ key: e.key, label: e.label, props: { naics: e.naics, otherNames: e.otherNames.join(', ') } })),
  ...data.sectors.map((s) => ({ key: `naics_${s.code.replace('-', '_')}`, label: SHORT[s.code] ?? s.name, props: { naics: s.code, otherNames: '' } })),
];

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/** The option a text means for certain: its key, its name or one of its other names (case and spaces ignored). */
export function industryFor(options: PickOption[], text: unknown): PickOption | undefined {
  const t = norm(text);
  if (!t) return undefined;
  return (
    options.find((o) => o.key === t) ??
    options.find((o) => norm(o.label) === t) ??
    options.find((o) => String(o.props?.otherNames ?? '').split(',').map(norm).filter(Boolean).includes(t))
  );
}

/**
 * The industry fields to save for what someone picked or typed: a known industry saves its name and key, any other
 * text is kept as typed, without a key. An empty value clears both.
 */
export async function industryFields(orgId: unknown, value: unknown): Promise<{ industry?: string; industryCode?: string }> {
  const text = String(value ?? '').trim().slice(0, 120);
  if (!text) return { industry: undefined, industryCode: undefined };
  const hit = industryFor(await pickListOptions(orgId, INDUSTRY_LIST), text);
  return hit ? { industry: hit.label, industryCode: hit.key } : { industry: text, industryCode: undefined };
}

/** Does a record's industry meet a rule's list? Rules hold industry keys, or text saved before AUT-263. */
export function industryInList(list: string[] | undefined, facts: { industry?: string | null; industryCode?: string | null }): boolean {
  if (!list?.length) return true;
  return list.some((v) => (facts.industryCode && v === facts.industryCode) || (!!facts.industry && norm(v) === norm(facts.industry)));
}

async function countUsing(orgId: Oid, key: string) {
  const [leads, accounts] = await Promise.all([
    CrmLead.countDocuments({ taskflowOrganizationId: orgId, industryCode: key }),
    CrmAccount.countDocuments({ taskflowOrganizationId: orgId, industryCode: key }),
  ]);
  return leads + accounts;
}

/** Rule and territory lists: an industry key in place of another. */
async function replaceInMatchLists(orgId: Oid, map: (v: string) => string) {
  await import('./leads/leadAssignment');
  await import('./territories/territories.service');
  const rules = await mongoose.model('CrmLeadAssignment').findOne({ taskflowOrganizationId: orgId });
  if (rules) {
    let changed = false;
    for (const r of (rules as unknown as { rules: Array<{ match?: Record<string, string[]> }> }).rules) {
      const list = r.match?.industries;
      if (!Array.isArray(list) || !list.length) continue;
      const next = [...new Set(list.map(map))];
      if (JSON.stringify(next) !== JSON.stringify(list)) {
        r.match!.industries = next;
        changed = true;
      }
    }
    if (changed) {
      rules.markModified('rules');
      await rules.save();
    }
  }
  for (const t of await mongoose.model('CrmTerritory').find({ taskflowOrganizationId: orgId, 'match.industries.0': { $exists: true } })) {
    const m = t.match as unknown as Record<string, string[]>;
    const next = [...new Set(m.industries.map(map))];
    if (JSON.stringify(next) === JSON.stringify(m.industries)) continue;
    m.industries = next;
    t.markModified('match');
    await t.save();
  }
}

registerPickList({
  key: INDUSTRY_LIST,
  module: 'crm',
  label: 'Industries',
  description: 'The industry of leads, customers and vendors. Territories and assignment rules route by it. Other names are matched when someone types them.',
  defaults: INDUSTRY_DEFAULTS,
  properties: [
    { key: 'naics', label: 'NAICS sector', type: 'text', help: 'The standard sector code this industry belongs to, e.g. 52 for finance.' },
    { key: 'otherNames', label: 'Other names', type: 'text', help: 'Comma separated, e.g. FinTech, Financial technology. Typed text that matches one of them saves this industry.' },
  ],
  manage: [TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.SETTINGS.MANAGE],
  usage: countUsing,
  replace: async (orgId, from, to) => {
    const target = (await pickListOptions(orgId, INDUSTRY_LIST)).find((o) => o.key === to);
    const set = { industryCode: to, ...(target ? { industry: target.label } : {}) };
    await CrmLead.updateMany({ taskflowOrganizationId: orgId, industryCode: from }, { $set: set });
    await CrmAccount.updateMany({ taskflowOrganizationId: orgId, industryCode: from }, { $set: set });
    await replaceInMatchLists(orgId, (v) => (v === from ? to : v));
  },
});

// ── Text saved before AUT-263 ─────────────────────────────────────────────

/** Add industry keys beside text that matches for certain, in one workspace or all. Text is never changed. */
export async function matchIndustryCodes(orgOid?: Oid): Promise<{ leads: number; accounts: number; rules: number }> {
  const out = { leads: 0, accounts: 0, rules: 0 };
  const orgs = orgOid
    ? [orgOid]
    : ([...new Set([...(await CrmLead.distinct('taskflowOrganizationId', { industry: { $nin: [null, ''] } })), ...(await CrmAccount.distinct('taskflowOrganizationId', { industry: { $nin: [null, ''] } }))].map(String))].map((id) => new mongoose.Types.ObjectId(id)));
  for (const org of orgs) {
    const options = await pickListOptions(org, INDUSTRY_LIST);
    for (const [model, field] of [[CrmLead, 'leads'], [CrmAccount, 'accounts']] as const) {
      const texts = (await (model as mongoose.Model<unknown>).distinct('industry', { taskflowOrganizationId: org, industry: { $nin: [null, ''] }, industryCode: { $in: [null, ''] } })) as string[];
      for (const text of texts) {
        const hit = industryFor(options, text);
        if (!hit) continue;
        const r = await (model as mongoose.Model<unknown>).updateMany({ taskflowOrganizationId: org, industry: text, industryCode: { $in: [null, ''] } }, { $set: { industryCode: hit.key } });
        out[field] += r.modifiedCount;
      }
    }
    // Rule and territory lists: text that names an industry for certain becomes its key.
    let changed = 0;
    await replaceInMatchLists(org, (v) => {
      if (options.some((o) => o.key === v)) return v;
      const hit = industryFor(options, v);
      if (hit) changed++;
      return hit?.key ?? v;
    });
    out.rules += changed;
  }
  return out;
}

/** Once per server, at start-up. Safe to run again. */
export async function migrateIndustryCodesIfNeeded(): Promise<void> {
  const done = mongoose.connection.collection<{ _id: string; at: Date; result?: unknown }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return;
  const result = await matchIndustryCodes();
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), result } }, { upsert: true });
  if (result.leads || result.accounts || result.rules) console.log(`[migrate] industry codes: ${result.leads} leads, ${result.accounts} customers and vendors, ${result.rules} rule values`);
}

/** Industry text with no industry, with how many leads and accounts use it, for an administrator to join. */
export async function unmatchedIndustries(orgOid: Oid) {
  const group = (model: mongoose.Model<unknown>) =>
    model.aggregate<{ _id: string; value: string; n: number }>([
      { $match: { taskflowOrganizationId: orgOid, industry: { $nin: [null, ''] }, industryCode: { $in: [null, ''] } } },
      // "Neo banks" and "neo banks" are one value to join.
      { $group: { _id: { $toLower: { $trim: { input: '$industry' } } }, value: { $first: '$industry' }, n: { $sum: 1 } } },
    ]);
  const [leads, accounts] = await Promise.all([group(CrmLead as never), group(CrmAccount as never)]);
  const byText = new Map<string, { value: string; leads: number; accounts: number }>();
  for (const l of leads) byText.set(l._id, { value: l.value, leads: l.n, accounts: 0 });
  for (const a of accounts) byText.set(a._id, { ...(byText.get(a._id) ?? { value: a.value, leads: 0, accounts: 0 }), accounts: a.n });
  const rules: Array<{ where: 'territory' | 'assignment rule'; name: string; value: string }> = [];
  const options = await pickListOptions(orgOid, INDUSTRY_LIST);
  await import('./leads/leadAssignment');
  await import('./territories/territories.service');
  for (const t of await mongoose.model('CrmTerritory').find({ taskflowOrganizationId: orgOid }).select('name match.industries').lean<Array<{ name: string; match?: { industries?: string[] } }>>()) {
    for (const v of t.match?.industries ?? []) if (!options.some((o) => o.key === v)) rules.push({ where: 'territory', name: t.name, value: v });
  }
  const assignment = await mongoose.model('CrmLeadAssignment').findOne({ taskflowOrganizationId: orgOid }).select('rules.name rules.match.industries').lean<{ rules?: Array<{ name: string; match?: { industries?: string[] } }> }>();
  for (const r of assignment?.rules ?? []) for (const v of r.match?.industries ?? []) if (!options.some((o) => o.key === v)) rules.push({ where: 'assignment rule', name: r.name, value: v });
  return { records: [...byText.values()].sort((a, b) => b.leads + b.accounts - (a.leads + a.accounts)).slice(0, 200), rules };
}

/**
 * Join industry text to an industry: every lead, customer and vendor with that text (case ignored), and every rule
 * and territory that lists it, gets the industry. The records keep their text; rules switch to the industry's key.
 */
export async function joinIndustry(orgOid: Oid, text: unknown, key: unknown, userId?: string) {
  const value = String(text ?? '').trim();
  if (!value) throw new ApiError(400, 'Choose the text to join');
  const option = (await pickListOptions(orgOid, INDUSTRY_LIST)).find((o) => o.key === String(key ?? ''));
  if (!option) throw new ApiError(400, 'Choose an industry from the list');
  const exact = new RegExp(`^\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
  const filter = { taskflowOrganizationId: orgOid, industry: exact, industryCode: { $in: [null, ''] } };
  const [leads, accounts] = await Promise.all([CrmLead.updateMany(filter, { $set: { industryCode: option.key } }), CrmAccount.updateMany(filter, { $set: { industryCode: option.key } })]);
  let rules = 0;
  await replaceInMatchLists(orgOid, (v) => {
    if (norm(v) !== norm(value)) return v;
    rules++;
    return option.key;
  });
  logAudit({ userId, action: 'crm.industry.join', resourceType: 'pick_list', resourceId: INDUSTRY_LIST, meta: { workspaceId: String(orgOid), text: value, into: option.key, leads: leads.modifiedCount, accounts: accounts.modifiedCount, rules } });
  return { leads: leads.modifiedCount, accounts: accounts.modifiedCount, rules };
}
