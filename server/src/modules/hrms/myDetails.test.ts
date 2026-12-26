import { DETAIL_POLICY_DEFAULTS, cleanDetailPolicy, cleanDetailValue, describeDetail, nearPayroll } from './myDetails';

describe('my details rules (AUT-184)', () => {
  it('keeps the defaults and refuses a bank account that saves without approval', () => {
    expect(cleanDetailPolicy({})).toEqual(DETAIL_POLICY_DEFAULTS);
    expect(cleanDetailPolicy({ address: 'direct', idNumbers: 'hr_only' })).toMatchObject({ address: 'direct', idNumbers: 'hr_only', phone: 'direct' });
    expect(() => cleanDetailPolicy({ bank: 'direct' })).toThrow('always needs HR approval');
    expect(() => cleanDetailPolicy({ phone: 'maybe' })).toThrow('choose direct');
  });

  it('checks each section', () => {
    expect(cleanDetailValue('phone', ' +91 98765 43210 ')).toBe('+91 98765 43210');
    expect(() => cleanDetailValue('phone', 'call me')).toThrow();
    expect(cleanDetailValue('personalEmail', 'Jo@Example.com')).toBe('jo@example.com');
    expect(() => cleanDetailValue('emergencyContact', { name: 'Sam' })).toThrow('name and a phone');
    expect(() => cleanDetailValue('address', { line1: '12 Main St' })).toThrow('city and the country');
    expect(() => cleanDetailValue('maritalStatus', 'complicated')).toThrow();
    expect(() => cleanDetailValue('idNumbers', [{ type: 'PAN', number: 'ABCDE1234F' }, { type: 'pan', number: 'X1234' }])).toThrow('listed twice');
  });

  it('masks ID and account numbers in history lines', () => {
    expect(describeDetail('idNumbers', [{ type: 'PAN', number: 'ABCDE1234F' }])).toBe('PAN ••••234F');
    expect(describeDetail('bank', { accountName: 'Jo Lee', accountNumber: '001234567890', bankName: 'HDFC' })).toBe('Jo Lee · ••••7890 · HDFC');
    expect(describeDetail('address', null)).toBe('—');
    expect(describeDetail('emergencyContact', { name: 'Sam', relationship: 'Brother', phone: '+1 555 0100' })).toBe('Sam (Brother) +1 555 0100');
  });

  it('flags bank changes while a run is open or near the end of the month', () => {
    expect(nearPayroll(new Date('2026-03-10T10:00:00Z'), 5, { period: '2026-02', status: 'finalized' })).toContain('finalized and not yet paid');
    expect(nearPayroll(new Date('2026-03-28T10:00:00Z'), 5, null)).toContain('3 days before the end');
    expect(nearPayroll(new Date('2026-03-31T10:00:00Z'), 5, null)).toContain('last day');
    expect(nearPayroll(new Date('2026-03-10T10:00:00Z'), 5, null)).toBeNull();
    expect(nearPayroll(new Date('2026-03-31T10:00:00Z'), 0, null)).toBeNull();
  });
});
