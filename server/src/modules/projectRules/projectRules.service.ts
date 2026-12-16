import { Project } from '../projects/project.model';
import { ApiError } from '../../utils/ApiError';
import type { IProjectRule } from '../projects/project.model';
import { getDefaultEstimateApprovalRules } from './projectRules.defaultPack';
import { ProjectMember } from '../projects/projectMember.model';
import { ProjectDesignation } from '../projects/projectDesignation.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import {
  evaluateProjectRules,
  type RuleActionType,
  type RuleActor,
  type RuleEvaluationContext,
  type RuleEvaluationResult,
} from './projectRules.evaluator';

export function isProjectRulesGloballyEnabled(): boolean {
  return process.env.PROJECT_RULES_ENABLED !== 'false';
}

export async function loadProjectForRules(projectId: string): Promise<Record<string, unknown> | null> {
  const p = await Project.findById(projectId).lean();
  return p as Record<string, unknown> | null;
}

const idOf = (v: unknown) => (v == null ? '' : String(typeof v === 'object' && '_id' in v ? (v as { _id: unknown })._id : v));

/** The facts behind `actor.*` conditions (AUT-94); looked up only when an active rule of the project uses them. */
export async function ruleActorFor(project: Record<string, unknown>, userId: string, issue: Record<string, unknown>): Promise<RuleActor | undefined> {
  const rules = (project.projectRules as IProjectRule[] | undefined) ?? [];
  if (!rules.some((r) => r.enabled && (r.conditions ?? []).some((c) => c.field.startsWith('actor.')))) return undefined;
  const [member, employee] = await Promise.all([
    ProjectMember.findOne({ project: project._id, user: userId }).select('designationId').lean(),
    HrmsEmployee.findOne({ taskflowOrganizationId: project.taskflowOrganizationId, userId }).select('level').lean(),
  ]);
  const designation = member?.designationId ? await ProjectDesignation.findById(member.designationId).select('code').lean() : null;
  return {
    isAssignee: idOf(issue.assignee) === userId,
    isReporter: idOf(issue.reporter) === userId,
    isLead: idOf(project.lead) === userId,
    designation: designation?.code ?? null,
    level: employee?.level ?? null,
  };
}

export async function evaluateForIssueAction(
  projectId: string,
  ctx: Omit<RuleEvaluationContext, 'project'>
): Promise<RuleEvaluationResult> {
  if (!isProjectRulesGloballyEnabled()) {
    return { allowed: true, violations: [], logOnly: [], requiredFields: [], notifyEvents: [] };
  }
  const project = await loadProjectForRules(projectId);
  if (!project) throw new ApiError(404, 'Project not found');
  const actor = await ruleActorFor(project, ctx.userId, ctx.oldIssue ?? ctx.issue);
  return evaluateProjectRules({ ...ctx, project, actor });
}

export async function dryRunRules(
  projectId: string,
  input: {
    issue: Record<string, unknown>;
    action: RuleActionType;
    userId: string;
    memberPermissions: string[];
    payload?: Record<string, unknown>;
    oldIssue?: Record<string, unknown>;
  }
): Promise<RuleEvaluationResult> {
  return evaluateForIssueAction(projectId, { ...input, dryRun: true });
}

export async function enableEstimateApprovalPack(
  projectId: string,
  activeTaskflowOrganizationId: string
): Promise<unknown> {
  const project = await Project.findOne({
    _id: projectId,
    taskflowOrganizationId: activeTaskflowOrganizationId,
  });
  if (!project) throw new ApiError(404, 'Project not found');

  const existing = (project.projectRules ?? []) as IProjectRule[];
  const hasPack = existing.some((r) => r.name.includes('estimate') || r.name.includes('Estimate'));
  const rules = hasPack ? existing : [...existing, ...getDefaultEstimateApprovalRules()];

  project.estimateApprovalEnabled = true;
  project.projectRules = rules;
  if (!project.rulesEnforcementMode) project.rulesEnforcementMode = 'enforce';
  await project.save();
  return project.toObject();
}

export async function updateProjectRules(
  projectId: string,
  activeTaskflowOrganizationId: string,
  input: {
    projectRules?: IProjectRule[];
    estimateApprovalEnabled?: boolean;
    rulesEnforcementMode?: 'log' | 'enforce';
  }
): Promise<unknown> {
  const project = await Project.findOne({
    _id: projectId,
    taskflowOrganizationId: activeTaskflowOrganizationId,
  });
  if (!project) throw new ApiError(404, 'Project not found');

  if (input.projectRules !== undefined) project.projectRules = input.projectRules;
  if (input.estimateApprovalEnabled !== undefined) {
    project.estimateApprovalEnabled = input.estimateApprovalEnabled;
    if (input.estimateApprovalEnabled && (project.projectRules?.length ?? 0) === 0) {
      project.projectRules = getDefaultEstimateApprovalRules();
    }
  }
  if (input.rulesEnforcementMode !== undefined) project.rulesEnforcementMode = input.rulesEnforcementMode;
  await project.save();
  return project.toObject();
}
