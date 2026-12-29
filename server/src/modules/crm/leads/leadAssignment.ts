/**
 * Automatic lead assignment rules (AUT-46).
 *
 * Admins keep an ordered list of rules in CRM settings. A rule matches a lead on its source, service
 * interest, country, industry and company size (an empty list matches anything) and hands the lead to a
 * person in one internal team (Resources → Teams), by round robin or to whoever has the fewest open leads.
 * The first enabled rule that matches and has someone available wins.
 *
 * Only active people are picked: members of the chosen team who are active in the workspace and whose
 * account is enabled. Rules run when a lead is created without an assignee (by people and by automated
 * capture), and on demand for leads already unassigned. Every automatic assignment is logged on the lead.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { countryInList } from '../../core/referenceData/places';
import { industryInList } from '../industries';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { CrmLead } from '../models/crmLead.model';
import { CRM_LEAD_COMPANY_SIZES, OPEN_LEAD_STATUSES } from './leads.constants';
import { ResourceTeam } from '../../resources/models/resourceTeam.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { User } from '../../auth/user.model';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { pickListOptions } from '../../core/pickLists';
import '../crmPickLists';

type Oid = mongoose.Types.ObjectId;
type Ws = string | null | undefined;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const isId = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);

export type AssignmentMethod = 'round_robin' | 'least_open';
/** `territories` holds sales territory ids (AUT-47). */
export const MATCH_FIELDS = ['sources', 'serviceInterests', 'countries', 'industries', 'companySizes', 'territories'] as const;
type MatchField = (typeof MATCH_FIELDS)[number];
export type RuleMatch = Record<MatchField, string[]>;
export type AssignmentRule = { _id?: string; name: string; enabled: boolean; match: RuleMatch; teamId: string; method: AssignmentMethod };

// ── Model ─────────────────────────────────────────────────────────────────

const matchSchema = new Schema(Object.fromEntries(MATCH_FIELDS.map((f) => [f, { type: [String], default: [] }])), { _id: false });

const ruleSchema = new Schema({
  name: { type: String, required: true, trim: true },
  enabled: { type: Boolean, default: true },
  match: { type: matchSchema, default: () => ({}) },
  teamId: { type: Schema.Types.ObjectId, ref: 'ResourceTeam', required: true },
  method: { type: String, enum: ['round_robin', 'least_open'], default: 'round_robin' },
  /** Round-robin position, advanced atomically. */
  cursor: { type: Number, default: 0 },
});

const assignmentSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    rules: { type: [ruleSchema], default: [] },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

export const CrmLeadAssignment = mongoose.model('CrmLeadAssignment', assignmentSchema);

// ── Matching (pure) ───────────────────────────────────────────────────────

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase();

type LeadFacts = {
  source?: string | null;
  serviceInterest?: string[] | null;
  country?: string | null;
  countryCode?: string | null;
  industry?: string | null;
  industryCode?: string | null;
  companySize?: string | null;
  territoryId?: unknown;
};

/** True when every condition the rule sets is met. An empty list places no condition. */
export function ruleMatches(match: Partial<RuleMatch>, lead: LeadFacts): boolean {
  const has = (list: string[] | undefined, value: unknown) => !list?.length || list.map(norm).includes(norm(value));
  if (!has(match.sources, lead.source)) return false;
  // Codes first (AUT-258): a rule for "UAE" takes a lead in "United Arab Emirates".
  if (!countryInList(match.countries, lead)) return false;
  // Industry keys first (AUT-263), then text saved before the list existed.
  if (!industryInList(match.industries, lead)) return false;
  if (!has(match.companySizes, lead.companySize)) return false;
  if (match.territories?.length && !match.territories.includes(String(lead.territoryId ?? ''))) return false;
  if (match.serviceInterests?.length) {
    const wanted = match.serviceInterests.map(norm);
    if (!(lead.serviceInterest ?? []).some((s) => wanted.includes(norm(s)))) return false;
  }
  return true;
}

const MAX_RULES = 50;
const MAX_VALUES = 100;

/** Validate rules from the settings form (pure, for tests). Order is the evaluation order. */
export function normalizeRules(input: unknown, companySizes: readonly string[] = CRM_LEAD_COMPANY_SIZES): AssignmentRule[] {
  if (!Array.isArray(input)) throw new ApiError(400, 'Rules must be a list');
  if (input.length > MAX_RULES) throw new ApiError(400, `At most ${MAX_RULES} assignment rules`);
  return input.map((raw, i) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const name = String(r.name ?? '').trim().slice(0, 80) || `Rule ${i + 1}`;
    const teamId = String(r.teamId ?? '');
    if (!isId(teamId)) throw new ApiError(400, `${name}: choose the team that receives the leads`);
    const method = r.method === 'least_open' ? 'least_open' : 'round_robin';
    const m = (r.match ?? {}) as Record<string, unknown>;
    const match = Object.fromEntries(
      MATCH_FIELDS.map((f) => {
        const list = (Array.isArray(m[f]) ? m[f] : []) as unknown[];
        const values = [...new Set(list.map((v) => String(v ?? '').trim().slice(0, 80)).filter(Boolean))].slice(0, MAX_VALUES);
        return [f, values];
      })
    ) as RuleMatch;
    const bad = match.companySizes.find((s) => !companySizes.includes(s));
    if (bad) throw new ApiError(400, `${name}: unknown company size ${bad}`);
    if (match.territories.some((t) => !isId(t))) throw new ApiError(400, `${name}: unknown territory`);
    return { ...(isId(r._id) ? { _id: String(r._id) } : {}), name, enabled: r.enabled !== false, match, teamId, method };
  });
}

// ── Settings ──────────────────────────────────────────────────────────────

/** Rules with each team's name and how many people it can currently assign to. */
export async function getAssignmentRules(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const doc = await CrmLeadAssignment.findOne({ taskflowOrganizationId: orgOid }).lean();
  const rules = (doc?.rules ?? []) as Array<Record<string, any>>;
  // Every team of the workspace, for the rule picker (CRM admins may not have access to Resources).
  const teams = await ResourceTeam.find({ taskflowOrganizationId: orgOid }).select('name').sort({ name: 1 }).lean();
  const eligible = await Promise.all(teams.map(async (t) => [String(t._id), (await eligibleMembers(orgOid, String(t._id))).length] as const));
  return {
    teams: teams.map((t) => ({ _id: String(t._id), name: t.name, availablePeople: eligible.find(([x]) => x === String(t._id))?.[1] ?? 0 })),
    rules: rules.map((r) => ({
      _id: String(r._id),
      name: r.name,
      enabled: r.enabled !== false,
      match: Object.fromEntries(MATCH_FIELDS.map((f) => [f, r.match?.[f] ?? []])) as RuleMatch,
      teamId: String(r.teamId),
      teamName: teams.find((t) => String(t._id) === String(r.teamId))?.name ?? null,
      method: r.method as AssignmentMethod,
      availablePeople: eligible.find(([t]) => t === String(r.teamId))?.[1] ?? 0,
    })),
    updatedAt: doc?.updatedAt ?? null,
  };
}

export async function saveAssignmentRules(ws: Ws, input: Record<string, unknown>, actorId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  // Company sizes are the workspace's own list (AUT-245).
  const rules = normalizeRules(input.rules, (await pickListOptions(orgOid, 'crm.company_size')).map((o) => o.key));
  const teamIds = [...new Set(rules.map((r) => r.teamId))];
  if (teamIds.length) {
    const found = await ResourceTeam.countDocuments({ _id: { $in: teamIds.map(oid) }, taskflowOrganizationId: orgOid });
    if (found !== teamIds.length) throw new ApiError(400, 'A rule uses a team that is not in this workspace');
  }
  const territoryIds = [...new Set(rules.flatMap((r) => r.match.territories))];
  if (territoryIds.length) {
    const { CrmTerritory } = await import('../territories/territories.service');
    const found = await CrmTerritory.countDocuments({ _id: { $in: territoryIds.map(oid) }, taskflowOrganizationId: orgOid });
    if (found !== territoryIds.length) throw new ApiError(400, 'A rule uses a territory that is not in this workspace');
  }
  // Keep each existing rule's round-robin position so saving doesn't restart the rotation.
  const prev = await CrmLeadAssignment.findOne({ taskflowOrganizationId: orgOid }).select('rules._id rules.cursor').lean();
  const cursorOf = (id?: string) => (id ? (prev?.rules ?? []).find((r) => String(r._id) === id)?.cursor ?? 0 : 0);
  await CrmLeadAssignment.updateOne(
    { taskflowOrganizationId: orgOid },
    {
      $set: {
        rules: rules.map((r) => ({ ...r, _id: r._id ? oid(r._id) : new mongoose.Types.ObjectId(), teamId: oid(r.teamId), cursor: cursorOf(r._id) })),
        updatedBy: isId(actorId) ? oid(actorId) : undefined,
      },
    },
    { upsert: true }
  );
  return getAssignmentRules(String(orgOid));
}

// ── Picking a person ──────────────────────────────────────────────────────

/** Team members who are active in the workspace and have an enabled account, in team order. */
export async function eligibleMembers(orgOid: Oid, teamId: string): Promise<string[]> {
  const team = await ResourceTeam.findOne({ _id: teamId, taskflowOrganizationId: orgOid }).select('memberIds').lean();
  const memberIds = [...new Set((team?.memberIds ?? []).map(String))];
  if (!memberIds.length) return [];
  const [active, enabled] = await Promise.all([
    OrganizationMember.find({ organization: orgOid, user: { $in: memberIds.map(oid) }, status: 'active' }).distinct('user'),
    User.find({ _id: { $in: memberIds.map(oid) }, enabled: { $ne: false } }).distinct('_id'),
  ]);
  const ok = new Set(active.map(String).filter((id) => enabled.map(String).includes(id)));
  return memberIds.filter((id) => ok.has(id));
}

async function pickPerson(orgOid: Oid, rule: { _id: unknown; method: AssignmentMethod }, people: string[]): Promise<string> {
  if (rule.method === 'least_open') {
    const counts = await CrmLead.aggregate<{ _id: Oid; n: number }>([
      { $match: { taskflowOrganizationId: orgOid, assigneeId: { $in: people.map(oid) }, status: { $in: OPEN_LEAD_STATUSES } } },
      { $group: { _id: '$assigneeId', n: { $sum: 1 } } },
    ]);
    const n = (id: string) => counts.find((c) => String(c._id) === id)?.n ?? 0;
    return [...people].sort((a, b) => n(a) - n(b))[0];
  }
  const doc = await CrmLeadAssignment.findOneAndUpdate(
    { taskflowOrganizationId: orgOid },
    { $inc: { 'rules.$[r].cursor': 1 } },
    { arrayFilters: [{ 'r._id': oid(rule._id) }], new: true, projection: { rules: 1 } }
  ).lean();
  const cursor = (doc?.rules ?? []).find((r) => String(r._id) === String(rule._id))?.cursor ?? 1;
  return people[(Number(cursor) - 1) % people.length];
}

export type AutoAssignment = { assigneeId: string; ruleId: string; ruleName: string; teamId: string; method: AssignmentMethod };

/**
 * Choose who a lead goes to: the first enabled matching rule with someone available. `accept` can turn a
 * person down (a creator with a limited CRM scope only takes people within it); the next rule is tried.
 */
export async function chooseAssignee(ws: Ws, lead: LeadFacts, accept?: (userId: string) => boolean): Promise<AutoAssignment | null> {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const doc = await CrmLeadAssignment.findOne({ taskflowOrganizationId: orgOid }).lean();
  for (const rule of (doc?.rules ?? []) as Array<Record<string, any>>) {
    if (rule.enabled === false || !ruleMatches(rule.match ?? {}, lead)) continue;
    let people = await eligibleMembers(orgOid, String(rule.teamId));
    if (accept) people = people.filter(accept);
    if (!people.length) continue;
    const assigneeId = await pickPerson(orgOid, { _id: rule._id, method: rule.method }, people);
    return { assigneeId, ruleId: String(rule._id), ruleName: rule.name, teamId: String(rule.teamId), method: rule.method };
  }
  return null;
}

/** The entry kept in `lead.assignmentLog` for an automatic assignment. */
export function assignmentLogEntry(a: AutoAssignment, actorId?: string) {
  return {
    at: new Date(),
    assigneeId: oid(a.assigneeId),
    ruleId: oid(a.ruleId),
    ruleName: a.ruleName,
    teamId: oid(a.teamId),
    method: a.method,
    ...(actorId && isId(actorId) ? { byId: oid(actorId) } : {}),
  };
}

/** Tell the person a lead was given to them by a rule (not when they gave it to themselves). */
export async function notifyAutoAssignment(lead: { _id: unknown; title?: string }, a: AutoAssignment, actorId?: string) {
  if (a.assigneeId === actorId) return;
  await notifyUser({
    userId: a.assigneeId,
    eventKey: 'task_assigned',
    title: 'New lead assigned to you',
    body: `${lead.title ?? 'A lead'} (rule: ${a.ruleName})`,
    link: `/crm/leads/${String(lead._id)}`,
    metadata: { leadId: String(lead._id) },
  }).catch(() => undefined);
}

/** Save an automatic assignment on a lead that is still unassigned, log it, and tell the person. */
export async function applyAutoAssignment(leadId: unknown, a: AutoAssignment, actorId?: string): Promise<boolean> {
  const res = await CrmLead.updateOne(
    { _id: leadId, assigneeId: null },
    { $set: { assigneeId: oid(a.assigneeId) }, $push: { assignmentLog: assignmentLogEntry(a, actorId) } }
  );
  if (!res.modifiedCount) return false;
  const lead = await CrmLead.findById(leadId).select('title').lean();
  await notifyAutoAssignment({ _id: leadId, title: lead?.title }, a, actorId);
  return true;
}

/** Run the rules over open leads that have no assignee. Returns how many were assigned. */
export async function assignUnassignedLeads(ws: Ws, actorId: string): Promise<{ assigned: number; unmatched: number }> {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const leads = await CrmLead.find({ taskflowOrganizationId: orgOid, assigneeId: null, status: { $in: OPEN_LEAD_STATUSES } })
    .select('source serviceInterest country countryCode industry industryCode companySize territoryId')
    .sort({ createdAt: 1 })
    .limit(500)
    .lean();
  let assigned = 0;
  for (const lead of leads) {
    const a = await chooseAssignee(String(orgOid), lead);
    if (a && (await applyAutoAssignment(lead._id, a, actorId))) assigned++;
  }
  return { assigned, unmatched: leads.length - assigned };
}
