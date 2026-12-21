/**
 * Meeting notes to work (AUT-108). The AI reads the notes once and proposes; the person ticks what should exist.
 * Everything is then created through the REST API with their own sign-in, so the usual permission checks apply.
 */
import { PROJECT_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { ApiError } from '../../../utils/ApiError';
import { getProjectPermissionsForUser } from '../../../middleware/requireProjectPermission';
import { logAudit } from '../../auditLogs/logAudit';
import { CustomerProjectMapping } from '../../customer-portal/customer-project-mapping/customerProjectMapping.model';
import { CrmDeal } from '../../crm/models/crmDeal.model';
import { makeActor, canEditRole } from '../../docs/docs.access';
import { listSpaces } from '../../docs/docSpaces.service';
import { wallClock } from '../../hrms/punchTime';
import { Issue } from '../../issues/issue.model';
import { GraphAccess, visibleSummaries } from '../../links/links.service';
import { AtriumApi, AtriumApiError } from '../../mcp/mcp.api';
import { Project } from '../../projects/project.model';
import { ProjectMember } from '../../projects/projectMember.model';
import { getClosedStatusNamesFromStatuses } from '../../projects/statusClassification';
import { Sprint } from '../../sprints/sprint.model';
import { companyZone } from '../../users/exceptions.service';
import { findSimilarIssues, tokens } from '../ai.service';
import { assertAi, recordOutcome } from '../layer/ai.layer';
import { MAX_NOTES, cleanNotes, dayOrNull, extractMeeting, type RawItem } from './meetings.extract';
import { MeetingNotes, type IMeeting, type MeetingItem } from './meetings.models';
import { matchPerson, type Person } from './meetings.people';

export interface Writer {
  id: string;
  name: string;
  permissions: string[];
  orgId: string;
  authorization: string;
}
const KEEP_DAYS = 30;
/** A create step cut off by a restart may be tried again after this long. */
const STALE_MS = 2 * 60_000;
/** From here a similar open issue counts as "probably the same". */
const SAME = 0.45;
const P = PROJECT_PERMISSIONS;
const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const CONTEXTS = ['project', 'issue', 'deal', 'account', 'space'] as const;

type ProjectRow = { _id: string; key: string; name: string };
const apiOf = (w: Writer) => new AtriumApi(w.authorization, w.orgId);
const accessOf = (w: Writer) => GraphAccess.for(w.orgId, { userId: w.id, permissions: w.permissions });
const actorOf = (w: Writer) => ({ userId: w.id, permissions: w.permissions, orgId: w.orgId });
const mine = (w: Writer) => ({ taskflowOrganizationId: w.orgId, userId: w.id });
const isId = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v);

async function myProjects(api: AtriumApi): Promise<ProjectRow[]> {
  const out: ProjectRow[] = [];
  for (let page = 1; page <= 20; page++) {
    const res = await api.get<{ data: ProjectRow[]; totalPages: number }>('/projects', { page, limit: 100 });
    out.push(...res.data.map((p) => ({ _id: String(p._id), key: p.key, name: p.name })));
    if (page >= res.totalPages) break;
  }
  return out;
}
/** A list the person may have no right to; then it is simply empty. */
async function listOrNone<R>(api: AtriumApi, path: string): Promise<R[]> {
  try {
    const d = await api.get<R[] | { data?: R[] }>(path);
    return Array.isArray(d) ? d : (d?.data ?? []);
  } catch (err) {
    if (err instanceof AtriumApiError) return [];
    throw err;
  }
}

async function membersOf(projectId: string): Promise<Person[]> {
  const rows = await ProjectMember.find({ project: projectId }).populate('user', 'name enabled').lean();
  return rows
    .map((r) => r.user as unknown as { _id: unknown; name?: string; enabled?: boolean } | null)
    .filter((u) => u && u.enabled !== false)
    .map((u) => ({ id: String(u!._id), name: u!.name ?? '' }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** What the review screen needs to edit an item in one project, and what this person may create there. */
export async function projectOptions(w: Writer, projectId: string) {
  const project = isId(projectId) ? await Project.findOne({ _id: projectId, taskflowOrganizationId: w.orgId }).select('name key lead issueTypes priorities').populate('lead', 'name').lean() : null;
  const held = project ? await getProjectPermissionsForUser(projectId, w.id, w.permissions, w.orgId) : [];
  if (!project || !held.length) throw new ApiError(404, 'Project not found');
  const reads = held.includes(P.ISSUE.ISSUE.READ);
  const [members, sprints, portal] = await Promise.all([
    reads ? membersOf(projectId) : [],
    held.includes(P.SPRINT.SPRINT.READ) ? Sprint.find({ project: projectId, status: { $in: ['active', 'planned'] } }).select('name status startDate').sort({ status: 1, startDate: 1 }).lean() : [],
    CustomerProjectMapping.exists({ projectId, status: 'active' }),
  ]);
  return {
    id: projectId,
    key: project.key,
    name: project.name,
    lead: (project.lead as unknown as { name?: string } | null)?.name ?? null,
    types: ((project.issueTypes ?? []) as Array<{ name: string }>).map((t) => t.name),
    priorities: ((project.priorities ?? []) as Array<{ name: string }>).map((p) => p.name),
    members,
    sprints: sprints.map((s) => ({ id: String(s._id), name: s.name, status: String(s.status) })),
    hasCustomer: Boolean(portal),
    can: { read: reads, issue: held.includes(P.ISSUE.ISSUE.CREATE), risk: held.includes(P.RISK.RISK.MANAGE), recap: held.includes(P.STATUS_REPORT.STATUS_REPORT.MANAGE) },
  };
}
export type ProjectOptions = Awaited<ReturnType<typeof projectOptions>>;

const spacesOf = async (w: Writer) =>
  (await listSpaces(makeActor(w.id, w.orgId, w.permissions))).map((s) => ({ id: s.id, key: s.key, name: s.name, canEdit: canEditRole(s.myRole), projectIds: s.projects.map((p) => p.id) }));

// ── From notes to proposals ──────────────────────────────────────────────

type Context = { type: (typeof CONTEXTS)[number]; id: string; title: string; link: string; projectId: string | null; accountId: string | null };

async function contextOf(w: Writer, raw: unknown, spaces: Awaited<ReturnType<typeof spacesOf>>, projects: ProjectRow[]): Promise<Context | null> {
  const c = raw as { type?: unknown; id?: unknown } | null | undefined;
  if (!c?.type) return null;
  const type = CONTEXTS.find((t) => t === c.type);
  const id = String(c.id ?? '');
  if (type === 'space') {
    const s = spaces.find((x) => x.id === id || x.key === id.toUpperCase());
    if (!s) throw new ApiError(404, 'Space not found');
    return { type, id: s.id, title: s.name, link: `/docs/${s.key}`, projectId: s.projectIds.find((p) => projects.some((x) => x._id === p)) ?? null, accountId: null };
  }
  if (!type || !isId(id)) throw new ApiError(400, 'Unknown record');
  const seen = (await visibleSummaries(accessOf(w), [{ type, id }])).get(`${type}:${id}`);
  if (!seen) throw new ApiError(404, 'Record not found');
  const base = { type, id, title: seen.title, link: seen.link, projectId: null as string | null, accountId: null as string | null };
  if (type === 'project') base.projectId = id;
  else if (type === 'issue') base.projectId = String((await Issue.findById(id).select('project').lean())?.project ?? '') || null;
  else if (type === 'deal') {
    const deal = await CrmDeal.findById(id).select('projectId accountId').lean();
    base.projectId = deal?.projectId ? String(deal.projectId) : null;
    base.accountId = deal?.accountId ? String(deal.accountId) : null;
  } else base.accountId = id;
  if (!base.projectId && base.accountId) {
    const linked = await Project.find({ taskflowOrganizationId: w.orgId, crmAccountId: base.accountId, _id: { $in: projects.map((p) => p._id) } }).select('_id').limit(2).lean();
    if (linked.length === 1) base.projectId = String(linked[0]._id);
  }
  // A project outside this person's reach is not mentioned at all.
  if (base.projectId && !projects.some((p) => p._id === base.projectId)) base.projectId = null;
  return base;
}

const pick = (wanted: string | null, from: string[]) => from.find((x) => x.toLowerCase() === wanted?.toLowerCase()) ?? null;
/** A word long enough to mean something appears in the notes. */
const named = (name: string, notes: ReadonlySet<string>) => [...tokens(name)].some((t) => t.length > 3 && notes.has(t));

export async function propose(w: Writer, body: { notes?: unknown; context?: unknown; date?: unknown }) {
  await assertAi(actorOf(w), 'meeting_notes');
  const notes = cleanNotes(body.notes);
  if (notes.length < 20) throw new ApiError(400, 'Paste the notes or the transcript of the meeting');
  if (notes.length > MAX_NOTES) throw new ApiError(400, `The notes are too long (${notes.length.toLocaleString('en')} characters). Keep them under ${MAX_NOTES.toLocaleString('en')}, for example by leaving out parts without decisions`);
  const api = apiOf(w);
  const [projects, spaces, people, deals, accounts, zone] = await Promise.all([
    myProjects(api),
    spacesOf(w),
    api.get<Array<{ _id: string; name: string }>>('/core/people').then((l) => l.map((p) => ({ id: p._id, name: p.name }))),
    listOrNone<{ _id: string; title: string; status?: string; accountId?: { _id?: string; name?: string } | string | null }>(api, '/crm/deals'),
    listOrNone<{ _id: string; name: string }>(api, '/crm/accounts'),
    companyZone(w.orgId),
  ]);
  const context = await contextOf(w, body.context, spaces, projects);
  const today = wallClock(new Date(), zone).ymd;

  // Only what the notes mention is told to the AI, not every project and customer.
  const inNotes = tokens(notes.replace(/[<>]/g, ' '));
  const longNotes = new Set(notes.toLowerCase().split(/[^\p{L}\p{N}]+/u));
  const mentioned = (name: string) => named(name, inNotes) || named(name, longNotes);
  const told = projects.filter((p) => p._id === context?.projectId || longNotes.has(p.key.toLowerCase()) || mentioned(p.name)).slice(0, 60);
  const accountName = (d: (typeof deals)[number]) => (typeof d.accountId === 'object' && d.accountId?.name) || '';
  const records = [
    ...deals
      .filter((d) => String(d._id) === context?.id || (d.status !== 'lost' && (mentioned(d.title) || mentioned(accountName(d)))))
      .map((d) => ({ type: 'deal' as const, id: String(d._id), title: d.title, name: `deal "${d.title}"${accountName(d) ? ` (${accountName(d)})` : ''}` })),
    ...accounts.filter((a) => String(a._id) === context?.accountId || mentioned(a.name)).map((a) => ({ type: 'account' as const, id: String(a._id), title: a.name, name: `account "${a.name}"` })),
  ]
    .slice(0, 60)
    .map((r, i) => ({ ...r, ref: `R${i + 1}` }));

  const found = await extractMeeting(actorOf(w), context && context.type !== 'space' ? [{ type: context.type, id: context.id }] : [], {
    notes, today, writer: w.name,
    about: context ? `${context.type} "${context.title}"` : null,
    projects: told,
    records: records.map(({ ref, name }) => ({ ref, name })),
  });
  const date = dayOrNull(body.date) ?? found.date ?? today;

  const options = new Map<string, Promise<ProjectOptions | null>>();
  const optionsFor = (id: string) => {
    if (!options.has(id)) options.set(id, projectOptions(w, id).catch(() => null));
    return options.get(id)!;
  };
  const attending = new Set(found.attendees.map((a) => matchPerson(a, people).person?.id).filter((x): x is string => Boolean(x)));
  const base = (kind: MeetingItem['kind'], title: string, detail: string): MeetingItem => ({
    kind, title, detail, quote: '', confidence: 'high', personText: '', personId: null, personChoices: [], dueDate: null, projectId: null, issueType: null, priority: null, sprintId: null,
    recordType: null, recordId: null, recordTitle: null, probability: null, impact: null, spaceId: null, duplicates: [], status: 'proposed', error: null, result: null,
  });

  const toItem = async (raw: RawItem): Promise<MeetingItem> => {
    const item = { ...base(raw.kind as MeetingItem['kind'], raw.title, raw.detail), quote: raw.quote, confidence: raw.confidence as MeetingItem['confidence'], personText: raw.owner, dueDate: raw.due };
    if (item.kind === 'follow_up') {
      const r = records.find((x) => x.ref === raw.record) ?? records.find((x) => x.id === context?.id) ?? records.find((x) => x.id === context?.accountId);
      if (r) Object.assign(item, { recordType: r.type, recordId: r.id, recordTitle: r.title });
      const who = matchPerson(raw.owner, people, [attending]);
      Object.assign(item, { personId: who.person?.id ?? null, personChoices: who.sure ? [] : who.choices });
      return item;
    }
    const wanted = raw.project?.toLowerCase();
    item.projectId = (wanted ? projects.find((p) => p.key.toLowerCase() === wanted) : undefined)?._id ?? context?.projectId ?? null;
    const o = item.projectId ? await optionsFor(item.projectId) : null;
    const members = o?.members ?? [];
    // Work goes to people on the project; without one, anyone here is still a useful hint.
    const who = matchPerson(raw.owner, members.length ? members : people, [attending]);
    Object.assign(item, { personId: who.person?.id ?? null, personChoices: who.sure ? [] : who.choices });
    if (item.kind === 'risk') Object.assign(item, { probability: raw.probability ?? 3, impact: raw.impact ?? 3 });
    if (item.kind === 'issue' && o) {
      item.issueType = pick(raw.type, o.types) ?? pick('Task', o.types) ?? o.types[0] ?? null;
      item.priority = pick(raw.priority, o.priorities);
      const s = raw.sprint?.toLowerCase();
      item.sprintId = (s === 'current' ? o.sprints.find((x) => x.status === 'active') : s === 'next' ? o.sprints.find((x) => x.status === 'planned') : s ? o.sprints.find((x) => x.name.toLowerCase() === s) : undefined)?.id ?? null;
      item.duplicates = await openDuplicates(o, `${item.title} ${item.detail}`, item.title);
    }
    return item;
  };
  const items = await Promise.all(found.items.map(toItem));

  const mainProject = context?.projectId ?? mostCommon(items.map((i) => i.projectId));
  const space = (context?.type === 'space' ? spaces.find((s) => s.id === context.id) : undefined) ?? spaces.find((s) => s.canEdit && mainProject && s.projectIds.includes(mainProject));
  items.push({ ...base('doc', `${found.title} (${date})`.slice(0, 200), found.summary), projectId: mainProject, spaceId: space?.id ?? null });
  if (found.kind === 'client' && found.recap) items.push({ ...base('recap', `Meeting recap: ${found.title}`.slice(0, 150), found.recap), projectId: mainProject });

  const doc = await MeetingNotes.create({
    ...mine(w), title: found.title, date, kind: found.kind, attendees: found.attendees, items, aiActivityId: found.activityId,
    context: context && { type: context.type, id: context.id, title: context.title, link: context.link },
    expiresAt: new Date(Date.now() + KEEP_DAYS * 86_400_000),
  });
  logAudit({ userId: w.id, action: 'ai.meeting.propose', resourceType: 'meeting_notes', resourceId: String(doc._id), meta: { items: items.length, characters: notes.length } });
  return getMeeting(w, String(doc._id));
}

async function openDuplicates(o: ProjectOptions, text: string, title: string) {
  if (!o.can.read) return [];
  const [byAll, byTitle, project] = await Promise.all([findSimilarIssues(o.id, text), findSimilarIssues(o.id, title), Project.findById(o.id).select('statuses').lean()]);
  const closed = new Set(getClosedStatusNamesFromStatuses(project?.statuses));
  const best = new Map<string, (typeof byAll)[number]>();
  for (const s of [...byAll, ...byTitle]) if (!closed.has(s.status) && (best.get(s._id)?.score ?? 0) < s.score) best.set(s._id, s);
  return [...best.values()].filter((s) => s.score >= SAME).sort((a, b) => b.score - a.score).slice(0, 3).map((s) => ({ id: s._id, key: s.key, title: s.title, status: s.status, score: s.score }));
}

function mostCommon(ids: Array<string | null>): string | null {
  const n = new Map<string, number>();
  for (const id of ids) if (id) n.set(id, (n.get(id) ?? 0) + 1);
  return [...n].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

// ── Review ───────────────────────────────────────────────────────────────

async function load(w: Writer, id: string): Promise<IMeeting> {
  const doc = isId(id) ? await MeetingNotes.findOne({ _id: id, ...mine(w) }).lean() : null;
  if (!doc) throw new ApiError(404, 'Meeting notes not found');
  return doc as unknown as IMeeting;
}

/** Why this person cannot create the item as it stands; null when they can. `access` = someone else has to do it. */
export function blockedBy(i: Pick<MeetingItem, 'kind' | 'recordId' | 'spaceId'>, project: ProjectOptions | null, canFollowUp: boolean, space: { canEdit: boolean } | undefined): { why: string; access: boolean } | null {
  const someone = (what: string) => ({ why: `Needs someone with access: you can't ${what}${project?.lead ? `. ${project.lead} leads the project` : ''}`, access: true });
  if (i.kind === 'follow_up') {
    if (!canFollowUp) return { why: "Needs someone with access: you can't add CRM follow-ups", access: true };
    return i.recordId ? null : { why: 'Choose the deal or account', access: false };
  }
  if (i.kind === 'doc') {
    if (!i.spaceId) return { why: 'Choose a space', access: false };
    return space?.canEdit ? null : { why: "Needs someone with access: you can't add pages to this space", access: true };
  }
  if (!project) return { why: 'Choose a project', access: false };
  if (i.kind === 'issue') return project.can.issue ? null : someone(`create issues in ${project.key}`);
  if (i.kind === 'recap') {
    if (!project.can.recap) return someone(`send reports to the customer of ${project.key}`);
    return project.hasCustomer ? null : { why: `${project.key} has no customer in the portal`, access: false };
  }
  return project.can.risk ? null : someone(`change the risk register of ${project.key}`);
}

export async function getMeeting(w: Writer, id: string) {
  const doc = await load(w, id);
  const projectIds = [...new Set(doc.items.map((i) => i.projectId).filter(isId))];
  const [projects, spaces, canFollowUp, detail] = await Promise.all([
    myProjects(apiOf(w)),
    spacesOf(w),
    accessOf(w).can('crm', [T.CRM.ACTIVITY.CREATE]),
    Promise.all(projectIds.map((p) => projectOptions(w, p).catch(() => null))),
  ]);
  const known = new Map(detail.filter((d): d is ProjectOptions => d !== null).map((d) => [d.id, d]));
  const stale = doc.updatedAt.getTime() < Date.now() - STALE_MS;
  return {
    id: String(doc._id), title: doc.title, date: doc.date, kind: doc.kind, context: doc.context ?? null, attendees: doc.attendees, createdAt: doc.createdAt,
    canFollowUp,
    items: doc.items.map(({ _id, ...i }) => {
      const cut = i.status === 'creating' && stale;
      return { id: String(_id), ...i, ...(cut ? { status: 'failed' as const, error: MAYBE } : {}), blocked: i.status === 'created' ? null : blockedBy(i, known.get(i.projectId ?? '') ?? null, canFollowUp, spaces.find((s) => s.id === i.spaceId)) };
    }),
    projects: projects.map((p) => ({ id: p._id, key: p.key, name: p.name })),
    projectDetails: [...known.values()],
    spaces,
  };
}

export async function listMeetings(w: Writer) {
  const rows = (await MeetingNotes.find(mine(w)).select('title date items.status createdAt').sort({ createdAt: -1 }).limit(30).lean()) as unknown as IMeeting[];
  return rows.map((r) => ({ id: String(r._id), title: r.title, date: r.date, proposed: r.items.length, created: r.items.filter((i) => i.status === 'created').length, createdAt: r.createdAt }));
}

export async function removeMeeting(w: Writer, id: string) {
  const doc = await load(w, id);
  await MeetingNotes.deleteOne({ _id: id, ...mine(w) });
  await recordOutcome(actorOf(w), doc.aiActivityId, 'dismissed');
}

// ── Creating what was ticked ─────────────────────────────────────────────

const MAYBE = 'This was interrupted and may have been created. Check before you try again';
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const paragraphs = (s: string) => s.split(/\n+/).map((l) => l.trim()).filter(Boolean).map((l) => `<p>${escape(l)}</p>`).join('');

const EDITABLE = {
  text: ['title', 'detail'],
  ids: ['personId', 'projectId', 'sprintId', 'recordId', 'spaceId'],
  words: ['issueType', 'priority'],
} as const;

/** The changes made while reviewing, checked field by field. */
function editsOf(raw: Record<string, unknown>): Partial<MeetingItem> {
  const out: Record<string, unknown> = {};
  for (const k of EDITABLE.text) if (typeof raw[k] === 'string') out[k] = String(raw[k]).trim().slice(0, k === 'title' ? 200 : 10_000);
  for (const k of EDITABLE.ids) {
    if (raw[k] === undefined) continue;
    if (raw[k] !== null && raw[k] !== '' && !isId(raw[k])) throw new ApiError(400, `${k} is not valid`);
    out[k] = raw[k] || null;
  }
  for (const k of EDITABLE.words) if (raw[k] !== undefined) out[k] = raw[k] ? String(raw[k]).slice(0, 60) : null;
  if (raw.recordType !== undefined) out.recordType = raw.recordType === 'deal' || raw.recordType === 'account' ? raw.recordType : null;
  if (raw.dueDate !== undefined) {
    out.dueDate = raw.dueDate ? dayOrNull(raw.dueDate) : null;
    if (raw.dueDate && !out.dueDate) throw new ApiError(400, 'The due date must be a date such as 2026-12-31');
  }
  for (const k of ['probability', 'impact'] as const) if (raw[k] !== undefined && raw[k] !== null) out[k] = Math.min(5, Math.max(1, Math.round(Number(raw[k])) || 3));
  if (out.title === '') throw new ApiError(400, 'Every item needs a title');
  return out as Partial<MeetingItem>;
}

const ORDER: Record<MeetingItem['kind'], number> = { issue: 0, follow_up: 1, decision: 2, risk: 3, doc: 4, recap: 5 };

/** Create the ticked items, each once. One that fails does not stop the others. */
export async function createItems(w: Writer, id: string, body: { items?: unknown }) {
  const doc = await load(w, id);
  const asked = Array.isArray(body.items) ? (body.items as Array<Record<string, unknown>>) : [];
  if (!asked.length) throw new ApiError(400, 'Tick what should be created');
  const work = asked
    .map((raw) => ({ edits: editsOf(raw), item: doc.items.find((i) => String(i._id) === String(raw.id)) }))
    .filter((x): x is { edits: Partial<MeetingItem>; item: MeetingItem } => Boolean(x.item));
  if (work.length !== asked.length) throw new ApiError(404, 'An item was not found. Reload the page');
  work.sort((a, b) => ORDER[a.item.kind] - ORDER[b.item.kind]);

  for (const { item, edits } of work) {
    const itemId = item._id;
    const free = { $elemMatch: { _id: itemId, status: { $in: ['proposed', 'failed'] } } };
    const claimed = await MeetingNotes.updateOne(
      { _id: id, ...mine(w), $or: [{ items: free }, { items: { $elemMatch: { _id: itemId, status: 'creating' } }, updatedAt: { $lt: new Date(Date.now() - STALE_MS) } }] },
      { $set: { ...Object.fromEntries(Object.entries(edits).map(([k, v]) => [`items.$[it].${k}`, v])), 'items.$[it].status': 'creating', 'items.$[it].error': null } },
      { arrayFilters: [{ 'it._id': itemId }] }
    );
    // Already created, or being created by a second click.
    if (!claimed.modifiedCount) continue;
    const outcome: Partial<MeetingItem> = {};
    try {
      outcome.result = await createOne(w, await load(w, id), { ...item, ...edits });
      outcome.status = 'created';
    } catch (err) {
      const known = err instanceof AtriumApiError || err instanceof ApiError;
      if (!known) console.error('[meeting notes] create failed', err);
      outcome.status = 'failed';
      outcome.error = !known ? MAYBE : err instanceof AtriumApiError && err.status === 403 ? `Needs someone with access: ${err.message}` : err.message;
    }
    await MeetingNotes.updateOne({ _id: id, ...mine(w) }, { $set: Object.fromEntries(Object.entries(outcome).map(([k, v]) => [`items.$[it].${k}`, v])) }, { arrayFilters: [{ 'it._id': itemId }] });
  }
  await refreshPage(w, id);
  const after = await load(w, id);
  const made = new Set(after.items.filter((i) => i.status === 'created').map((i) => String(i._id)));
  const used = work.filter((x) => made.has(String(x.item._id)));
  const changed = used.some(({ item, edits }) => Object.entries(edits).some(([k, v]) => (item[k as keyof MeetingItem] ?? null) !== (v ?? null)));
  if (used.length) await recordOutcome(actorOf(w), doc.aiActivityId, changed ? 'edited' : 'accepted');
  logAudit({ userId: w.id, action: 'ai.meeting.create', resourceType: 'meeting_notes', resourceId: id, meta: { created: after.items.filter((i) => i.status === 'created').map((i) => `${i.kind}:${i.result?.id}`) } });
  return getMeeting(w, id);
}

async function createOne(w: Writer, doc: IMeeting, i: MeetingItem): Promise<NonNullable<MeetingItem['result']>> {
  const api = apiOf(w);
  const from = `${doc.title}, ${doc.date}`;
  if (i.kind === 'follow_up') {
    if (!i.recordId || !i.recordType) throw new ApiError(400, 'Choose the deal or account');
    const record = (await visibleSummaries(accessOf(w), [{ type: i.recordType, id: i.recordId }])).get(`${i.recordType}:${i.recordId}`);
    if (!record) throw new ApiError(404, 'The deal or account was not found');
    if (i.personId && !(await api.get<Array<{ _id: string }>>('/core/people')).some((p) => p._id === i.personId)) throw new ApiError(400, 'Choose someone who works in this workspace');
    const made = await api.post<{ _id: string }>('/crm/activities', {
      type: 'follow_up', subject: i.title, body: [i.detail, `From the meeting ${from}`].filter(Boolean).join('\n\n'), dueAt: i.dueDate ?? undefined, assigneeId: i.personId ?? undefined, relatedType: i.recordType, relatedId: i.recordId,
    });
    return { id: String(made._id), label: `Follow-up on ${record.title}`, link: record.link };
  }
  if (i.kind === 'doc') {
    if (!i.spaceId) throw new ApiError(400, 'Choose a space');
    const content = pageHtml(doc, i);
    const page = await api.post<{ id: string; title: string; space: { key: string } | null }>('/docs/pages', { spaceId: i.spaceId, title: i.title, content, labels: ['meeting-notes'], status: 'published', ...pageLinks(doc, i) });
    await MeetingNotes.updateOne({ _id: doc._id, ...mine(w) }, { $set: { pageContent: content } });
    return { id: page.id, label: page.title, link: `/docs/${page.space?.key}/pages/${page.id}` };
  }
  if (!i.projectId) throw new ApiError(400, 'Choose a project');
  const base = `/projects/${i.projectId}/governance`;
  if (i.personId && i.kind !== 'recap' && i.kind !== 'decision' && !(await membersOf(i.projectId)).some((m) => m.id === i.personId)) throw new ApiError(400, 'The person is not on this project. Choose someone who is');
  if (i.kind === 'issue') {
    const made = await api.post<{ _id: string; key?: string }>('/issues', {
      project: i.projectId, title: i.title, type: i.issueType ?? undefined, priority: i.priority ?? undefined, assignee: i.personId ?? undefined, dueDate: i.dueDate ?? undefined, sprint: i.sprintId ?? undefined,
      description: `${paragraphs(i.detail)}${i.quote ? `<blockquote>${paragraphs(i.quote)}</blockquote>` : ''}<p>From the meeting ${escape(from)}</p>`,
    });
    const ctx = doc.context;
    // Traceability only: the issue exists either way.
    if (ctx && ['deal', 'account', 'issue'].includes(ctx.type)) await api.post('/links', { from: { type: 'issue', id: made._id }, to: { type: ctx.type, id: ctx.id }, relation: 'from meeting' }).catch(() => undefined);
    return { id: String(made._id), label: made.key ?? i.title, link: `/projects/${i.projectId}/issues/${encodeURIComponent(made.key ?? made._id)}` };
  }
  if (i.kind === 'decision') {
    const made = await api.post<{ _id: string }>(`${base}/decisions`, { title: i.title, detail: i.detail, decidedOn: doc.date, decidedBy: i.personText, source: from });
    return { id: String(made._id), label: 'Decision', link: `/projects/${i.projectId}/governance?tab=decisions` };
  }
  if (i.kind === 'risk') {
    const made = await api.post<{ _id: string }>(`${base}/risks`, { title: i.title, description: [i.detail, `From the meeting ${from}`].filter(Boolean).join('\n\n'), probability: i.probability, impact: i.impact, ownerId: i.personId ?? undefined, reviewDate: i.dueDate ?? undefined });
    return { id: String(made._id), label: 'Risk', link: `/projects/${i.projectId}/governance` };
  }
  const sent = await api.post<{ _id: string; emailed: number }>(`${base}/status-reports`, { kind: 'recap', title: i.title, periodStart: doc.date, periodEnd: doc.date, summary: i.detail, metrics: {}, shareWithCustomer: true, publish: true, emailCustomer: true });
  return { id: String(sent._id), label: sent.emailed ? `Recap sent to ${sent.emailed} portal user${sent.emailed === 1 ? '' : 's'}` : 'Recap in the portal; nobody was emailed, the customer has no active portal users', link: `/projects/${i.projectId}/governance?report=${sent._id}` };
}

const createdItems = (doc: IMeeting, kind: MeetingItem['kind']) => doc.items.filter((x) => x.kind === kind && x.status === 'created' && x.result);

function pageLinks(doc: IMeeting, page: MeetingItem) {
  const issues = createdItems(doc, 'issue');
  return { issueIds: issues.map((x) => x.result!.id), projectIds: [...new Set([page.projectId, ...issues.map((x) => x.projectId)].filter(isId))] };
}

/** Summary, who was there, and a link to everything that came out of the meeting. */
export function pageHtml(doc: IMeeting, page: MeetingItem): string {
  const list = (title: string, kind: MeetingItem['kind'], label: boolean) => {
    const rows = createdItems(doc, kind).map((x) => {
      const more = [x.personText, x.dueDate && kind !== 'decision' ? `due ${x.dueDate}` : ''].filter(Boolean).join(', ');
      return `<li><p><a href="${escape(x.result!.link)}">${escape(label ? x.result!.label : x.title)}</a>${label ? ` ${escape(x.title)}` : ''}${more ? ` (${escape(more)})` : ''}</p></li>`;
    });
    return rows.length ? `<h2>${title}</h2><ul>${rows.join('')}</ul>` : '';
  };
  return [
    `<p><strong>${escape(doc.date)}</strong>${doc.context && doc.context.type !== 'space' ? ` · <a href="${escape(doc.context.link)}">${escape(doc.context.title)}</a>` : ''}</p>`,
    doc.attendees.length ? `<h2>Attendees</h2><p>${escape(doc.attendees.join(', '))}</p>` : '',
    page.detail ? `<h2>Summary</h2>${paragraphs(page.detail)}` : '',
    list('Decisions', 'decision', false),
    list('Tasks', 'issue', true),
    list('Customer follow-ups', 'follow_up', false),
    list('Risks', 'risk', false),
  ].join('');
}

/** Bring the page up to date with everything created so far, unless someone has edited it since. */
async function refreshPage(w: Writer, id: string) {
  const api = apiOf(w);
  for (let tries = 0; tries < 3; tries++) {
    const doc = await load(w, id);
    const page = createdItems(doc, 'doc')[0];
    if (!page) return;
    const content = pageHtml(doc, page);
    if (content === doc.pageContent) return;
    try {
      const now = await api.get<{ content: string; version: number }>(`/docs/pages/${page.result!.id}`);
      if (now.content !== doc.pageContent) return;
      await api.patch(`/docs/pages/${page.result!.id}`, { content, baseVersion: now.version, ...pageLinks(doc, page) });
      await MeetingNotes.updateOne({ _id: id, ...mine(w) }, { $set: { pageContent: content } });
      return;
    } catch (err) {
      if (!(err instanceof AtriumApiError)) throw err;
      // Two runs at once: look again. Anything else (moved, locked, deleted) leaves the page as it is.
      if (err.status !== 409) return;
    }
  }
}

/** Deals and accounts to choose from for a follow-up. */
export async function searchRecords(w: Writer, q: string) {
  const { searchRecords: search } = await import('../../links/links.service');
  const access = accessOf(w);
  const found = await Promise.all((['deal', 'account'] as const).map((t) => search(access, t, q).catch(() => [])));
  return found.flat().map((r) => ({ type: r.type, id: r.id, title: r.title }));
}
