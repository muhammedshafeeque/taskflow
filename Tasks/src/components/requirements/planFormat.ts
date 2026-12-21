import type { PlanCriterion, PlanItem } from '../../lib/api';

export type PlanEdits = Partial<Pick<PlanItem, 'title' | 'description' | 'issueType' | 'priority' | 'epicItemId' | 'epicIssueId' | 'estimateMinutes' | 'criteria'>>;
export const ACTION = { new: 'New', change: 'Changed', remove: 'No longer needed' } as const;
export const hours = (minutes: number) => `${Math.round((minutes / 60) * 100) / 100} h`;
export const criterionText = (c: Pick<PlanCriterion, 'given' | 'when' | 'then'>) => [c.given && `Given ${c.given}`, c.when && `when ${c.when}`, `then ${c.then}`].filter(Boolean).join(', ');
export const emptyCriterion = (): PlanCriterion => ({ given: '', when: '', then: '', test: { title: '', steps: '', expected: '' }, testCaseId: null, state: 'new' });
/** Still to be decided on: not created, and not being created right now. */
export const openItem = (i: PlanItem) => i.status === 'proposed' || i.status === 'failed';
