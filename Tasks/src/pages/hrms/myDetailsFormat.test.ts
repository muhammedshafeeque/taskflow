import { changeWho, valueText } from './myDetailsFormat';
import type { DetailChange, DetailValues } from '../../lib/api';

const d: DetailValues = {
  phone: '+91 98765 43210',
  personalEmail: '',
  emergencyContact: { name: 'Sam', relationship: 'Brother', phone: '+1 555 0100' },
  address: null,
  maritalStatus: 'married',
  legalName: '',
  idNumbers: [{ type: 'PAN', number: '••••234F' }],
  bank: { accountName: 'Jo', accountNumber: '••••3333', bankName: 'HDFC', routingType: 'ifsc', routingCode: 'HDFC0001234', branch: '' },
};

describe('my details format (AUT-184)', () => {
  it('writes each section on one line', () => {
    expect(valueText('emergencyContact', d)).toBe('Sam (Brother) +1 555 0100');
    expect(valueText('address', d)).toBe('');
    expect(valueText('maritalStatus', d)).toBe('Married');
    expect(valueText('idNumbers', d)).toBe('PAN ••••234F');
    expect(valueText('bank', d)).toBe('Jo · ••••3333 · HDFC · HDFC0001234');
  });

  it('says who made a change', () => {
    const base = { _id: '1', employeeId: 'e', section: 'address', from: '', to: '', createdAt: '' } as const;
    expect(changeWho({ ...base, mode: 'direct', state: 'applied', requestedBy: { _id: 'u', name: 'Jo' } } as DetailChange)).toBe('Jo');
    expect(changeWho({ ...base, mode: 'approval', state: 'applied', requestedBy: { _id: 'u', name: 'Jo' }, decidedBy: { _id: 'h', name: 'Hana' } } as DetailChange)).toBe('Jo, approved by Hana');
    expect(changeWho({ ...base, mode: 'hr', state: 'applied', decidedBy: { _id: 'h', name: 'Hana' } } as DetailChange)).toBe('HR (Hana)');
  });
});
