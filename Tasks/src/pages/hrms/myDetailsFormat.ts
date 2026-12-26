import type { DetailChange, DetailMode, DetailSection, DetailValues } from '../../lib/api';

/** Labels and one-line values for My details (AUT-184). Numbers come from the server already masked. */
export const SECTION_LABEL: Record<DetailSection, string> = {
  phone: 'Phone',
  personalEmail: 'Personal email',
  emergencyContact: 'Emergency contact',
  address: 'Address',
  maritalStatus: 'Marital status',
  legalName: 'Legal name',
  idNumbers: 'ID numbers',
  bank: 'Bank account',
};
export const SECTION_ORDER: DetailSection[] = ['phone', 'personalEmail', 'emergencyContact', 'address', 'maritalStatus', 'legalName', 'idNumbers', 'bank'];

export const MODE_LABEL: Record<DetailMode, string> = { direct: 'Saves at once', approval: 'HR approves changes', hr_only: 'Changed by HR' };

export const CHANGE_TONE: Record<DetailChange['state'], 'green' | 'amber' | 'red' | 'slate'> = { applied: 'green', pending: 'amber', rejected: 'red', cancelled: 'slate' };
export const CHANGE_STATE: Record<DetailChange['state'], string> = { applied: 'Saved', pending: 'Waiting for HR', rejected: 'Rejected', cancelled: 'Cancelled' };

export function valueText(section: DetailSection, d: DetailValues): string {
  switch (section) {
    case 'emergencyContact':
      return d.emergencyContact ? [d.emergencyContact.name, d.emergencyContact.relationship && `(${d.emergencyContact.relationship})`, d.emergencyContact.phone].filter(Boolean).join(' ') : '';
    case 'address':
      return d.address ? [d.address.line1, d.address.line2, d.address.city, d.address.state, d.address.postalCode, d.address.country].filter(Boolean).join(', ') : '';
    case 'idNumbers':
      return d.idNumbers.map((x) => `${x.type} ${x.number}`).join(', ');
    case 'bank':
      return d.bank ? [d.bank.accountName, d.bank.accountNumber, d.bank.bankName, d.bank.routingCode].filter(Boolean).join(' · ') : '';
    case 'maritalStatus':
      return d.maritalStatus ? d.maritalStatus[0].toUpperCase() + d.maritalStatus.slice(1) : '';
    default:
      return String(d[section] ?? '');
  }
}

/** Who made a change, for the history: the person, HR, or the person then HR. */
export function changeWho(c: DetailChange): string {
  const name = (v: DetailChange['decidedBy']) => (v && typeof v === 'object' ? v.name : '');
  if (c.mode === 'hr') return `HR${name(c.decidedBy) ? ` (${name(c.decidedBy)})` : ''}`;
  if (c.mode === 'direct') return name(c.requestedBy) || 'Employee';
  return [name(c.requestedBy) || 'Employee', name(c.decidedBy) && `${c.state === 'applied' ? 'approved' : c.state} by ${name(c.decidedBy)}`].filter(Boolean).join(', ');
}
