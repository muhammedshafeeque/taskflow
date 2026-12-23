import { z } from 'zod';

export const createIssueSchema = z.object({
  body: z.object({
    title: z.string().min(1),
    description: z.string().optional(),
    type: z.string().optional(),
    priority: z.string().optional(),
    status: z.string().optional(),
    assignee: z.string().optional(),
    reporter: z.string().optional(),
    project: z.string().min(1),
    sprint: z.string().optional().nullable(),
    boardColumn: z.string().optional(),
    labels: z.array(z.string()).optional(),
    dueDate: z.string().optional(),
    startDate: z.string().optional(),
    storyPoints: z.number().optional().nullable(),
    timeEstimateMinutes: z.number().optional(),
    checklist: z.array(z.object({
      id: z.string(),
      text: z.string(),
      done: z.boolean(),
    })).optional(),
    customFieldValues: z.record(z.unknown()).optional(),
    fixVersion: z.union([z.array(z.string()), z.string()]).optional(),
    affectsVersions: z.array(z.string()).optional(),
    parent: z.string().optional().nullable(),
    milestone: z.string().optional().nullable(),
    /** Issue template id or name to pre-fill from (AUT-129); "none" skips the type's default template. */
    template: z.string().max(120).optional(),
  }),
});

export const updateIssueSchema = z.object({
  body: z.object({
    title: z.string().min(1).optional(),
    description: z.string().optional(),
    type: z.string().optional(),
    priority: z.string().optional(),
    status: z.string().optional(),
    assignee: z.string().optional().nullable(),
    reporter: z.string().optional().nullable(),
    sprint: z.string().optional().nullable(),
    boardColumn: z.string().optional(),
    labels: z.array(z.string()).optional(),
    dueDate: z.string().optional().nullable(),
    startDate: z.string().optional().nullable(),
    storyPoints: z.number().optional().nullable(),
    timeEstimateMinutes: z.number().optional().nullable(),
    /** Work left in minutes (AUT-127); null goes back to original minus logged. */
    remainingEstimateMinutes: z.number().int().min(0).optional().nullable(),
    checklist: z.array(z.object({
      id: z.string(),
      text: z.string(),
      done: z.boolean(),
    })).optional(),
    customFieldValues: z.record(z.unknown()).optional(),
    fixVersion: z.union([z.array(z.string()), z.string(), z.null()]).optional(),
    affectsVersions: z.array(z.string()).optional(),
    parent: z.string().optional().nullable(),
    milestone: z.string().optional().nullable(),
    baselineStartDate: z.string().optional().nullable(),
    baselineDueDate: z.string().optional().nullable(),
    expectedUpdatedAt: z.string().datetime().optional(),
    /** The board the move was made on, so its column limits apply (AUT-124). Not stored. */
    wipBoard: z.string().optional(),
  }),
  params: z.object({
    id: z.string().min(1),
  }),
});

export const issueIdParamSchema = z.object({
  params: z.object({
    id: z.string().min(1),
  }),
});

export const exportIssuesQuerySchema = z.object({
  query: z.object({
    project: z.union([z.string(), z.array(z.string())]).optional(),
    jql: z.string().optional(),
    status: z.union([z.string(), z.array(z.string())]).optional(),
    statusExclude: z.union([z.string(), z.array(z.string())]).optional(),
    assignee: z.union([z.string(), z.array(z.string())]).optional(),
    reporter: z.union([z.string(), z.array(z.string())]).optional(),
    sprint: z.union([z.string(), z.array(z.string())]).optional(),
    milestone: z.union([z.string(), z.array(z.string())]).optional(),
    type: z.union([z.string(), z.array(z.string())]).optional(),
    priority: z.union([z.string(), z.array(z.string())]).optional(),
    labels: z.union([z.string(), z.array(z.string())]).optional(),
    storyPoints: z.union([z.string(), z.array(z.string())]).optional(),
    hasStoryPoints: z.enum(['true', 'false']).optional(),
    hasEstimate: z.enum(['true', 'false']).optional(),
    fixVersion: z.union([z.string(), z.array(z.string())]).optional(),
    affectsVersions: z.union([z.string(), z.array(z.string())]).optional(),
    hasParent: z.enum(['true', 'false']).optional(),
    hasDueDate: z.enum(['true', 'false']).optional(),
    dueDate: z.enum(['overdue', 'today', 'this_week']).optional(),
    hasStartDate: z.enum(['true', 'false']).optional(),
    unassigned: z.enum(['true']).optional(),
    /** Text in the key, title, description or comments (AUT-74). */
    q: z.string().max(500).optional(),
    /** Export in the project's priority order (AUT-75). */
    sort: z.enum(['rank', 'created']).optional(),
  }),
});

export const listIssuesQuerySchema = z.object({
  query: z.object({
    page: z.string().optional(),
    limit: z.string().optional(),
    project: z.union([z.string(), z.array(z.string())]).optional(),
    status: z.union([z.string(), z.array(z.string())]).optional(),
    statusExclude: z.union([z.string(), z.array(z.string())]).optional(),
    assignee: z.union([z.string(), z.array(z.string())]).optional(),
    reporter: z.union([z.string(), z.array(z.string())]).optional(),
    sprint: z.union([z.string(), z.array(z.string())]).optional(),
    milestone: z.union([z.string(), z.array(z.string())]).optional(),
    type: z.union([z.string(), z.array(z.string())]).optional(),
    priority: z.union([z.string(), z.array(z.string())]).optional(),
    labels: z.union([z.string(), z.array(z.string())]).optional(),
    storyPoints: z.union([z.string(), z.array(z.string())]).optional(),
    hasStoryPoints: z.enum(['true', 'false']).optional(),
    hasEstimate: z.enum(['true', 'false']).optional(),
    fixVersion: z.union([z.string(), z.array(z.string())]).optional(),
    affectsVersions: z.union([z.string(), z.array(z.string())]).optional(),
    hasParent: z.enum(['true', 'false']).optional(),
    hasDueDate: z.enum(['true', 'false']).optional(),
    dueDate: z.enum(['overdue', 'today', 'this_week']).optional(),
    hasStartDate: z.enum(['true', 'false']).optional(),
    unassigned: z.enum(['true']).optional(),
    /** Text in the key, title, description or comments (AUT-74). */
    q: z.string().max(500).optional(),
    /** `rank`: the project's priority order, as set by drag and drop (AUT-75). Default: newest first. */
    sort: z.enum(['rank', 'created']).optional(),
  }),
});

export const searchIssuesQuerySchema = z.object({
  query: z.object({
    project: z.string().min(1),
    q: z.string().optional(),
    page: z.string().optional(),
    limit: z.string().optional(),
  }),
});

export const jqlQuerySchema = z.object({
  query: z.object({
    jql: z.string().min(1),
    page: z.string().optional(),
    limit: z.string().optional(),
  }),
});

export const searchGlobalQuerySchema = z.object({
  query: z.object({
    q: z.string().optional(),
    page: z.string().optional(),
    limit: z.string().optional(),
    excludeIssueId: z.string().optional(),
  }),
});

export const byKeyQuerySchema = z.object({
  query: z.object({
    project: z.string().min(1),
    key: z.string().min(1),
  }),
});

export const createIssueLinkSchema = z.object({
  body: z.object({
    targetIssueId: z.string().min(1),
    linkType: z.enum(['blocks', 'is_blocked_by', 'duplicates', 'is_duplicated_by', 'relates_to', 'clones', 'is_cloned_by']),
    /** Working days of lag (or lead, negative) on a blocks link (AUT-130). */
    lagDays: z.number().int().min(-365).max(365).optional(),
  }),
  params: z.object({
    id: z.string().min(1),
  }),
});

export const deleteIssueLinkParamSchema = z.object({
  params: z.object({
    id: z.string().min(1),
    linkId: z.string().min(1),
  }),
});

export const bulkUpdateSchema = z.object({
  body: z.object({
    issueIds: z.array(z.string().min(1)).min(1).max(100),
    updates: z.object({
      status: z.string().optional(),
      assignee: z.string().nullable().optional(),
      sprint: z.string().nullable().optional(),
      storyPoints: z.number().nullable().optional(),
      labels: z.array(z.string()).optional(),
      type: z.string().optional(),
      priority: z.string().optional(),
      fixVersion: z.union([z.array(z.string()), z.string(), z.null()]).optional(),
      affectsVersions: z.array(z.string()).optional(),
      milestone: z.string().nullable().optional(),
      dueDate: z.string().nullable().optional(),
      startDate: z.string().nullable().optional(),
      timeEstimateMinutes: z.number().nullable().optional(),
      parent: z.string().nullable().optional(),
    }).refine((u) => Object.keys(u).length > 0, { message: 'At least one update field required' }),
  }),
});

export const bulkDeleteSchema = z.object({
  body: z.object({
    issueIds: z.array(z.string().min(1)).min(1).max(100),
    /** What happens to subtasks that were not picked (AUT-121): deleted with their parent, or detached. */
    subtasks: z.enum(['delete', 'detach']).optional(),
  }),
});

export const backlogOrderSchema = z.object({
  body: z.object({
    issueIds: z.array(z.string().min(1)).min(1).max(500),
  }),
});

const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid issue id');

/** Move an issue in its project's priority order (AUT-75): to the top or bottom, or next to another issue. */
export const rankIssueSchema = z.object({
  params: z.object({ id: objectId }),
  body: z
    .object({
      position: z.enum(['top', 'bottom']).optional(),
      before: objectId.optional(),
      after: objectId.optional(),
    })
    .refine((b) => [b.position, b.before, b.after].filter((v) => v !== undefined).length === 1, {
      message: 'Give exactly one of position, before or after',
    }),
});

export type CreateIssueBody = z.infer<typeof createIssueSchema>['body'];
export type UpdateIssueBody = z.infer<typeof updateIssueSchema>['body'];
export type ListIssuesQuery = z.infer<typeof listIssuesQuerySchema>['query'];

/** Copy an issue in its own project (AUT-125). */
export const cloneIssueSchema = z.object({
  body: z.object({
    title: z.string().trim().min(1).max(500).optional(),
    subtasks: z.boolean().optional(),
    checklist: z.boolean().optional(),
    labels: z.boolean().optional(),
    links: z.boolean().optional(),
    attachments: z.boolean().optional(),
    watchers: z.boolean().optional(),
  }).default({}),
});

const valueMap = z.record(z.string(), z.string()).optional();

/** Move an issue (and its subtasks) to another project, mapping values to the target project's (AUT-125). */
export const moveIssueSchema = z.object({
  body: z.object({
    project: z.string().min(1),
    statusMap: valueMap,
    typeMap: valueMap,
    priorityMap: valueMap,
    /** Source custom field id → target custom field id; fields left out are dropped. */
    customFieldMap: valueMap,
  }),
});

export const movePreviewQuerySchema = z.object({
  query: z.object({ project: z.string().min(1) }),
});

export type CloneIssueBody = z.infer<typeof cloneIssueSchema>['body'];
export type MoveIssueBody = z.infer<typeof moveIssueSchema>['body'];
