import { z } from 'zod';

const sprintStatusEnum = z.enum(['planned', 'active', 'completed']);
const goal = z.string().trim().max(1000);
const goalOutcome = z.enum(['met', 'partly', 'not_met']);
const goalNote = z.string().trim().max(2000);

export const createSprintSchema = z.object({
  body: z.object({
    name: z.string().min(1),
    project: z.string().min(1),
    /** Scrum board of the project; omitted → the project's Scrum board (created if it has none). */
    board: z.string().min(1).optional(),
    startDate: z.union([z.string(), z.date()]).optional(),
    endDate: z.union([z.string(), z.date()]).optional(),
    status: sprintStatusEnum.optional(),
    goal: goal.optional(),
  }),
});

export const updateSprintSchema = z.object({
  body: z.object({
    name: z.string().min(1).optional(),
    /** Move the sprint to another Scrum board of the same project. */
    board: z.string().min(1).optional(),
    startDate: z.union([z.string(), z.date()]).optional(),
    endDate: z.union([z.string(), z.date()]).optional(),
    status: sprintStatusEnum.optional(),
    goal: goal.optional(),
    /** Whether the goal was met; only for a completed sprint. null clears it. */
    goalOutcome: goalOutcome.nullable().optional(),
    goalNote: goalNote.optional(),
  }),
  params: z.object({
    id: z.string().min(1),
  }),
});

/** Starting may set or change the goal. */
export const startSprintSchema = z.object({
  body: z.object({ goal: goal.optional() }).default({}),
});

/** Completing records whether the goal was met. */
export const completeSprintSchema = z.object({
  body: z.object({ goalOutcome: goalOutcome.optional(), goalNote: goalNote.optional() }).default({}),
});

export const sprintIdParamSchema = z.object({
  params: z.object({
    id: z.string().min(1),
  }),
});

export type CreateSprintBody = z.infer<typeof createSprintSchema>['body'];
export type UpdateSprintBody = z.infer<typeof updateSprintSchema>['body'];
export type StartSprintBody = z.infer<typeof startSprintSchema>['body'];
export type CompleteSprintBody = z.infer<typeof completeSprintSchema>['body'];
