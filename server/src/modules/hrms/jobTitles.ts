/**
 * Job title suggestions (AUT-265) for employees, job openings, offers and lead contacts: the company's own titles
 * first, then the shipped list (lists/jobTitles.json). Any text is still allowed. Suggestions only: a job title never
 * gives access or a role, and this is not a set of role templates.
 *
 * HR can see the titles in use with counts and join similar ones. Joining renames the title on employees, on their
 * job history (the record of what their title was, so history reads the same way) and on open job openings and
 * offers; it doesn't record a job change, because nobody's job changed.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import file from '../core/referenceData/lists/jobTitles.json';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsJobChange } from './models/hrmsJobChange.model';
import { HrmsJobOpening } from './models/hrmsPeople.model';
import { HrmsOffer } from './models/hrmsOffer.model';
import { CrmLead } from '../crm/models/crmLead.model';

type Oid = mongoose.Types.ObjectId;
const STANDARD = (file as unknown as { rows: Array<{ name: string; group: string }> }).rows;

const keyOf = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const words = (s: string) => keyOf(s).split(/[^a-z0-9+#]+/).filter(Boolean);

/**
 * Does a title fit what is being typed? Each typed word starts a word of the title, in order: "soft eng" fits
 * "Software Engineer", "sr eng" doesn't fit "Senior Engineer" (no guessing at short forms).
 */
export function titleFits(title: string, typed: string): boolean {
  const want = words(typed);
  if (!want.length) return false;
  const have = words(title);
  let i = 0;
  for (const w of want) {
    while (i < have.length && !have[i].startsWith(w)) i++;
    if (i === have.length) return false;
    i++;
  }
  return true;
}

/** Titles the company uses, with how often (employees, openings, offers; lead contacts for suggestions only). */
async function titlesInUse(orgOid: Oid, withContacts: boolean) {
  const count = (model: mongoose.Model<unknown>, field: string, match: Record<string, unknown> = {}) =>
    model.aggregate<{ _id: string; n: number }>([{ $match: { taskflowOrganizationId: orgOid, [field]: { $nin: [null, ''] }, ...match } }, { $group: { _id: `$${field}`, n: { $sum: 1 } } }]);
  const [employees, openings, offers, leads] = await Promise.all([
    count(HrmsEmployee as never, 'designation'),
    count(HrmsJobOpening as never, 'title'),
    count(HrmsOffer as never, 'designation'),
    withContacts ? count(CrmLead as never, 'jobTitle') : Promise.resolve([]),
  ]);
  const out = new Map<string, { title: string; employees: number; openings: number; offers: number; contacts: number }>();
  const add = (rows: Array<{ _id: string; n: number }>, field: 'employees' | 'openings' | 'offers' | 'contacts') => {
    for (const r of rows) {
      const title = String(r._id ?? '').trim();
      if (!title) continue;
      const cur = out.get(keyOf(title)) ?? { title, employees: 0, openings: 0, offers: 0, contacts: 0 };
      cur[field] += r.n;
      out.set(keyOf(title), cur);
    }
  };
  add(employees, 'employees');
  add(openings, 'openings');
  add(offers, 'offers');
  add(leads, 'contacts');
  return [...out.values()];
}

/** Titles to suggest while typing: the company's own first (most used first), then the standard list. */
export async function suggestJobTitles(orgOid: Oid, q: unknown, limit = 12): Promise<Array<{ title: string; own: boolean }>> {
  const typed = String(q ?? '').trim();
  if (!typed) return [];
  const used = (await titlesInUse(orgOid, true))
    .filter((t) => titleFits(t.title, typed))
    .sort((a, b) => b.employees + b.openings + b.offers + b.contacts - (a.employees + a.openings + a.offers + a.contacts));
  const own = new Set(used.map((t) => keyOf(t.title)));
  const standard = STANDARD.filter((t) => !own.has(keyOf(t.name)) && titleFits(t.name, typed)).sort((a, b) => a.name.length - b.name.length);
  return [...used.map((t) => ({ title: t.title, own: true })), ...standard.map((t) => ({ title: t.name, own: false }))].slice(0, limit);
}

/** HR's list of titles in use, most used first, with titles that look alike side by side. */
export async function jobTitlesInUse(orgOid: Oid) {
  const rows = (await titlesInUse(orgOid, false)).filter((t) => t.employees + t.openings + t.offers > 0);
  const loose = (s: string) => words(s).map((w) => w.replace(/^(sr|senior)$/, 'senior').replace(/^(jr|junior)$/, 'junior').replace(/^(engg|eng)$/, 'engineer').replace(/^(mgr)$/, 'manager').replace(/^dev$/, 'developer')).join(' ');
  return rows
    .map((t) => ({ ...t, standard: STANDARD.some((s) => keyOf(s.name) === keyOf(t.title)), looksLike: loose(t.title) }))
    .sort((a, b) => a.looksLike.localeCompare(b.looksLike) || b.employees - a.employees);
}

const exact = (texts: string[]) => ({ $in: texts.map((t) => new RegExp(`^\\s*${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i')) });

/** Join titles: every employee, their job history, open job openings and offers with one of `from` get `into`. */
export async function joinJobTitles(orgOid: Oid, input: { from?: unknown; into?: unknown }, userId?: string) {
  const into = String(input.into ?? '').trim().slice(0, 120);
  const from = [...new Set((Array.isArray(input.from) ? input.from : []).map((v) => String(v ?? '').trim()).filter((v) => v && keyOf(v) !== keyOf(into)))];
  if (!into) throw new ApiError(400, 'Choose the title to keep');
  if (!from.length) throw new ApiError(400, 'Choose the titles to join');
  const scope = { taskflowOrganizationId: orgOid };
  const [employees, historyTo, historyFrom, openings, offers] = await Promise.all([
    HrmsEmployee.updateMany({ ...scope, designation: exact(from) }, { $set: { designation: into } }),
    HrmsJobChange.updateMany({ ...scope, 'to.designation': exact(from) }, { $set: { 'to.designation': into } }),
    HrmsJobChange.updateMany({ ...scope, 'from.designation': exact(from) }, { $set: { 'from.designation': into } }),
    HrmsJobOpening.updateMany({ ...scope, title: exact(from), status: { $ne: 'closed' } }, { $set: { title: into } }),
    HrmsOffer.updateMany({ ...scope, designation: exact(from), status: { $in: ['draft', 'pending_approval', 'approved', 'sent'] } }, { $set: { designation: into } }),
  ]);
  const result = { employees: employees.modifiedCount, history: historyTo.modifiedCount + historyFrom.modifiedCount, openings: openings.modifiedCount, offers: offers.modifiedCount };
  logAudit({ userId, action: 'hr.job_titles.join', resourceType: 'job_title', resourceId: into, meta: { workspaceId: String(orgOid), from, into, ...result } });
  return result;
}
