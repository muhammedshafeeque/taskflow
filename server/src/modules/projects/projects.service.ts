import { assertNewWorkAllowed } from '../crm/accounts/workPause';
import { endProjectBookings } from '../resources/projectBookings';
import { emitWorkspaceEvent } from '../webhooks/workspaceEvents';
import { notifyProjectMembers, notifyUsers } from '../notifications/domainNotify';
import mongoose from 'mongoose';
import { Project } from './project.model';
import {
  isPromoteToEnvironment,
} from './environmentHierarchy';
import { ProjectMember } from './projectMember.model';
import { Issue } from '../issues/issue.model';
import * as issueNotification from '../issues/issueNotification.service';
import * as issueHistoryService from '../issues/issueHistory.service';
import { User } from '../auth/user.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { ApiError } from '../../utils/ApiError';
import { escapeRegex } from '../../utils/safeUrl';
import { isClosedStatus } from './statusClassification';
import * as releaseNotificationService from './releaseNotification.service';
import type { IProjectReleaseRule } from './project.model';
import * as projectTemplatesService from '../projectTemplates/projectTemplates.service';
import * as projectInvitationsService from './projectInvitations.service';
import * as projectDesignationService from './projectDesignation.service';
import type { CreateProjectBody, UpdateProjectBody } from './projects.validation';
import { archivedCondition, type ArchivedFilter } from './projectArchiveGuard';
import { addTemplatesToProject, assertTemplatesExist } from './designationTemplates.service';
import { resolveFieldsForIssueType, resolveIssueTypeId } from './fieldScheme.service';
import type { IProjectCustomField, IFieldScheme } from './project.model';
import { userHasPermission, mapLegacyProjectOrGlobalPermissions } from '../../shared/constants/legacyPermissionMap';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import { hasProjectFullAccess } from '../../middleware/requireProjectPermission';
import { defaultIssueTypes, defaultPriorities, defaultProjectStatuses } from '../../shared/projectStatuses';

/**
 * The project lead must be an enabled, active member of the project's workspace (AUT-77): the
 * same people the Lead picker offers (GET /core/people). Returns the trimmed user id.
 */
export async function assertWorkspaceLead(taskflowOrganizationId: string, leadId: unknown): Promise<string> {
  const id = String(leadId ?? '').trim();
  if (!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(400, 'Invalid lead user id');
  const [member, user] = await Promise.all([
    OrganizationMember.exists({ organization: taskflowOrganizationId, user: id, status: 'active' }),
    User.findById(id).select('enabled isServiceAccount').lean(),
  ]);
  if (!user) throw new ApiError(400, 'Lead user not found');
  const u = user as { enabled?: boolean; isServiceAccount?: boolean };
  if (!member || u.enabled === false || u.isServiceAccount) {
    throw new ApiError(400, 'The project lead must be an active member of this workspace');
  }
  return id;
}

export interface PaginationOptions {
  page: number;
  limit: number;
}

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export async function create(
  input: CreateProjectBody,
  creatorUserId: string,
  taskflowOrganizationId: string
): Promise<mongoose.Document> {
  if (!mongoose.Types.ObjectId.isValid(taskflowOrganizationId)) {
    throw new ApiError(400, 'Invalid workspace id');
  }
  const key = input.key.toUpperCase();
  const existing = await Project.findOne({ key, taskflowOrganizationId }).lean();
  if (existing) {
    throw new ApiError(409, `Project with key "${key}" already exists in this workspace`);
  }
  // No lead given: the creator leads the project (AUT-285).
  const leadUserId = await assertWorkspaceLead(taskflowOrganizationId, input.lead || creatorUserId);
  await assertNewWorkAllowed(taskflowOrganizationId, { accountId: input.crmAccountId, customerOrgId: input.orgId });

  await assertTemplatesExist(taskflowOrganizationId, input.designationTemplateIds);
  const config = input.templateId
    ? await projectTemplatesService.getById(input.templateId, taskflowOrganizationId)
    : null;
  const tid = input.templateId ? String(input.templateId).trim() : '';
  if (tid && tid !== 'default' && !config) {
    throw new ApiError(404, 'Template not found in this workspace');
  }
  const template = config as {
    statuses?: unknown[];
    issueTypes?: unknown[];
    priorities?: unknown[];
    customFields?: unknown[];
    fieldSchemes?: unknown[];
    projectRules?: unknown[];
    estimateApprovalEnabled?: boolean;
    rulesEnforcementMode?: 'log' | 'enforce';
  } | null;
  const defaultConfig = projectTemplatesService.getDefaultConfig();
  const statuses = (template?.statuses?.length ? template.statuses : defaultConfig.statuses) as typeof defaultConfig.statuses;
  const issueTypes = (template?.issueTypes?.length ? template.issueTypes : defaultConfig.issueTypes) as typeof defaultConfig.issueTypes;
  const priorities = (template?.priorities?.length ? template.priorities : defaultConfig.priorities) as typeof defaultConfig.priorities;

  const project = await Project.create({
    name: input.name,
    key,
    description: input.description ?? '',
    lead: leadUserId,
    taskflowOrganizationId,
    orgId: input.orgId || undefined,
    crmAccountId: input.crmAccountId || undefined,
    statuses,
    issueTypes,
    priorities,
    customFields: (template?.customFields as unknown[] | undefined) ?? [],
    fieldSchemes: (template?.fieldSchemes as unknown[] | undefined) ?? [],
    projectRules: (template?.projectRules as unknown[] | undefined) ?? [],
    estimateApprovalEnabled: template?.estimateApprovalEnabled ?? false,
    rulesEnforcementMode: template?.rulesEnforcementMode ?? 'enforce',
  });
  const projectId = project._id.toString();

  // Create default designations
  await projectDesignationService.createDefaultDesignations(projectId);
  // Company designations: the ones chosen on the form, else those marked for new projects.
  await addTemplatesToProject(projectId, input.designationTemplateIds);

  // Selected lead gets every project permission (including settings:manage, project:delete, etc.)
  await projectInvitationsService.ensureUserHasFullProjectAccess(projectId, leadUserId);

  // Creator may differ from lead; they still need membership to access the project they created.
  if (creatorUserId && creatorUserId !== leadUserId) {
    await projectInvitationsService.ensureUserHasFullProjectAccess(projectId, creatorUserId);
  }

  // People of this workspace with full access to every project become default members (AUT-90: never other workspaces').
  const workspaceUserIds = await OrganizationMember.find({ organization: taskflowOrganizationId, status: 'active' }).distinct('user');
  const globalAccessUsers = await User.find({ _id: { $in: workspaceUserIds }, enabled: true }).select('_id permissions').lean();
  const globalUserIds = globalAccessUsers
    .filter((u) => hasProjectFullAccess(u.permissions || []))
    .map((u) => String(u._id));

  for (const uid of globalUserIds) {
    if (uid !== leadUserId && uid !== creatorUserId) {
      await projectInvitationsService.ensureUserIsDefaultProjectMember(projectId, uid);
    }
  }

  emitWorkspaceEvent(taskflowOrganizationId, 'project.created', { projectId, projectKey: key, name: input.name });
  return project;
}

export async function findAll(
  opts: PaginationOptions = { page: 1, limit: 20 }
): Promise<PaginatedResult<unknown>> {
  const { page, limit } = opts;
  const skip = (page - 1) * limit;
  const [data, total] = await Promise.all([
    Project.find().populate('lead', 'name email').lean().skip(skip).limit(limit),
    Project.countDocuments(),
  ]);
  return {
    data,
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit) || 1,
  };
}

/** The light shape of GET /projects?fields=summary (AUT-284). */
export const PROJECT_SUMMARY_FIELDS = '_id key name description lead archived archivedAt archivedBy phase orgId crmAccountId taskflowOrganizationId createdAt updatedAt';

export async function findAllForUser(
  userId: string,
  _permissions: string[],
  activeTaskflowOrganizationId: string,
  opts: PaginationOptions = { page: 1, limit: 20 },
  /** Workspace-wide service actors (the WhatsApp PA) are not project members but see every project. */
  allInWorkspace = false,
  /** Archived projects are left out unless asked for (AUT-122). */
  archived: ArchivedFilter = 'exclude',
  /** summary: only the fields lists and pickers need, not each project's full config; q: name or key contains (AUT-284). */
  shape: { summary?: boolean; q?: string } = {}
): Promise<PaginatedResult<unknown> & { archivedTotal: number }> {
  // Only show projects the user is a member of (accepted invitation or added as member).
  const userObjectId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
  const projectIds = allInWorkspace ? [] : await ProjectMember.find({ user: userObjectId }).distinct('project');
  const visible = {
    ...(allInWorkspace ? {} : { _id: { $in: projectIds } }),
    taskflowOrganizationId: activeTaskflowOrganizationId,
  };
  const q = shape.q?.trim().slice(0, 100);
  const textFilter = q ? { $or: [{ name: new RegExp(escapeRegex(q), 'i') }, { key: new RegExp(escapeRegex(q), 'i') }] } : {};
  const orgFilter = { ...visible, ...archivedCondition(archived), ...textFilter };
  const skip = (opts.page - 1) * opts.limit;
  const [data, total, archivedTotal] = await Promise.all([
    Project.find(orgFilter)
      .select(shape.summary ? PROJECT_SUMMARY_FIELDS : '-planChanges')
      .populate('lead', 'name email')
      .populate('archivedBy', 'name')
      .sort({ name: 1, _id: 1 })
      .lean()
      .skip(skip)
      .limit(opts.limit),
    Project.countDocuments(orgFilter),
    Project.countDocuments({ ...visible, archived: true }),
  ]);

  // Per-project permissions so the UI can show/hide Edit and Delete.
  const memberships = await ProjectMember.find({ user: userObjectId, project: { $in: data.map((p) => p._id) } })
    .populate('role', 'permissions')
    .lean();
  const permissionsByProject = new Map<string, string[]>();
  for (const m of memberships) {
    const pid = (m.project as mongoose.Types.ObjectId).toString();
    const role = m.role as { permissions?: string[] } | null;
    const snap = Array.isArray(m.permissions) && m.permissions.length > 0
      ? mapLegacyProjectOrGlobalPermissions(m.permissions)
      : mapLegacyProjectOrGlobalPermissions(Array.isArray(role?.permissions) ? role.permissions : []);
    permissionsByProject.set(pid, snap);
  }

  const dataWithPerms = (data as Record<string, unknown>[]).map((p) => {
    const pid = (p._id as mongoose.Types.ObjectId).toString();
    const perms = permissionsByProject.get(pid) ?? [];
    const isGlobalAdmin = hasProjectFullAccess(_permissions);
    return {
      ...p,
      canEdit: isGlobalAdmin || userHasPermission(perms, PROJECT_PERMISSIONS.SETTING.PROJECT_SETTING.UPDATE),
      canDelete: isGlobalAdmin || userHasPermission(perms, PROJECT_PERMISSIONS.SCOPE.DELETE),
    };
  });

  return {
    data: dataWithPerms,
    archivedTotal,
    total,
    page: opts.page,
    limit: opts.limit,
    totalPages: Math.ceil(total / opts.limit) || 1,
  };
}

export async function findById(id: string, activeTaskflowOrganizationId: string): Promise<unknown | null> {
  const project = await Project.findOne({
    _id: id,
    taskflowOrganizationId: activeTaskflowOrganizationId,
  })
    .select('-planChanges')
    .populate('lead', 'name email')
    .populate('archivedBy', 'name')
    .lean();
  if (!project) return null;
  const out = withProjectDefaults(project as Record<string, unknown>);
  const versions = out.versions as Array<{ id: string }> | undefined;
  if (versions?.length) {
    const counts = await Promise.all(
      versions.map((v) => Issue.countDocuments({ project: id, fixVersion: v.id }))
    );
    (out as Record<string, unknown>).versions = versions.map((v, i) => ({ ...v, issueCount: counts[i] }));
  }
  return out;
}

const SETTINGS_FIELDS = ['statuses', 'defaultStatusId', 'issueTypes', 'priorities', 'customFields', 'fieldSchemes', 'environments', 'releaseRules', 'projectRules', 'rulesEnforcementMode', 'estimateApprovalEnabled', 'githubRepo', 'issueTrashDays'];

function notifyProjectChanges(projectId: string, input: Record<string, unknown>, before: { versions?: Array<{ id: string; name: string; status?: string }>; lead?: unknown; name?: string } | null, actorId?: string) {
  const changed = SETTINGS_FIELDS.filter((f) => input[f] !== undefined);
  if (changed.length && before?.lead) {
    void notifyUsers([before.lead], 'project_settings_changed', { title: `Project settings changed: ${before.name ?? ''}`, body: changed.join(', '), link: `/projects/${projectId}/settings` }, actorId);
  }
  if (Array.isArray(input.versions) && before?.versions) {
    for (const v of input.versions as Array<{ id: string; name: string; status?: string }>) {
      const prev = before.versions.find((x) => x.id === v.id);
      if (v.status === 'released' && prev && prev.status !== 'released') {
        notifyProjectMembers(projectId, 'release_ready', { title: `Release ready: ${v.name}`, body: before.name, link: `/projects/${projectId}/versions` }, actorId);
      }
    }
  }
}

export function withProjectDefaults(p: Record<string, unknown>): Record<string, unknown> {
  if (!p.statuses || (Array.isArray(p.statuses) && p.statuses.length === 0)) {
    p.statuses = defaultProjectStatuses();
  } else if (Array.isArray(p.statuses)) {
    p.statuses = p.statuses.map((raw, idx) => {
      const status = raw as { id?: string; name?: string; order?: number; isClosed?: boolean };
      // Only for a status saved without a flag, which the AUT-241 migration has written on every project.
      const inferredClosed = isClosedStatus(String(status.name ?? ''), [{ name: status.name }]);
      return {
        ...status,
        order: typeof status.order === 'number' ? status.order : idx,
        isClosed: status.isClosed ?? inferredClosed,
      };
    });
  }
  if (!p.issueTypes || (Array.isArray(p.issueTypes) && p.issueTypes.length === 0)) {
    p.issueTypes = defaultIssueTypes();
  }
  if (!p.priorities || (Array.isArray(p.priorities) && p.priorities.length === 0)) {
    p.priorities = defaultPriorities();
  }
  if (!p.customFields) p.customFields = [];
  if (!p.fieldSchemes) p.fieldSchemes = [];
  if (!p.versions) p.versions = [];
  if (!p.environments) p.environments = [];
  if (!p.releaseRules) p.releaseRules = [];
  if (!p.projectRules) p.projectRules = [];
  if (p.estimateApprovalEnabled === undefined) p.estimateApprovalEnabled = false;
  if (!p.rulesEnforcementMode) p.rulesEnforcementMode = 'enforce';
  return p;
}

export async function getResolvedCustomFields(
  projectId: string,
  issueTypeName: string,
  activeTaskflowOrganizationId: string,
  previewIssue?: Record<string, unknown>
): Promise<unknown[]> {
  const project = await Project.findOne({
    _id: projectId,
    taskflowOrganizationId: activeTaskflowOrganizationId,
  }).lean();
  if (!project) throw new ApiError(404, 'Project not found');
  const p = withProjectDefaults(project as Record<string, unknown>);
  const issueTypes = (p.issueTypes ?? []) as Array<{ id: string; name: string }>;
  const typeId = resolveIssueTypeId(issueTypes, issueTypeName);
  const fields = resolveFieldsForIssueType(
    (p.customFields ?? []) as IProjectCustomField[],
    (p.fieldSchemes ?? []) as IFieldScheme[],
    typeId
  );
  if (!previewIssue) return fields;
  const { evaluateFormula } = await import('./customFieldFormula.service');
  return fields.map((f) => {
    if (f.fieldType !== 'formula') return f;
    const val = evaluateFormula(f.formula, previewIssue);
    return { ...f, computedValue: val };
  });
}

export async function saveAsTemplate(
  projectId: string,
  input: { name: string; description?: string },
  activeTaskflowOrganizationId: string
): Promise<unknown | null> {
  const project = await Project.findOne({
    _id: projectId,
    taskflowOrganizationId: activeTaskflowOrganizationId,
  }).lean();
  if (!project) return null;
  const p = withProjectDefaults(project as Record<string, unknown>) as {
    statuses?: unknown[];
    issueTypes?: unknown[];
    priorities?: unknown[];
    customFields?: unknown[];
    fieldSchemes?: unknown[];
    projectRules?: unknown[];
    estimateApprovalEnabled?: boolean;
    rulesEnforcementMode?: 'log' | 'enforce';
  };
  return projectTemplatesService.createTemplateRecord({
    taskflowOrganizationId: activeTaskflowOrganizationId,
    name: input.name.trim(),
    description: (input.description ?? '').trim(),
    statuses: (p.statuses ?? []) as unknown[],
    issueTypes: (p.issueTypes ?? []) as unknown[],
    priorities: (p.priorities ?? []) as unknown[],
    customFields: (p.customFields ?? []) as unknown[],
    fieldSchemes: (p.fieldSchemes ?? []) as unknown[],
    projectRules: (p.projectRules ?? []) as unknown[],
    estimateApprovalEnabled: p.estimateApprovalEnabled ?? false,
    rulesEnforcementMode: p.rulesEnforcementMode ?? 'enforce',
  });
}

export async function update(
  id: string,
  input: UpdateProjectBody,
  activeTaskflowOrganizationId: string,
  actorId?: string
): Promise<unknown | null> {
  const beforeForNotify = await Project.findById(id).select('versions lead name').lean();
  let previousLeadId: string | null = null;
  if (input.lead !== undefined) {
    const existingProj = await Project.findOne({ _id: id, taskflowOrganizationId: activeTaskflowOrganizationId })
      .select('lead')
      .lean();
    if (existingProj && (existingProj as { lead?: unknown }).lead != null) {
      previousLeadId = String((existingProj as { lead: unknown }).lead);
    }
  }

  const updateData: Record<string, unknown> = {};
  if (input.name !== undefined) updateData.name = input.name;
  if (input.description !== undefined) updateData.description = input.description;
  if (input.lead !== undefined) {
    updateData.lead = await assertWorkspaceLead(activeTaskflowOrganizationId, input.lead);
  }
  if (input.key !== undefined) {
    const key = input.key.toUpperCase();
    const existing = await Project.findOne({
      key,
      taskflowOrganizationId: activeTaskflowOrganizationId,
      _id: { $ne: id },
    }).lean();
    if (existing) throw new ApiError(409, `Project with key "${key}" already exists in this workspace`);
    updateData.key = key;
  }
  if (input.templateId !== undefined && String(input.templateId).trim() !== '') {
    const config = await projectTemplatesService.getById(
      String(input.templateId).trim(),
      activeTaskflowOrganizationId
    );
    if (!config) throw new ApiError(404, 'Template not found in this workspace');
    const template = config as {
      statuses?: unknown[];
      issueTypes?: unknown[];
      priorities?: unknown[];
      customFields?: unknown[];
      fieldSchemes?: unknown[];
      projectRules?: unknown[];
      estimateApprovalEnabled?: boolean;
      rulesEnforcementMode?: 'log' | 'enforce';
    };
    const defaultConfig = projectTemplatesService.getDefaultConfig();
    updateData.statuses = (template.statuses?.length ? template.statuses : defaultConfig.statuses) as unknown[];
    updateData.issueTypes = (template.issueTypes?.length ? template.issueTypes : defaultConfig.issueTypes) as unknown[];
    updateData.priorities = (template.priorities?.length ? template.priorities : defaultConfig.priorities) as unknown[];
    if (template.customFields?.length) updateData.customFields = template.customFields;
    if (template.fieldSchemes?.length) updateData.fieldSchemes = template.fieldSchemes;
    if (template.projectRules?.length) updateData.projectRules = template.projectRules;
    if (template.estimateApprovalEnabled !== undefined) {
      updateData.estimateApprovalEnabled = template.estimateApprovalEnabled;
    }
    if (template.rulesEnforcementMode !== undefined) {
      updateData.rulesEnforcementMode = template.rulesEnforcementMode;
    }
  } else {
    if (input.statuses !== undefined) updateData.statuses = input.statuses;
    if (input.issueTypes !== undefined) updateData.issueTypes = input.issueTypes;
    if (input.priorities !== undefined) updateData.priorities = input.priorities;
  }
  // Default status (AUT-72): must be an open status of this project. A workflow change that removes it, or closes
  // it, clears it so new issues fall back to the first open status.
  if (input.defaultStatusId !== undefined || updateData.statuses !== undefined) {
    const current = await Project.findById(id).select('statuses defaultStatusId').lean();
    const statuses = (updateData.statuses ?? current?.statuses ?? []) as Array<{ id?: string; name: string; isClosed?: boolean }>;
    const explicit = input.defaultStatusId !== undefined;
    const wanted = explicit ? input.defaultStatusId : (current?.defaultStatusId ?? null);
    const status = wanted ? statuses.find((s) => s.id === wanted) : undefined;
    if (explicit && wanted && !status) throw new ApiError(400, 'The default status must be one of the project’s statuses');
    if (explicit && status && isClosedStatus(status.name, statuses)) {
      throw new ApiError(400, 'The default status can’t be the closed status');
    }
    updateData.defaultStatusId = status && !isClosedStatus(status.name, statuses) ? wanted : null;
  }
  if (input.customFields !== undefined) updateData.customFields = input.customFields;
  if (input.fieldSchemes !== undefined) updateData.fieldSchemes = input.fieldSchemes;
  if (input.versions !== undefined) {
    updateData.versions = input.versions.map((v) => ({
      ...v,
      releaseDate: v.releaseDate ? new Date(v.releaseDate) : undefined,
    }));
  }
  if (input.environments !== undefined) updateData.environments = input.environments;
  if (input.releaseRules !== undefined) updateData.releaseRules = input.releaseRules;
  if (input.projectRules !== undefined) updateData.projectRules = input.projectRules;
  if (input.githubRepo !== undefined) updateData.githubRepo = input.githubRepo.toLowerCase() || null;
  if (input.issueTrashDays !== undefined) updateData.issueTrashDays = input.issueTrashDays;
  if (input.githubMergedStatus !== undefined) updateData.githubMergedStatus = input.githubMergedStatus || null;
  if (input.estimateApprovalEnabled !== undefined) {
    updateData.estimateApprovalEnabled = input.estimateApprovalEnabled;
    if (input.estimateApprovalEnabled) {
      const { getDefaultEstimateApprovalRules } = await import('../projectRules/projectRules.defaultPack');
      const existing = await Project.findById(id).select('projectRules').lean();
      const rules = (existing as { projectRules?: unknown[] } | null)?.projectRules ?? [];
      if (!rules.length && input.projectRules === undefined) {
        updateData.projectRules = getDefaultEstimateApprovalRules();
      }
    }
  }
  if (input.rulesEnforcementMode !== undefined) updateData.rulesEnforcementMode = input.rulesEnforcementMode;

  const project = await Project.findOneAndUpdate(
    { _id: id, taskflowOrganizationId: activeTaskflowOrganizationId },
    { $set: updateData },
    { new: true, runValidators: true, projection: { planChanges: 0 } }
  )
    .populate('lead', 'name email')
    .lean();

  if (!project) return null;

  if (input.lead !== undefined) {
    const nextLead = String(input.lead).trim();
    if (previousLeadId && previousLeadId !== nextLead) {
      await projectInvitationsService.downgradeToProjectMemberIfHasLeadRole(id, previousLeadId);
    }
    await projectInvitationsService.ensureUserHasFullProjectAccess(id, nextLead);
  }
  const out = withProjectDefaults(project as Record<string, unknown>);
  const versions = out.versions as Array<{ id: string }> | undefined;
  if (versions?.length) {
    const counts = await Promise.all(
      versions.map((v) => Issue.countDocuments({ project: id, fixVersion: v.id }))
    );
    (out as Record<string, unknown>).versions = versions.map((v, i) => ({ ...v, issueCount: counts[i] }));
  }
  notifyProjectChanges(id, input as Record<string, unknown>, beforeForNotify, actorId);
  return out;
}

export async function remove(id: string, activeTaskflowOrganizationId: string): Promise<boolean> {
  const result = await Project.findOneAndDelete({ _id: id, taskflowOrganizationId: activeTaskflowOrganizationId });
  // Its people are free again (AUT-373).
  if (result) await endProjectBookings(result.taskflowOrganizationId, [result._id]);
  return result != null;
}

export async function releaseVersionToEnvironment(
  projectId: string,
  versionId: string,
  environmentId: string,
  issueIds: string[] | undefined,
  activeTaskflowOrganizationId: string,
  releasedByUserId?: string
): Promise<{ releaseNotes: string; version: unknown; updatedCount: number }> {
  const rawProject = await Project.findOne({
    _id: projectId,
    taskflowOrganizationId: activeTaskflowOrganizationId,
  }).lean();
  if (!rawProject) throw new ApiError(404, 'Project not found');
  const project = withProjectDefaults(rawProject as Record<string, unknown>) as Record<string, unknown>;
  const p = project as {
    versions?: Array<{ id: string; name: string; releasedAtByEnvironment?: Record<string, string> }>;
    environments?: Array<{ id: string; name: string; order: number }>;
    releaseRules?: IProjectReleaseRule[];
    statuses?: Array<{ name: string }>;
    issueTypes?: Array<{ name: string; order: number }>;
  };
  const version = p.versions?.find((v) => v.id === versionId);
  if (!version) throw new ApiError(404, 'Version not found');
  const envList = p.environments ?? [];
  const env = envList.find((e) => e.id === environmentId);
  if (!env) throw new ApiError(404, 'Environment not found');
  const promoteRelease = isPromoteToEnvironment(envList, version, environmentId);
  if (version.releasedAtByEnvironment?.[environmentId]) {
    throw new ApiError(400, `Version is already released to "${env.name}". Choose a higher environment to promote.`);
  }
  const rule = p.releaseRules?.find((r) => r.environmentId === environmentId) as IProjectReleaseRule | undefined;
  if (!rule) throw new ApiError(400, `No release rule for environment "${env.name}". Configure it in Project settings → Release rules.`);
  const validStatuses = (p.statuses ?? []).map((s) => s.name);
  if (!validStatuses.includes(rule.statusName)) throw new ApiError(400, `Release rule status "${rule.statusName}" is not a valid project status. Add or restore "${rule.statusName}" in Project settings → Statuses.`);

  const assigneeIdRaw = rule.assigneeId?.trim();
  let releaseAssigneeId: string | undefined;
  if (assigneeIdRaw) {
    if (!mongoose.Types.ObjectId.isValid(assigneeIdRaw)) {
      throw new ApiError(400, 'Release rule assignee is not a valid user id.');
    }
    const isMember = await ProjectMember.exists({ project: projectId, user: assigneeIdRaw });
    if (!isMember) {
      throw new ApiError(400, 'Release rule assignee must be a member of this project.');
    }
    releaseAssigneeId = assigneeIdRaw;
  }

  const useSelection = Array.isArray(issueIds);
  const selectedIds = useSelection ? issueIds : [];

  // Issues to include in release (status update + release notes). If selection is explicit and empty, include none.
  const queryIncluded =
    useSelection && selectedIds.length > 0
      ? { project: projectId, fixVersion: versionId, _id: { $in: selectedIds } }
      : useSelection && selectedIds.length === 0
        ? { project: projectId, fixVersion: versionId, _id: { $in: [] } }
        : { project: projectId, fixVersion: versionId };

  // The board column moves with the status, as in bulk edit, rules and the GitHub webhook (AUT-232).
  const releaseUpdate: Record<string, unknown> = { status: rule.statusName, boardColumn: rule.statusName };
  if (releaseAssigneeId) {
    releaseUpdate.assignee = new mongoose.Types.ObjectId(releaseAssigneeId);
  }

  const issuesForAssignNotify = releaseAssigneeId
    ? await Issue.find(queryIncluded)
        .select('_id key title type status assignee project')
        .populate('project', 'key name')
        .lean()
    : [];

  const issues = await Issue.find(queryIncluded)
    .populate('project', 'key')
    .lean();

  await Issue.updateMany(queryIncluded, { $set: releaseUpdate });

  // Each issue the release moves keeps the change in its history, so its activity and the reports
  // that read status history (completed counts, finished issues) see it (AUT-230).
  if (releasedByUserId && mongoose.Types.ObjectId.isValid(releasedByUserId)) {
    const history: Array<{ issueId: string; field: string; fromValue: unknown; toValue: unknown }> = [];
    for (const issue of issues as Array<{ _id: unknown; status?: string; assignee?: unknown }>) {
      const issueId = String(issue._id);
      if ((issue.status ?? '') !== rule.statusName) {
        history.push({ issueId, field: 'status', fromValue: issue.status ?? null, toValue: rule.statusName });
      }
      const previousAssignee = issue.assignee ? String(issue.assignee) : null;
      if (releaseAssigneeId && previousAssignee !== releaseAssigneeId) {
        history.push({ issueId, field: 'assignee', fromValue: previousAssignee, toValue: releaseAssigneeId });
      }
    }
    await issueHistoryService.recordFieldChangesForMany(releasedByUserId, history);
  }

  if (releaseAssigneeId && issuesForAssignNotify.length > 0) {
    const actorId = releasedByUserId ?? '';
    for (const issueDoc of issuesForAssignNotify) {
      const issue = {
        ...(issueDoc as unknown as issueNotification.IssueNotifySnapshot & {
          assignee?: { _id?: unknown } | null;
        }),
        _id: String(issueDoc._id),
        status: rule.statusName,
      };
      const previousAssigneeId = issue.assignee?._id ? String(issue.assignee._id) : null;
      if (previousAssigneeId === releaseAssigneeId) continue;
      if (previousAssigneeId) {
        issueNotification
          .notifyIssueUnassigned({
            issue,
            previousAssigneeUserId: previousAssigneeId,
            actorUserId: actorId,
          })
          .catch((err) => console.error('[release] unassign notify failed:', err));
      }
      issueNotification
        .notifyIssueAssigned({
          issue,
          assigneeUserId: releaseAssigneeId,
          actorUserId: actorId,
        })
        .catch((err) => console.error('[release] assign notify failed:', err));
    }
  }

  // Promoting to a higher tier: keep fixVersion on issues not in selection (same version, no new version row).
  if (!promoteRelease) {
    if (useSelection && selectedIds.length > 0) {
      await Issue.updateMany(
        { project: projectId, fixVersion: versionId, _id: { $nin: selectedIds } },
        { $pull: { fixVersion: versionId } }
      );
    } else if (useSelection && selectedIds.length === 0) {
      await Issue.updateMany(
        { project: projectId, fixVersion: versionId },
        { $pull: { fixVersion: versionId } }
      );
    }
    await Issue.updateMany(
      { project: projectId, fixVersion: { $exists: true, $size: 0 } },
      { $unset: { fixVersion: 1 } }
    );
  }

  // Group by issue type (dynamic from project issue types); section headings = type names
  const issueTypeNames = (p.issueTypes ?? []).slice().sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((t) => t.name);
  const byType: Record<string, Array<{ key: string; title: string; description: string }>> = {};
  /** One line for GFM table cells: strip HTML, normalize whitespace, cap length. */
  const plainTextForMarkdownCell = (raw: string, maxLen = 50000): string => {
    let s = (raw ?? '').trim();
    if (!s) return '';
    s = s.replace(/<[^>]+>/g, ' ');
    s = s.replace(/\s+/g, ' ');
    s = s.replace(/\|/g, ', ');
    if (s.length > maxLen) return `${s.slice(0, maxLen)}…`;
    return s;
  };
  for (const issue of issues) {
    const i = issue as unknown as { type: string; key?: string; title: string; description?: string; project?: { key: string } };
    const projKey = i.project && typeof i.project === 'object' && 'key' in i.project ? (i.project as { key: string }).key : '';
    const key = i.key ?? (projKey ? `${projKey}-${String(issue._id).slice(-6)}` : String(issue._id).slice(-8));
    const typeName = i.type ?? 'Task';
    const desc = plainTextForMarkdownCell(i.description ?? '');
    if (!byType[typeName]) byType[typeName] = [];
    byType[typeName].push({ key, title: i.title, description: desc });
  }
  const sections = issueTypeNames.length > 0
    ? issueTypeNames.filter((name) => byType[name]?.length)
    : Object.keys(byType).sort();
  if (sections.length === 0 && Object.keys(byType).length > 0) {
    sections.push(...Object.keys(byType).sort());
  }
  const now = new Date();
  const projectName = (rawProject as { name?: string }).name ?? 'Project';
  const releasedAtFormatted = now.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const actionLabel = promoteRelease ? 'Promotion' : 'Release';
  let releaseNotes = `# ${actionLabel} ${version.name} → ${env.name}\n\n`;
  releaseNotes += `**Project:** ${projectName}\n\n`;
  releaseNotes += `**Release date & time:** ${releasedAtFormatted}\n\n`;
  releaseNotes += `*Issues in this release have been updated.*\n\n`;
  for (const heading of sections) {
    const items = byType[heading] ?? [];
    if (items.length === 0) continue;
    releaseNotes += `## ${heading}\n\n`;
    releaseNotes += `| Id | Name | Description |\n| --- | --- | --- |\n`;
    for (const item of items) {
      const esc = (s: string) => s.replace(/\|/g, ', ');
      // Bold issue id so the reader can render it as a link to the issue; name/description stay plain.
      releaseNotes += `| **${esc(item.key)}** | ${esc(item.title)} | ${esc(item.description)} |\n`;
    }
    releaseNotes += '\n';
  }

  const nowIso = now.toISOString();
  const raw = await Project.findOne({
    _id: projectId,
    taskflowOrganizationId: activeTaskflowOrganizationId,
  }).lean();
  if (!raw) throw new ApiError(404, 'Project not found');
  const versions = (raw as unknown as { versions: Array<Record<string, unknown>> }).versions.map((v) => {
    if (v.id !== versionId) return v;
    const releasedAt = (v.releasedAtByEnvironment as Record<string, string>) ?? {};
    const notes = (v.releaseNotesByEnvironment as Record<string, string>) ?? {};
    releasedAt[environmentId] = nowIso;
    notes[environmentId] = releaseNotes;
    return { ...v, status: 'released', releasedAtByEnvironment: releasedAt, releaseNotesByEnvironment: notes };
  });
  await Project.findOneAndUpdate(
    { _id: projectId, taskflowOrganizationId: activeTaskflowOrganizationId },
    { $set: { versions } }
  );
  const updatedProject = await Project.findOne({
    _id: projectId,
    taskflowOrganizationId: activeTaskflowOrganizationId,
  })
    .populate('lead', 'name email')
    .lean();
  const versionsList = (updatedProject as unknown as { versions?: Array<{ id: string }> })?.versions;
  const updatedVersion = versionsList?.find((v) => v.id === versionId) ?? version;
  const issueCount = await Issue.countDocuments({ project: projectId, fixVersion: versionId });

  const releaseTitle = `Release: ${version.name} → ${env.name}`;
  releaseNotificationService
    .dispatchReleaseNotifications({
      projectId,
      rule: rule as IProjectReleaseRule,
      releaseTitle,
      releaseNotesMarkdown: releaseNotes,
      versionName: version.name,
      environmentName: env.name,
      projectName,
      releasedAtFormatted,
      issueCount: issues.length,
      promoteRelease,
    })
    .catch((err) => console.error('Release notifications failed:', err));

  return {
    releaseNotes,
    version: { ...updatedVersion, issueCount },
    updatedCount: issues.length,
  };
}
