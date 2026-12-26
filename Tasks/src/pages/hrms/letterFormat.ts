import type { HrLetter, LetterKind } from '../../lib/api';

/** Labels for HR letters (AUT-185). The field list matches the server's. */
export const LETTER_FIELDS = ['name', 'employeeCode', 'designation', 'department', 'level', 'joiningDate', 'lastWorkingDay', 'manager', 'address', 'company', 'companyAddress', 'today', 'effectiveDate', 'purpose', 'letterNumber', 'signatoryName', 'signatoryTitle', 'currency', 'annualCtc', 'monthlyCtc'];

const KIND: Record<LetterKind, string> = {
  experience: 'Experience letter',
  relieving: 'Relieving letter',
  salary_certificate: 'Salary certificate',
  address_proof: 'Address proof',
  employment: 'Employment certificate',
  visa: 'Visa letter',
  promotion: 'Promotion letter',
  other: 'Other letter',
};
export const kindLabel = (k: LetterKind) => KIND[k] ?? 'Letter';

export const LETTER_STATE: Record<HrLetter['status'], string> = { requested: 'Asked for', issued: 'Issued', rejected: 'Turned down', cancelled: 'Cancelled', revoked: 'Withdrawn' };
export const LETTER_TONE: Record<HrLetter['status'], 'green' | 'amber' | 'red' | 'slate'> = { requested: 'amber', issued: 'green', rejected: 'red', cancelled: 'slate', revoked: 'red' };
