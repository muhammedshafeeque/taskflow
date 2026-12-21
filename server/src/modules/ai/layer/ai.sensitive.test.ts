import { Redactor, closedPath } from './ai.sensitive';

const masked = (text: string) => new Redactor().mask(text);

describe('what never reaches an AI provider (AUT-111)', () => {
  it('takes sensitive fields out of records, wherever they are', () => {
    const r = new Redactor(['marginPercent']);
    const out = r.strip({
      name: 'Nia', annualCtc: 90000, hourlyCostRate: 45, department: 'Dev', payroll: { net: 5000 }, leave: [{ type: 'Sick', from: '2026-12-01', reason: 'Flu' }],
      bank: { accountNumber: '123', ifscCode: 'HDFC0001234' }, passportNumber: 'X1234567', personalEmail: 'nia@home.test', margin_percent: 12, expectedSalary: null,
      deals: [{ value: 1000, currency: 'USD', status: 'won' }], projects: [{ projectId: 'p', labourCost: 300 }], team: [{ userId: 'u', labourCost: 300 }],
    });
    const text = JSON.stringify(out);
    for (const secret of ['90000', '45', '5000', 'Sick', 'Flu', '"123"', 'HDFC', 'X1234567', 'nia@home', '12}']) expect(text).not.toContain(secret);
    expect(out).toMatchObject({ name: 'Nia', department: 'Dev', expectedSalary: null, deals: [{ value: 1000, currency: 'USD', status: 'won' }], projects: [{ labourCost: 300 }], leave: [{ from: '2026-12-01' }] });
    expect(out.team[0].labourCost).toMatch(/not shared with AI: pay/);
    expect(r.counts).toEqual({ pay: 4, bank: 2, id: 1, health: 2, contact: 1, custom: 1 });
  });

  it('knows fields and places that are sensitive only there', () => {
    const r = new Redactor();
    expect([r.kindOf('type', '/hrms/leave'), r.kindOf('leave.type'), r.kindOf('type', '/issues'), r.kindOf('number', '/billing/invoices'), r.kindOf('status', '/hrms/leave')]).toEqual(['health', 'health', null, null, null]);
    expect(['/hrms/payroll/runs?x=1', '/hrms/employees/1/bank-details', '/hrms/cases', '/guard/alerts', '/hrms/employees', '/crm/deals', '/resources/engagement'].map(closedPath)).toEqual(['pay', 'bank', 'grievance', 'grievance', null, null, null]);
  });

  it('replaces private details in text and puts them back', () => {
    const r = new Redactor();
    const text = 'Mail ana@x.test or call +91 98765 43210. Her salary is USD 85,000 to 95,000 per year, IBAN DE89 3704 0044 0532 0130 00, PAN ABCDE1234F, card 4111 1111 1111 1111. Again: ana@x.test.';
    const out = r.mask(text);
    expect(out).toBe('Mail [email-1] or call [phone-1]. Her salary is [amount-1] per year, IBAN [iban-1], PAN [id-1], card [card-1]. Again: [email-1].');
    expect(r.restore(out)).toBe(text);
    expect(r.restore({ to: ['[email-1]'], n: 1, other: '[email-9]' })).toEqual({ to: ['ana@x.test'], n: 1, other: '[email-9]' });
  });

  it('holds back pay in many wordings', () => {
    for (const t of ['CTC: ₹18 LPA', 'salary hike to 75k', 'offered 90,000 USD salary', 'net pay was 4,250.50', 'wage of $22', 'We pay a 60,000 base salary']) expect(masked(t)).toMatch(/\[amount-1\]/);
    for (const t of ['CTC: ₹18 LPA', 'salary hike to 75k', 'net pay was 4,250.50']) expect(masked(t)).not.toMatch(/18|75|250/);
  });

  it('leaves ids, dates, amounts, versions and numbers of records alone', () => {
    for (const t of [
      '{"_id":"64b7f0c2a1d3e4f5a6b7c8d9","x":1702900000000,"dueDate":"2026-12-19T10:00:00.000Z"}', '{"_id":"123456789012345678901234"}', 'APP-1234 due 2026-12-19', 'From 2026-12-01 to 2026-12-31', 'INV-2026-000123', 'The invoice total is 12,500.00 USD',
      'v10.2.3', 'Salary review on 2026-12-19', '550e8400-e29b-41d4-a716-446655440000', 'account manager since 2019',
    ]) expect(masked(t)).toBe(t);
  });
});
