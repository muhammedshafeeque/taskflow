import { matchMyCommands, MY_COMMANDS } from './myWorkspaceCommands';

const everyone = { role: 'user', permissions: ['taskflow.self.profile.read', 'taskflow.self.leave.apply', 'taskflow.self.attendance.mark', 'taskflow.self.payslip.read', 'taskflow.self.expense.claim', 'taskflow.self.asset.read', 'taskflow.self.directory.read'] };
const top = (q: string, user: Parameters<typeof matchMyCommands>[1] = everyone) => matchMyCommands(q, user).map((c) => c.label);

describe('My Workspace in search (AUT-406)', () => {
  it('covers every page except My team, and the five actions', () => {
    const labels = MY_COMMANDS.map((c) => c.label);
    for (const l of ['Overview', 'Leave', 'Holidays', 'Payslips', 'Expense claims', 'Apply for leave', 'Clock in / out', 'Request correction', 'Work from home', 'New expense claim']) expect(labels).toContain(l);
    expect(labels).not.toContain('My team');
  });

  it('finds pages by their names and by the other words people use', () => {
    expect(top('leave')[0]).toBe('Leave');
    expect(top('leave')).toContain('Apply for leave');
    expect(top('vacation')).toContain('Leave');
    expect(top('time off')).toContain('Leave');
    expect(top('salary')[0]).toBe('Payslips');
    expect(top('payslip')[0]).toBe('Payslips');
    expect(top('public holiday')[0]).toBe('Holidays');
    expect(top('holiday')).toContain('Holidays');
    expect(top('reimbursement')).toEqual(expect.arrayContaining(['Expense claims', 'New expense claim']));
    expect(top('clock in')[0]).toBe('Clock in / out');
  });

  it('opens the page or form, and sends nothing', () => {
    const byLabel = (l: string) => MY_COMMANDS.find((c) => c.label === l)!.to;
    expect(byLabel('Apply for leave')).toBe('/me/leave?apply=1');
    expect(byLabel('New expense claim')).toBe('/me/expenses?new=1');
    expect(byLabel('Work from home')).toBe('/me/attendance?request=wfh');
    expect(byLabel('Payslips')).toBe('/me/payslips');
  });

  it('shows only what the person may open, and needs two characters', () => {
    const directoryOnly = { role: 'user', permissions: ['taskflow.self.directory.read'] };
    expect(top('salary', directoryOnly)).toEqual([]);
    expect(top('leave', directoryOnly)).toEqual([]);
    expect(top('holiday', directoryOnly)).toContain('Holidays');
    expect(top('leave', { role: 'user', permissions: [] })).toEqual([]);
    expect(top('l')).toEqual([]);
  });
});
