import mongoose from 'mongoose';
import {
  evaluateProjectRules,
  detectEnteringWorkLane,
  type RuleActor,
  type RuleEvaluationContext,
} from './projectRules.evaluator';
import type { IProjectRule } from '../projects/project.model';

describe('projectRules.evaluator', () => {
  const baseProject = {
    estimateApprovalEnabled: true,
    rulesEnforcementMode: 'enforce',
    statuses: [
      { id: 'dev', name: 'Dev in progress', order: 2, userInLane: 'dev' },
      { id: 'todo', name: 'Todo', order: 1 },
    ],
    projectRules: [
      {
        id: 'r1',
        name: 'Block lane',
        enabled: true,
        order: 0,
        mode: 'enforce',
        trigger: 'issue.updated',
        conditions: [
          { field: 'status.enteringWorkLane', op: 'eq', value: true },
          { field: 'estimate.lanePending', op: 'eq', value: true },
        ],
        actions: [{ type: 'deny', message: 'Blocked' }],
      },
    ] as IProjectRule[],
  };

  it('detectEnteringWorkLane when moving to dev status', () => {
    const r = detectEnteringWorkLane(baseProject, 'Todo', 'Dev in progress');
    expect(r.entering).toBe(true);
    expect(r.laneId).toBe('dev');
  });

  it('denies entering work lane when estimate pending', () => {
    const ctx: RuleEvaluationContext = {
      project: baseProject,
      issue: { status: 'Dev in progress' },
      action: 'issue.enter_work_lane',
      userId: 'u1',
      memberPermissions: [],
      payload: { enteringWorkLane: true, lanePending: true },
    };
    const result = evaluateProjectRules(ctx);
    expect(result.allowed).toBe(false);
    expect(result.violations[0]?.message).toBe('Blocked');
  });

  it('allows when lane approved', () => {
    const ctx: RuleEvaluationContext = {
      project: baseProject,
      issue: { status: 'Dev in progress' },
      action: 'issue.enter_work_lane',
      userId: 'u1',
      memberPermissions: [],
      payload: { enteringWorkLane: true, lanePending: false },
    };
    const result = evaluateProjectRules(ctx);
    expect(result.allowed).toBe(true);
  });
});

describe('conditions on who is acting (AUT-94)', () => {
  const run = (conditions: IProjectRule['conditions'], actor: Partial<RuleActor>) =>
    evaluateProjectRules({
      project: { projectRules: [{ id: 'r', name: 'Own issues', enabled: true, order: 0, mode: 'enforce', trigger: 'issue.updated', conditions, actions: [{ type: 'deny', message: 'No' }] }] },
      issue: {},
      action: 'issue.update',
      userId: 'u1',
      memberPermissions: [],
      actor: { isAssignee: false, isReporter: false, isLead: false, designation: null, level: null, ...actor },
    }).allowed;

  it.each(['isAssignee', 'isReporter', 'isLead'] as const)('tests %s', (key) => {
    const rule: IProjectRule['conditions'] = [{ field: `actor.${key}`, op: 'eq', value: false }];
    expect(run(rule, { [key]: false })).toBe(false);
    expect(run(rule, { [key]: true })).toBe(true);
  });

  it('tests designation and level against a list, ignoring case', () => {
    const designation: IProjectRule['conditions'] = [{ field: 'actor.designation', op: 'in', value: ['intern', 'junior_dev'] }];
    expect(run(designation, { designation: 'junior_dev' })).toBe(false);
    expect(run(designation, { designation: 'lead' })).toBe(true);
    expect(run(designation, { designation: null })).toBe(true);
    expect(run([{ field: 'actor.level', op: 'in', value: ['Junior'] }], { level: 'junior' })).toBe(false);
    expect(run([{ field: 'actor.designation', op: 'in', value: [] }], { designation: 'intern' })).toBe(true);
  });
});

describe('conditions on a person field (AUT-222)', () => {
  const jo = new mongoose.Types.ObjectId();
  const run = (op: 'eq' | 'neq', assignee: unknown) =>
    evaluateProjectRules({
      project: { projectRules: [{ id: 'r', name: 'Jo', enabled: true, order: 0, mode: 'enforce', trigger: 'issue.updated', conditions: [{ field: 'issue.assignee', op, value: String(jo) }], actions: [{ type: 'deny', message: 'No' }] }] },
      issue: { assignee },
      action: 'issue.update',
      userId: 'u1',
      memberPermissions: [],
    }).allowed;

  it('matches an ObjectId assignee against the id saved as text', () => {
    expect(run('eq', jo)).toBe(false);
    expect(run('eq', new mongoose.Types.ObjectId())).toBe(true);
    expect(run('eq', null)).toBe(true);
    expect(run('neq', jo)).toBe(true);
    expect(run('neq', new mongoose.Types.ObjectId())).toBe(false);
  });

  it('matches a populated assignee and a plain text id', () => {
    expect(run('eq', { _id: jo, name: 'Jo' })).toBe(false);
    expect(run('eq', String(jo))).toBe(false);
  });

  it('still compares other values strictly', () => {
    const rule = (value: unknown, issue: Record<string, unknown>) =>
      evaluateProjectRules({
        project: { projectRules: [{ id: 'r', name: 'x', enabled: true, order: 0, mode: 'enforce', trigger: 'issue.updated', conditions: [{ field: 'issue.storyPoints', op: 'eq', value }], actions: [{ type: 'deny', message: 'No' }] }] },
        issue,
        action: 'issue.update',
        userId: 'u1',
        memberPermissions: [],
      }).allowed;
    expect(rule(3, { storyPoints: 3 })).toBe(false);
    expect(rule('3', { storyPoints: 3 })).toBe(true);
  });
});
