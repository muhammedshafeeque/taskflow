import { z } from 'zod';

const boardTypeEnum = z.enum(['Kanban', 'Scrum']);
const columnSchema = z.object({
  name: z.string().min(1),
  statusId: z.string().min(1),
  visibleStatuses: z.array(z.string().min(1)).optional(),
  order: z.number().int().min(0),
  wipMin: z.number().int().min(0).max(999).nullable().optional(),
  wipMax: z.number().int().min(1).max(999).nullable().optional(),
}).refine((c) => c.wipMin == null || c.wipMax == null || c.wipMin <= c.wipMax, {
  message: 'A column\'s minimum can\'t be more than its maximum',
});
const swimlaneEnum = z.enum(['none', 'assignee', 'parent', 'priority']);

export const createBoardSchema = z.object({
  body: z.object({
    name: z.string().min(1),
    type: boardTypeEnum,
    project: z.string().min(1),
    columns: z.array(columnSchema).optional(),
    swimlane: swimlaneEnum.optional(),
  }),
});

export const updateBoardSchema = z.object({
  body: z.object({
    name: z.string().min(1).optional(),
    type: boardTypeEnum.optional(),
    columns: z.array(columnSchema).optional(),
    swimlane: swimlaneEnum.optional(),
  }),
  params: z.object({
    id: z.string().min(1),
  }),
});

/** A person's own view of a board: swimlanes (null = the board's default) and the lanes they collapsed. */
export const boardViewSchema = z.object({
  body: z.object({
    swimlane: swimlaneEnum.nullable().optional(),
    collapsedLanes: z.array(z.string().max(200)).max(500).optional(),
  }),
});

export const boardIdParamSchema = z.object({
  params: z.object({
    id: z.string().min(1),
  }),
});

export type CreateBoardBody = z.infer<typeof createBoardSchema>['body'];
export type UpdateBoardBody = z.infer<typeof updateBoardSchema>['body'];
export type BoardViewBody = z.infer<typeof boardViewSchema>['body'];
