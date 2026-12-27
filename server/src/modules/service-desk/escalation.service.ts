/**
 * Support levels and escalation (AUT-45).
 *
 * - Levels (e.g. L1 → L2 → L3) and the teams behind each are configured in Service settings.
 * - An agent can escalate a ticket by hand to any level, with a reason.
 * - A ticket escalates automatically one level when an SLA due time is within the level's window.
 *   Each SLA clock (first response, resolution, for one due time) escalates a ticket at most once,
 *   so a fresh level is not skipped straight past; a new due time (priority change) can escalate again.
 * - A defect escalates to a project issue linked to the ticket.
 * Every step is appended to `ticket.escalations`, which is never edited.
 */
import { CmdbCi } from '../assets/cmdb/cmdb.models';
import { Asset } from '../assets/models/asset.model';
import mongoose from 'mongoose';
import { ServiceTicket, type IServiceTicketEscalation } from './models/serviceTicket.model';
import { ServiceSettings, getServiceSettings, type SupportLevel } from './desk.service';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { Issue } from '../issues/issue.model';
import { Project } from '../projects/project.model';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { noteTicketChange } from './autopilot/autopilot.outcome';
import { emitWorkspaceEvent } from '../webhooks/workspaceEvents';

type Ws = string | null | undefined;
type Oid = mongoose.Types.ObjectId;
type Actor = { id?: string; name?: string };
const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));
const isId = (v: unknown) => typeof v === 'string' && mongoose.Types.ObjectId.isValid(v) && /^[a-f0-9]{24}$/i.test(v);
const OPEN = { $nin: ['resolved', 'closed'] };

/** Where a ticket sits among the levels. A ticket with no level, or one whose level was removed, counts as the first. */
export function levelIndex(levels: SupportLevel[], key?: string | null): number {
  const i = levels.findIndex((l) => l.key === key);
  return i >= 0 ? i : 0;
}

/** Workspace teams for the Support levels picker (id + name only). */
export async function listSupportTeams(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const rows = await ResourceTeam.find({ taskflowOrganizationId: orgOid }).select('name color memberIds leadId').sort({ name: 1 }).lean();
  return rows.map((t) => ({ _id: String(t._id), name: t.name, color: t.color, memberCount: (t.memberIds ?? []).length }));
}

/** People in a level's teams, and the teams' leads. */
async function levelPeople(orgOid: Oid, level: SupportLevel) {
  if (!level.teamIds.length) return { members: [] as string[], leads: [] as string[] };
  const teams = await ResourceTeam.find({ _id: { $in: level.teamIds.map(oid) }, taskflowOrganizationId: orgOid }).select('memberIds leadId').lean();
  const members = [...new Set(teams.flatMap((t) => (t.memberIds ?? []).map(String)))];
  const leads = [...new Set(teams.map((t) => (t.leadId ? String(t.leadId) : '')).filter(Boolean))];
  return { members, leads };
}

/** The level member with the fewest open tickets (ties: first listed). */
async function pickLevelAgent(orgOid: Oid, members: string[]): Promise<string | null> {
  if (!members.length) return null;
  const counts = await ServiceTicket.aggregate<{ _id: Oid; n: number }>([
    { $match: { taskflowOrganizationId: orgOid, assigneeId: { $in: members.map(oid) }, status: OPEN } },
    { $group: { _id: '$assigneeId', n: { $sum: 1 } } },
  ]);
  const n = (id: string) => counts.find((c) => String(c._id) === id)?.n ?? 0;
  return [...members].sort((a, b) => n(a) - n(b))[0];
}

type Move = {
  ticketId: string;
  orgOid: Oid;
  levels: SupportLevel[];
  to: SupportLevel;
  kind: 'manual' | 'auto';
  reason: string;
  actor?: Actor;
  assigneeId?: string | null;
  trigger?: 'sla_response' | 'sla_resolution';
  dueAt?: Date;
};

/**
 * Move a ticket to a level and record it. Returns false when the ticket changed underneath us (another
 * escalation won the race, or the auto trigger was already used), so nothing is written twice.
 */
async function moveToLevel(m: Move): Promise<boolean> {
  const t = await ServiceTicket.findOne({ _id: m.ticketId, taskflowOrganizationId: m.orgOid }).select('subject supportLevel assigneeId status').lean();
  if (!t) throw new ApiError(404, 'Ticket not found');
  const from = m.levels[levelIndex(m.levels, t.supportLevel)];
  const { members, leads } = await levelPeople(m.orgOid, m.to);
  let assignee: string | null;
  if (m.assigneeId) assignee = m.assigneeId;
  else assignee = (await pickLevelAgent(m.orgOid, members)) ?? (t.assigneeId ? String(t.assigneeId) : null);

  const entry: IServiceTicketEscalation = {
    kind: m.kind,
    fromLevel: t.supportLevel ?? from?.key,
    toLevel: m.to.key,
    reason: m.reason,
    at: new Date(),
    ...(m.trigger ? { trigger: m.trigger, dueAt: m.dueAt } : {}),
    ...(t.assigneeId ? { fromAssigneeId: t.assigneeId as Oid } : {}),
    ...(assignee ? { toAssigneeId: oid(assignee) } : {}),
    ...(m.actor?.id && isId(m.actor.id) ? { byId: oid(m.actor.id) } : {}),
    byName: m.actor?.name ?? (m.kind === 'auto' ? 'Automatic escalation' : undefined),
  };
  // Only move if the ticket is still where we read it, and (auto) the trigger hasn't fired yet.
  const filter: Record<string, unknown> = { _id: t._id, status: OPEN };
  filter.supportLevel = t.supportLevel ?? { $exists: false };
  if (m.trigger) filter.escalations = { $not: { $elemMatch: { trigger: m.trigger, dueAt: m.dueAt } } };
  const $set: Record<string, unknown> = { supportLevel: m.to.key };
  if (assignee) $set.assigneeId = oid(assignee);
  const res = await ServiceTicket.updateOne(filter, {
    $set,
    $push: {
      escalations: entry,
      comments: {
        authorName: entry.byName ?? 'System',
        body: `Escalated ${from && from.key !== m.to.key ? `from ${from.name} ` : ''}to ${m.to.name}: ${m.reason}`,
        internal: true,
        createdAt: entry.at,
      },
    },
  });
  if (!res.modifiedCount) return false;

  const audience = new Set<string>([...leads, ...(assignee ? [assignee] : [])]);
  if (m.actor?.id) audience.delete(m.actor.id);
  await Promise.all(
    [...audience].map((userId) =>
      notifyUser({
        userId,
        eventKey: 'system_alert',
        title: `Escalated to ${m.to.name}: ${t.subject}`,
        body: m.reason,
        link: `/service/tickets?ticket=${t._id}`,
        metadata: { ticketId: String(t._id) },
      }).catch(() => undefined)
    )
  );
  emitWorkspaceEvent(String(m.orgOid), 'ticket.updated', { ticketId: String(t._id), changes: ['supportLevel'], supportLevel: m.to.key });
  return true;
}

/** Escalate (or hand back) a ticket by hand. Default target: the next level up. */
export async function escalateTicket(ws: Ws, ticketId: string, input: { toLevel?: unknown; reason?: unknown; assigneeId?: unknown }, actor: Actor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!isId(ticketId)) throw new ApiError(404, 'Ticket not found');
  const { escalation } = await getServiceSettings(String(orgOid));
  const levels = escalation.levels;
  if (!levels.length) throw new ApiError(409, 'Support levels are not set up. Add them in Service settings first.');
  const t = await ServiceTicket.findOne({ _id: ticketId, taskflowOrganizationId: orgOid }).select('supportLevel status').lean();
  if (!t) throw new ApiError(404, 'Ticket not found');
  if (t.status === 'resolved' || t.status === 'closed') throw new ApiError(409, `A ${t.status} ticket cannot be escalated`);
  const reason = String(input.reason ?? '').trim().slice(0, 2000);
  if (!reason) throw new ApiError(400, 'Say why the ticket is being escalated');
  const current = levelIndex(levels, t.supportLevel);
  let to: SupportLevel | undefined;
  if (input.toLevel) {
    to = levels.find((l) => l.key === String(input.toLevel));
    if (!to) throw new ApiError(400, 'Unknown support level');
  } else {
    to = levels[current + 1];
    if (!to) throw new ApiError(409, `${levels[current].name} is the highest support level`);
  }
  if (to.key === t.supportLevel) throw new ApiError(409, `The ticket is already at ${to.name}`);
  let assigneeId: string | null = null;
  if (input.assigneeId) {
    if (!isId(input.assigneeId)) throw new ApiError(400, 'Unknown assignee');
    assigneeId = String(input.assigneeId);
  }
  const moved = await moveToLevel({ ticketId, orgOid, levels, to, kind: 'manual', reason, actor, assigneeId });
  if (!moved) throw new ApiError(409, 'The ticket changed while you were escalating it. Reload and try again.');
  await noteTicketChange(ticketId, { level: to.key }).catch((err) => console.error('[support autopilot] outcome', err));
  return ServiceTicket.findById(ticketId).lean();
}

/**
 * Background job: escalate open tickets one level when an SLA due time is inside the current level's
 * window. Returns how many tickets moved.
 */
export async function autoEscalate(now = new Date()): Promise<number> {
  const settingsRows = await ServiceSettings.find({ 'escalation.levels': { $elemMatch: { autoBeforeBreachMinutes: { $gte: 0 } } } })
    .select('taskflowOrganizationId')
    .lean();
  let moved = 0;
  for (const row of settingsRows) {
    const orgOid = row.taskflowOrganizationId as Oid;
    const { escalation } = await getServiceSettings(String(orgOid));
    const levels = escalation.levels;
    for (let i = 0; i < levels.length - 1; i++) {
      const level = levels[i];
      if (level.autoBeforeBreachMinutes == null) continue;
      const horizon = new Date(now.getTime() + level.autoBeforeBreachMinutes * 60_000);
      // The first level also holds tickets with no level or a level that no longer exists.
      const atLevel = i === 0 ? { supportLevel: { $nin: levels.slice(1).map((l) => l.key) } } : { supportLevel: level.key };
      const tickets = await ServiceTicket.find({
        taskflowOrganizationId: orgOid,
        status: OPEN,
        ...atLevel,
        $or: [{ firstRespondedAt: null, firstResponseDueAt: { $lte: horizon } }, { resolutionDueAt: { $lte: horizon } }],
      })
        .select('supportLevel firstRespondedAt firstResponseDueAt resolutionDueAt escalations.trigger escalations.dueAt')
        .limit(500)
        .lean();
      for (const t of tickets) {
        const clocks: Array<{ trigger: 'sla_response' | 'sla_resolution'; due?: Date | null; label: string }> = [
          { trigger: 'sla_response', due: t.firstRespondedAt ? null : t.firstResponseDueAt, label: 'first response' },
          { trigger: 'sla_resolution', due: t.resolutionDueAt, label: 'resolution' },
        ];
        const used = (t.escalations ?? []).map((e) => `${e.trigger}:${e.dueAt ? new Date(e.dueAt).getTime() : ''}`);
        const clock = clocks.find((c) => c.due && new Date(c.due) <= horizon && !used.includes(`${c.trigger}:${new Date(c.due).getTime()}`));
        if (!clock?.due) continue;
        const due = new Date(clock.due);
        const reason = due <= now
          ? `The ${clock.label} SLA was breached at ${due.toISOString()}`
          : `The ${clock.label} SLA is due at ${due.toISOString()}, within ${level.autoBeforeBreachMinutes} minutes`;
        const ok = await moveToLevel({ ticketId: String(t._id), orgOid, levels, to: levels[i + 1], kind: 'auto', reason, trigger: clock.trigger, dueAt: due }).catch((err) => {
          console.error('[escalation] auto escalation failed', err);
          return false;
        });
        if (ok) moved++;
      }
    }
  }
  return moved;
}

const PRIORITY_NAMES: Record<string, string[]> = {
  urgent: ['urgent', 'critical', 'highest', 'blocker'],
  high: ['high'],
  medium: ['medium', 'normal'],
  low: ['low', 'lowest', 'minor'],
};

/**
 * Escalate a defect to the project: a new issue (Bug by default) or an existing issue of the project,
 * linked both ways and recorded in the escalation history. Project permission checks happen in the route.
 */
export async function escalateDefect(
  ws: Ws,
  ticketId: string,
  input: { projectId?: unknown; issueKey?: unknown; title?: unknown; description?: unknown; type?: unknown; reason?: unknown },
  actor: Actor & { id: string }
) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  if (!isId(ticketId)) throw new ApiError(404, 'Ticket not found');
  const t = await ServiceTicket.findOne({ _id: ticketId, taskflowOrganizationId: orgOid });
  if (!t) throw new ApiError(404, 'Ticket not found');
  if (t.linkedIssueId) {
    const existing = await Issue.findById(t.linkedIssueId).select('key').lean();
    throw new ApiError(409, `This ticket is already linked to ${existing?.key ?? 'a project issue'}`);
  }
  const projectId = String(input.projectId ?? t.projectId ?? '');
  if (!isId(projectId)) throw new ApiError(400, 'Choose the project the defect belongs to');
  const project = await Project.findOne({ _id: projectId, taskflowOrganizationId: orgOid }).select('key issueTypes priorities').lean();
  if (!project) throw new ApiError(404, 'Project not found');

  let issue: { _id: unknown; key?: string };
  const issueKey = String(input.issueKey ?? '').trim().toUpperCase();
  if (issueKey) {
    const found = await Issue.findOne({ key: issueKey, project: project._id }).select('_id key linkedServiceTicketId').lean();
    if (!found) throw new ApiError(400, `${issueKey} is not an issue in this project`);
    issue = found;
  } else {
    const types = (project.issueTypes ?? []).map((x) => x.name);
    const wanted = String(input.type ?? 'Bug').trim();
    const type = !types.length ? wanted : types.find((n) => n.toLowerCase() === wanted.toLowerCase()) ?? types.find((n) => n.toLowerCase() === 'bug');
    if (!type) throw new ApiError(400, `The project has no "${wanted}" issue type`);
    const prios = (project.priorities ?? []).map((x) => x.name);
    const priority = prios.length
      ? prios.find((n) => (PRIORITY_NAMES[t.priority] ?? []).includes(n.toLowerCase()))
      : t.priority.charAt(0).toUpperCase() + t.priority.slice(1);
    const title = String(input.title ?? '').trim().slice(0, 300) || t.subject;
    // The affected items travel with the defect, so the developer knows which server or device it is on (AUT-208).
    const [cis, devices] = await Promise.all([
      t.affectedCiIds?.length ? CmdbCi.find({ _id: { $in: t.affectedCiIds } }).select('ciKey name').lean() : [],
      t.affectedAssetIds?.length ? Asset.find({ _id: { $in: t.affectedAssetIds } }).select('assetTag name').lean() : [],
    ]);
    const items = [...cis.map((c) => `${c.ciKey} ${c.name}`), ...devices.map((a) => `${a.assetTag} ${a.name}`)];
    const description = String(input.description ?? '').trim() || `Escalated from service ticket "${t.subject}".${items.length ? `\nAffected items: ${items.join(', ')}.` : ''}\n\n${t.description ?? ''}`;
    const { create } = await import('../issues/issues.service');
    issue = (await create({ project: projectId, title, type, ...(priority ? { priority } : {}), description: description.slice(0, 20_000) } as never, actor.id)) as { _id: unknown; key?: string };
  }

  // An issue can collect several tickets; it keeps pointing at the first one that reported it.
  await Issue.updateOne({ _id: issue._id, linkedServiceTicketId: null }, { $set: { linkedServiceTicketId: t._id } });
  const reason = String(input.reason ?? '').trim().slice(0, 2000) || 'Defect raised to the project team';
  const at = new Date();
  t.linkedIssueId = issue._id as Oid;
  if (!t.projectId) t.projectId = project._id as Oid;
  if (!t.workClassification) t.workClassification = 'fix';
  t.escalations.push({
    kind: 'defect',
    fromLevel: t.supportLevel,
    reason,
    issueId: issue._id as Oid,
    issueKey: issue.key,
    ...(isId(actor.id) ? { byId: oid(actor.id) } : {}),
    byName: actor.name,
    at,
  });
  t.comments.push({ authorName: actor.name ?? 'System', body: `Escalated as a defect to ${issue.key ?? 'a project issue'}: ${reason}`, internal: true, createdAt: at });
  await t.save();
  await noteTicketChange(ticketId, { project: String(t.projectId) }).catch((err) => console.error('[support autopilot] outcome', err));
  emitWorkspaceEvent(String(orgOid), 'ticket.updated', { ticketId, changes: ['linkedIssueId'], issueKey: issue.key });
  return { ticketId, issueId: String(issue._id), issueKey: issue.key };
}
