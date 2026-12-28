jest.mock('../auditLogs/logAudit', () => ({ logAudit: jest.fn() }));
import { cleanRules, PROJECT_HEALTH_DEFAULTS, projectHealthOf, rulesForProject } from './healthRules';

const base = { total: 20, open: 20, dated: 20, overdue: 0, completedRecently: 3, lateMilestones: 0 };

describe('project health (AUT-243)', () => {
  it('gives today’s results with the defaults, with the reason', () => {
    expect(projectHealthOf({ ...base, overdue: 6 }, PROJECT_HEALTH_DEFAULTS)).toEqual({ health: 'off_track', reason: 'Off track: 6 of 20 dated issues are overdue (over 25%)' });
    expect(projectHealthOf({ ...base, overdue: 5 }, PROJECT_HEALTH_DEFAULTS)).toEqual({ health: 'at_risk', reason: 'At risk: 5 issues overdue' });
    expect(projectHealthOf({ ...base, lateMilestones: 1 }, PROJECT_HEALTH_DEFAULTS).health).toBe('off_track');
    expect(projectHealthOf({ ...base, completedRecently: 0 }, PROJECT_HEALTH_DEFAULTS)).toEqual({ health: 'at_risk', reason: 'At risk: nothing completed in 14 days' });
    expect(projectHealthOf(base, PROJECT_HEALTH_DEFAULTS)).toEqual({ health: 'on_track', reason: 'On track' });
    expect(projectHealthOf({ ...base, open: 0 }, PROJECT_HEALTH_DEFAULTS).health).toBe('idle');
    expect(projectHealthOf({ ...base, planHealth: 'off_track' }, PROJECT_HEALTH_DEFAULTS).health).toBe('off_track');
  });

  it('follows a workspace change', () => {
    const rules = { ...PROJECT_HEALTH_DEFAULTS, overdueSharePct: 50, anyOverdueAtRisk: false, lateMilestoneOffTrack: false };
    expect(projectHealthOf({ ...base, overdue: 8 }, rules)).toEqual({ health: 'on_track', reason: 'On track' });
    expect(projectHealthOf({ ...base, lateMilestones: 2 }, rules).health).toBe('on_track');
    expect(projectHealthOf({ ...base, overdue: 11 }, rules).reason).toBe('Off track: 11 of 20 dated issues are overdue (over 50%)');
  });

  it('a project’s own rules win over the workspace’s', () => {
    const workspace = { ...PROJECT_HEALTH_DEFAULTS, noProgressDays: 21 };
    expect(rulesForProject(workspace, { healthRules: { noProgressDays: 30 } }).noProgressDays).toBe(30);
    expect(rulesForProject(workspace, { healthRules: { anyOverdueAtRisk: false } })).toEqual({ ...workspace, anyOverdueAtRisk: false });
    expect(rulesForProject(workspace, null)).toEqual(workspace);
  });

  it('stores only values that differ from the default', () => {
    expect(cleanRules({ noProgressDays: 14, anyOverdueAtRisk: false }, PROJECT_HEALTH_DEFAULTS)).toEqual({ anyOverdueAtRisk: false });
    expect(cleanRules({ noProgressDays: null }, PROJECT_HEALTH_DEFAULTS, { noProgressDays: 30 })).toEqual({});
    expect(() => cleanRules({ noProgressDays: 0 }, PROJECT_HEALTH_DEFAULTS)).toThrow('from 1 to 180');
  });
});
