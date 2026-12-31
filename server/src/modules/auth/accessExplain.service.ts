/**
 * "Why can this person do this?" (AUT-98). Reads the sources that the permission checks themselves are worked out
 * from (`accessFor`, `projectAccessFor`) and puts names to them, so it can't disagree with what is enforced.
 */
import mongoose from 'mongoose';
import { projectAccessFor, seesAllProjects, hasProjectFullAccess, type ProjectAccess } from '../../middleware/requireProjectPermission';
import { ALL_PROJECT_PERMISSIONS, ALL_TASK_FLOW_PERMISSIONS, TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { permissionToDot, userHasPermission, type HeldPermissions, type PermissionSource } from '../../shared/constants/legacyPermissionMap';
import { permissionGroup, permissionLabel } from '../../shared/constants/permissionCatalog';
import { ApiError } from '../../utils/ApiError';
import { AuditLog } from '../auditLogs/auditLog.model';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { scopeLevel, type ScopeArea } from '../hrms/dataScope';
import { resolveProjectRef } from '../issues/issueKey';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { Project } from '../projects/project.model';
import { ProjectDesignation } from '../projects/projectDesignation.model';
import { currentExceptions, MIGRATED_REASON, sameException, type PermissionOverrides } from './permissionExceptions';
import { companyZone, lastDayOf } from '../users/exceptions.service';
import { accessFor, type PermissionSubject, overridesIn } from './accessProfile';
import { User } from './user.model';

type Viewer = { orgId?: string | null; userId: string; permissions: string[] };
type Query = Record<string, unknown>;
const P = TASK_FLOW_PERMISSIONS.PROJECT.PROJECT;
const LIST_ALL = TASK_FLOW_PERMISSIONS.TASKFLOW.PROJECT.LIST_ALL;
const PROJECT_CODES = new Set<string>(ALL_PROJECT_PERMISSIONS);
const KNOWN = new Set<string>([...ALL_TASK_FLOW_PERMISSIONS, ...ALL_PROJECT_PERMISSIONS]);

const named = (code: string) => ({ code, label: permissionLabel(code), group: permissionGroup(code) });

async function loadPerson(viewer: Viewer, rawId: unknown) {
  const orgId = requireWorkspaceId(viewer.orgId);
  const id = String(rawId ?? '');
  const user =
    mongoose.isValidObjectId(id) && (await OrganizationMember.exists({ organization: toOrgOid(orgId), user: id, status: 'active' }))
      ? await User.findOne({ _id: id, isServiceAccount: { $ne: true } }).select('name email role roleId permissionOverrides enabled').lean()
      : null;
  if (!user) throw new ApiError(404, 'User not found in this workspace');
  return { orgId, user };
}

/** The project, when the viewer can open it themselves: names of other projects are not for them to learn here. */
async function loadProject(viewer: Viewer, orgId: string, ref: unknown) {
  if (ref === undefined || ref === '') return null;
  const id = await resolveProjectRef(ref, orgId);
  const project = id ? await Project.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('name key lead').lean() : null;
  if (!project) throw new ApiError(404, 'Project not found');
  if (!seesAllProjects(viewer.permissions) && !(await projectAccessFor(String(project._id), viewer.userId, viewer.permissions)).member) throw new ApiError(404, 'Project not found');
  return project;
}

type Named = { who: string; at: Date };
/** Who last added each exception, from the audit log. Exceptions made before it was recorded have no name. */
async function exceptionAuthors(userId: string) {
  const logs = await AuditLog.find({ action: 'user.permissions.update', resourceType: 'user', resourceId: userId })
    .sort({ createdAt: -1 })
    .limit(200)
    .populate<{ user: { name?: string } | null }>('user', 'name')
    .lean();
  type Lists = { granted?: string[]; revoked?: string[] };
  return (list: 'granted' | 'revoked', code: string): Named | null => {
    const hit = logs.find((l) => {
      const meta = (l.meta ?? {}) as Lists & { previous?: Lists };
      return meta[list]?.includes(code) && !meta.previous?.[list]?.includes(code);
    });
    return hit?.user?.name ? { who: hit.user.name, at: hit.createdAt } : null;
  };
}

type Described = { kind: PermissionSource['kind']; label: string; because: Array<{ code: string; label: string }> };
const by = (a: Named | null) => (a ? ` by ${a.who} on ${a.at.toISOString().slice(0, 10)}` : '');

async function describer(orgId: string, user: { _id: unknown; permissionOverrides?: PermissionOverrides }, held: HeldPermissions, access: ProjectAccess | null, leads: boolean) {
  const logged = await exceptionAuthors(String(user._id));
  const exceptions = currentExceptions(await overridesIn(user as never, orgId));
  const zone = await companyZone(orgId);
  const granters = await User.find({ _id: { $in: exceptions.map((e) => e.grantedBy).filter(Boolean) } }).select('name').lean();
  /** Who made an exception: recorded on it since AUT-99, before that only in the audit log. */
  const author = (list: 'granted' | 'revoked', code: string): Named | null => {
    const e = exceptions.find((x) => sameException(x, { permission: code, effect: list === 'granted' ? 'grant' : 'revoke' }));
    const who = granters.find((g) => String(g._id) === String(e?.grantedBy))?.name;
    return who && e?.grantedAt ? { who, at: e.grantedAt } : logged(list, code);
  };
  const about = (list: 'granted' | 'revoked', code: string) => {
    const e = exceptions.find((x) => sameException(x, { permission: code, effect: list === 'granted' ? 'grant' : 'revoke' }));
    return `${by(author(list, code))}${e?.expiresAt ? `, until ${lastDayOf(e.expiresAt, zone)}` : ''}${e && e.reason !== MIGRATED_REASON ? `. Reason: ${e.reason}` : ''}`;
  };
  const designation = access?.member?.designationId ? await ProjectDesignation.findById(access.member.designationId).select('name').lean() : null;
  const since = access?.member?.createdAt ? `, member since ${access.member.createdAt.toISOString().slice(0, 10)}` : '';

  const one = (s: PermissionSource): string => {
    if (s.kind === 'exception') return `Exception granted${about('granted', s.id ?? '')}`;
    if (s.kind === 'designation') return `${designation ? `Project designation "${designation.name}"` : 'Project membership'}${leads ? ', project lead' : ''}${since}`;
    if (s.kind === 'project_full_access') return `Full access to every project: may create, see, change and delete projects${from([P.CREATE, P.READ, P.UPDATE, P.DELETE])}`;
    if (s.kind === 'see_all_projects') return `Sees all projects without being a member${from([LIST_ALL])}`;
    return s.label;
  };
  /** Where the workspace permissions behind a project-wide right come from. */
  const from = (codes: string[]) => {
    const labels = [...new Set(codes.flatMap((c) => sourcesOf(held, c).map(one)))];
    return labels.length ? ` (${labels.join('; ')})` : '';
  };
  const describe = (sources: PermissionSource[]): Described[] =>
    sources.map((s) => ({ kind: s.kind, label: one(s), because: (s.because ?? []).map((code) => ({ code, label: permissionLabel(code) })) }));
  return { describe, author, about };
}

/** Sources of a permission, including those that hold it through a wildcard such as `project.*`. */
function sourcesOf(held: HeldPermissions, code: string): PermissionSource[] {
  const direct = held.get(code) ?? [];
  const wild = [...held].filter(([c]) => c !== code && userHasPermission([c], code)).flatMap(([c, sources]) => sources.map((s) => ({ ...s, because: [c] })));
  return [...direct, ...wild.filter((w) => !direct.some((d) => d.kind === w.kind && d.id === w.id))];
}

const SCOPE_TEXT = { own: 'only their own', team: "their own and their team's", department: "their own, their team's and their department's", all: "everyone's" } as const;
function recordScope(permissions: string[], code: string): string | null {
  const area: ScopeArea | null = code.startsWith('taskflow.hr.') ? 'hr' : /^taskflow\.crm\.(lead|deal)\./.test(code) ? 'crm' : null;
  if (!area || code.includes('.scope.')) return null;
  const level = scopeLevel(permissions, area);
  const territory = area === 'crm' && level !== 'all' && userHasPermission(permissions, TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.SCOPE.TERRITORY);
  return `${area === 'hr' ? 'Employee records' : 'Leads and deals'} they reach: ${SCOPE_TEXT[level]}${territory ? ', and those in sales territories they own' : ''}.`;
}

/** GET /core/access/explain?userId&permission[&projectId] */
export async function explainAccess(viewer: Viewer, q: Query) {
  const { orgId, user } = await loadPerson(viewer, q.userId);
  const code = permissionToDot(String(q.permission ?? '').trim());
  if (!KNOWN.has(code)) throw new ApiError(400, 'Unknown permission');
  const project = await loadProject(viewer, orgId, q.projectId);

  const { held, revoked } = await accessFor(user as unknown as PermissionSubject, orgId);
  const permissions = [...held.keys()];
  const inProject = project && (PROJECT_CODES.has(code) || code === P.READ);
  const access = inProject ? await projectAccessFor(String(project._id), String(user._id), permissions, true) : null;
  const { describe, about } = await describer(orgId, user, held, access, Boolean(project && String(project.lead) === String(user._id)));

  let allowed: boolean;
  let sources: PermissionSource[];
  if (access && code === P.READ) {
    // Opening a project: anyone who is a member or sees all projects, whatever their designation holds.
    sources = [
      ...(access.full ? [{ kind: 'project_full_access', label: '' } as const] : seesAllProjects(permissions) ? [{ kind: 'see_all_projects', label: '' } as const] : []),
      ...(access.member ? [{ kind: 'designation', label: '' } as const] : []),
    ];
    allowed = sources.length > 0;
  } else if (access) {
    allowed = access.full || userHasPermission([...access.held.keys()], code);
    sources = sourcesOf(access.held, code);
  } else {
    allowed = userHasPermission(permissions, code);
    sources = sourcesOf(held, code);
  }

  const notes: string[] = [];
  const disabled = user.enabled === false;
  if (disabled) notes.push('This account is disabled, so they cannot sign in at all.');
  const taken = access ? undefined : [...revoked].find(([c]) => permissionToDot(c) === code);
  if (taken) {
    const would = describe(taken[1]).map((s) => s.label);
    notes.push(`Taken away from this person by an exception${about('revoked', taken[0])}.${would.length ? ` Without it, they would have it from: ${would.join('; ')}.` : ''}${allowed ? ' They still have it because another permission includes it.' : ''}`);
  }
  const needsProject = !project && PROJECT_CODES.has(code);
  if (needsProject) notes.push('This is decided per project. Choose a project to see whether they have it there.');
  else if (access && !allowed) notes.push(access.member ? 'They are a member of this project, but their designation does not include this.' : 'They are not a member of this project.');
  else if (!allowed && !taken) notes.push('None of their roles, access rules or exceptions include it.');
  const scope = allowed ? recordScope(permissions, code) : null;
  if (scope) notes.push(scope);

  return {
    user: { _id: String(user._id), name: user.name },
    permission: named(code),
    project: project ? { _id: String(project._id), key: project.key, name: project.name } : null,
    allowed: allowed && !disabled,
    needsProject,
    sources: describe(sources),
    notes,
  };
}

/** GET /core/access/profile?userId[&projectId]: everything they hold, in the workspace or in one project. */
export async function accessProfile(viewer: Viewer, q: Query) {
  const { orgId, user } = await loadPerson(viewer, q.userId);
  const project = await loadProject(viewer, orgId, q.projectId);
  const { held, revoked } = await accessFor(user as unknown as PermissionSubject, orgId);
  const permissions = [...held.keys()];
  const access = project ? await projectAccessFor(String(project._id), String(user._id), permissions, true) : null;
  const { describe, author } = await describer(orgId, user, held, access, Boolean(project && String(project.lead) === String(user._id)));
  const list = (from: HeldPermissions) =>
    [...from].map(([code, sources]) => ({ ...named(code), sources: describe(sources) })).sort((a, b) => a.group.localeCompare(b.group) || a.label.localeCompare(b.label));
  return {
    user: { _id: String(user._id), name: user.name, email: user.email, enabled: user.enabled !== false },
    project: project ? { _id: String(project._id), key: project.key, name: project.name, member: Boolean(access!.member), fullAccess: hasProjectFullAccess(permissions) } : null,
    permissions: list(access ? access.held : held),
    revoked: access ? [] : [...revoked].map(([code, sources]) => ({ ...named(permissionToDot(code)), by: author('revoked', code)?.who ?? null, stillHeld: userHasPermission(permissions, code), sources: describe(sources) })),
  };
}
