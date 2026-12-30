import { z } from 'zod';

const projectStatusSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  order: z.number(),
  isClosed: z.boolean().optional(),
  icon: z.string().optional(),
  color: z.string().optional(),
  fontColor: z.string().optional(),
  userInLane: z.string().max(64).optional(),
});
const projectIssueTypeSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  order: z.number(),
  icon: z.string().optional(),
  color: z.string().optional(),
  fontColor: z.string().optional(),
});
const projectPrioritySchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  order: z.number(),
  icon: z.string().optional(),
  color: z.string().optional(),
  fontColor: z.string().optional(),
});
const customFieldTypeEnum = z.enum(['text', 'number', 'date', 'select', 'multiselect', 'user', 'formula']);
const projectCustomFieldSchema = z.object({
  id: z.string(),
  key: z.string().min(1).regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, 'Key must start with a letter and contain only letters, numbers, underscore'),
  label: z.string().min(1),
  fieldType: customFieldTypeEnum,
  required: z.boolean(),
  options: z.array(z.string()).optional(),
  order: z.number(),
  formula: z.string().max(500).optional(),
});

const fieldSchemeRuleSchema = z.object({
  fieldKey: z.string().min(1),
  visible: z.boolean(),
  required: z.boolean().optional(),
});

const fieldSchemeSchema = z.object({
  issueTypeId: z.string().min(1),
  rules: z.array(fieldSchemeRuleSchema),
});

const projectVersionStatusEnum = z.enum(['unreleased', 'released', 'archived']);
const projectVersionSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  description: z.string().optional(),
  releaseDate: z.string().optional(),
  status: projectVersionStatusEnum,
  order: z.number(),
  mappedEnvironmentIds: z.array(z.string()).optional(),
  releasedAtByEnvironment: z.record(z.string()).optional(),
  releaseNotesByEnvironment: z.record(z.string()).optional(),
});

const projectEnvironmentSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  order: z.number(),
});

const projectReleaseRuleSchema = z.object({
  environmentId: z.string(),
  statusName: z.string().min(1),
  assigneeId: z.string().optional(),
  notifyUserIds: z.array(z.string()).optional(),
  notifyChannels: z.array(z.enum(['email', 'in_app', 'third_party'])).optional(),
});

const createProjectSchema = z.object({
  body: z.object({
    name: z.string().min(1),
    key: z.string().min(1).max(10).transform((s) => s.toUpperCase()),
    description: z.string().optional(),
    /** Left out: the person creating the project leads it (AUT-285). */
    lead: z.string().min(1).optional(),
    templateId: z.string().optional(),
    orgId: z.string().optional(),
    crmAccountId: z.string().optional(),
    /** Company designation templates to copy in; omitted = the ones marked for new projects. */
    designationTemplateIds: z.array(z.string()).max(50).optional(),
  }),
});

const projectRuleSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  enabled: z.boolean(),
  order: z.number(),
  mode: z.enum(['log', 'enforce']),
  trigger: z.enum([
    'issue.created',
    'issue.updated',
    'estimate.submitted',
    'worklog.creating',
    'comment.creating',
  ]),
  conditions: z.array(
    z.object({
      field: z.string(),
      op: z.enum(['eq', 'neq', 'exists', 'gt', 'in']),
      value: z.unknown().optional(),
    })
  ),
  actions: z.array(z.record(z.unknown())),
});

const updateProjectSchema = z.object({
  body: z.object({
    name: z.string().min(1).optional(),
    key: z.string().min(1).max(10).transform((s) => s.toUpperCase()).optional(),
    description: z.string().optional(),
    lead: z.string().min(1).optional(),
    /** When set, replaces statuses, issueTypes, and priorities from this template (built-in id: `default`). */
    templateId: z.string().optional(),
    statuses: z.array(projectStatusSchema).optional(),
    /** Status id new issues start in (AUT-72); null clears it (the first open status is used). */
    defaultStatusId: z.string().min(1).nullable().optional(),
    issueTypes: z.array(projectIssueTypeSchema).optional(),
    priorities: z.array(projectPrioritySchema).optional(),
    customFields: z.array(projectCustomFieldSchema).optional(),
    fieldSchemes: z.array(fieldSchemeSchema).optional(),
    versions: z.array(projectVersionSchema).optional(),
    environments: z.array(projectEnvironmentSchema).optional(),
    releaseRules: z.array(projectReleaseRuleSchema).optional(),
    projectRules: z.array(projectRuleSchema).optional(),
    estimateApprovalEnabled: z.boolean().optional(),
    rulesEnforcementMode: z.enum(['log', 'enforce']).optional(),
    /** GitHub "owner/repo" whose commits and PRs link to this project's issues. Empty string clears it. */
    githubRepo: z
      .string()
      .trim()
      .regex(/^$|^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Use owner/repo')
      .optional(),
    /** Days a deleted issue stays in the project trash before it is purged (AUT-121). */
    issueTrashDays: z.number().int().min(1).max(365).optional(),
    /** Status to move linked issues to when their pull request is merged ('' = don't move). */
    githubMergedStatus: z.string().optional(),
  }),
  params: z.object({
    id: z.string().min(1),
  }),
});

const idParamSchema = z.object({
  params: z.object({
    id: z.string().min(1),
  }),
});

const saveSettingsTemplateSchema = z.object({
  params: z.object({
    id: z.string().min(1),
  }),
  body: z.object({
    name: z.string().min(1).max(120),
    description: z.string().max(500).optional(),
  }),
});

const releaseVersionBodySchema = z.object({
  body: z.object({
    versionId: z.string().min(1),
    environmentId: z.string().min(1),
    issueIds: z.array(z.string()).optional(), // if provided, only these issues are included; others with this fixVersion get fixVersion cleared
  }),
  params: z.object({
    id: z.string().min(1),
  }),
});

const inviteProjectSchema = z.object({
  body: z.object({
    email: z.string().email(),
    roleId: z.string().min(1).optional(),
    designationId: z.string().min(1).optional(),
  }),
  params: z.object({ id: z.string().min(1) }),
});

const invitationIdParamSchema = z.object({
  params: z.object({
    id: z.string().min(1),
    invitationId: z.string().min(1).optional(),
  }),
});

const cancelInvitationParamsSchema = z.object({
  params: z.object({
    id: z.string().min(1),
    invitationId: z.string().min(1),
  }),
});

const timesheetQuerySchema = z.object({
  params: z.object({
    id: z.string().min(1),
  }),
  query: z.object({
    startDate: z.string().optional(),
    endDate: z.string().optional(),
  }),
});

const sprintReportParamsSchema = z.object({
  params: z.object({
    id: z.string().min(1),
    sprintId: z.string().min(1),
  }),
});

const resolvedFieldsQuerySchema = z.object({
  params: z.object({ id: z.string().min(1) }),
  query: z.object({
    issueType: z.string().min(1),
  }),
});

export const projectsValidation = {
  create: createProjectSchema,
  update: updateProjectSchema,
  idParam: idParamSchema,
  saveSettingsTemplate: saveSettingsTemplateSchema,
  releaseVersion: releaseVersionBodySchema,
  inviteProject: inviteProjectSchema,
  invitationIdParam: invitationIdParamSchema,
  cancelInvitationParams: cancelInvitationParamsSchema,
  timesheetQuery: timesheetQuerySchema,
  sprintReportParams: sprintReportParamsSchema,
  resolvedFieldsQuery: resolvedFieldsQuerySchema,
};

export type CreateProjectBody = z.infer<typeof createProjectSchema>['body'];
export type UpdateProjectBody = z.infer<typeof updateProjectSchema>['body'];
