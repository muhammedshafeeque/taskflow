import type { BankDetailsInput, BankFileField, BankFileFormat, BankFileRecord, BankRoutingType } from '../../lib/api';

/** Labels and helpers for bank details and bank payment files (AUT-60). */

export const ROUTING_LABEL: Record<BankRoutingType, string> = {
  ifsc: 'IFSC',
  sort_code: 'Sort code',
  aba: 'ABA routing number',
  bsb: 'BSB',
  swift: 'SWIFT / BIC',
  other: 'Other bank code',
};

export const ROUTING_PLACEHOLDER: Record<BankRoutingType, string> = {
  ifsc: 'HDFC0001234',
  sort_code: '12-34-56',
  aba: '021000021',
  bsb: '062-000',
  swift: 'DEUTDEFF',
  other: 'Optional',
};

export const FIELD_LABEL: Record<BankFileField, string> = {
  employeeCode: 'Employee code',
  employeeName: 'Employee name',
  email: 'Email',
  accountName: 'Account name',
  accountNumber: 'Account number',
  iban: 'IBAN',
  routingCode: 'Bank code (IFSC, sort code…)',
  routingType: 'Bank code type',
  bankName: 'Bank name',
  branch: 'Branch',
  amount: 'Amount (net pay)',
  currency: 'Currency',
  period: 'Pay period',
  paymentDate: 'Payment date',
  reference: 'Reference',
  text: 'Fixed text',
};

export const DELIMITER_LABEL: Record<BankFileFormat['delimiter'], string> = {
  ',': 'Comma',
  ';': 'Semicolon',
  '\t': 'Tab',
  '|': 'Pipe',
};

export function blankBankDetails(): BankDetailsInput {
  return { accountName: '', accountNumber: '', iban: '', routingType: 'ifsc', routingCode: '', bankName: '', branch: '' };
}

export function blankBankFormat(): BankFileFormat {
  return {
    name: '',
    delimiter: ',',
    header: true,
    columns: [
      { header: 'Account number', field: 'accountNumber' },
      { header: 'Bank code', field: 'routingCode' },
      { header: 'Name', field: 'accountName' },
      { header: 'Amount', field: 'amount' },
      { header: 'Reference', field: 'reference' },
    ],
    amountDecimals: 2,
    dateFormat: 'YYYY-MM-DD',
    referenceTemplate: 'Salary {period}',
    fileExtension: 'csv',
  };
}

export function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The newest file made for each currency: what "Mark paid" picks by default. */
export function latestFilePerCurrency(files: BankFileRecord[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of [...files].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) out[f.currency] = f._id;
  return out;
}

/**
 * Save the file exactly as the server made it (no byte-order mark), so it matches the fingerprint recorded for it
 * and banks that reject a BOM accept it.
 */
export function downloadText(fileName: string, content: string, mimeType: string) {
  const url = URL.createObjectURL(new Blob([content], { type: `${mimeType};charset=utf-8` }));
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
