import mongoose, { Schema } from 'mongoose';

const orgRef = { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true } as const;

/**
 * Where an employee's salary is paid (AUT-60). Kept apart from the employee record, so no screen or API that shows
 * employees can show it: only people with pay rights read it, through its own endpoints. The account number and
 * IBAN are encrypted at rest; `last4` is kept for masked display.
 */
export interface IHrmsBankAccount {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  accountName: string;
  accountNumberEnc: string;
  ibanEnc?: string;
  last4: string;
  /** IFSC, sort code, ABA routing number, BSB, SWIFT/BIC… */
  routingType: 'ifsc' | 'sort_code' | 'aba' | 'bsb' | 'swift' | 'other';
  routingCode: string;
  bankName?: string;
  branch?: string;
  updatedBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const accountSchema = new Schema<IHrmsBankAccount>(
  {
    taskflowOrganizationId: orgRef,
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, unique: true },
    accountName: { type: String, required: true, trim: true },
    accountNumberEnc: { type: String, required: true },
    ibanEnc: { type: String },
    last4: { type: String, required: true },
    routingType: { type: String, enum: ['ifsc', 'sort_code', 'aba', 'bsb', 'swift', 'other'], default: 'other' },
    routingCode: { type: String, default: '', trim: true },
    bankName: { type: String, trim: true },
    branch: { type: String, trim: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const HrmsBankAccount = mongoose.model<IHrmsBankAccount>('HrmsBankAccount', accountSchema);

export const BANK_FILE_FIELDS = [
  'employeeCode',
  'employeeName',
  'email',
  'accountName',
  'accountNumber',
  'iban',
  'routingCode',
  'routingType',
  'bankName',
  'branch',
  'amount',
  'currency',
  'period',
  'paymentDate',
  'reference',
  'text',
] as const;
export type BankFileField = (typeof BANK_FILE_FIELDS)[number];

/**
 * A bank payment file layout HR sets up for their bank (AUT-60): delimiter, header row, and the columns in order.
 * The built-in generic CSV is always there; banks' own templates are added as formats.
 */
export interface IHrmsBankFileFormat {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  name: string;
  delimiter: ',' | ';' | '\t' | '|';
  header: boolean;
  columns: Array<{ header: string; field: BankFileField; value?: string }>;
  /** Decimal places for amounts; 0 for banks that want whole units. */
  amountDecimals: number;
  /** How dates are written: YYYY-MM-DD, DD/MM/YYYY, MM/DD/YYYY or YYYYMMDD. */
  dateFormat: 'YYYY-MM-DD' | 'DD/MM/YYYY' | 'MM/DD/YYYY' | 'YYYYMMDD';
  /** Payment reference; {period}, {code} and {name} are filled in. */
  referenceTemplate: string;
  fileExtension: 'csv' | 'txt';
  createdAt: Date;
  updatedAt: Date;
}

const formatSchema = new Schema<IHrmsBankFileFormat>(
  {
    taskflowOrganizationId: orgRef,
    name: { type: String, required: true, trim: true },
    delimiter: { type: String, enum: [',', ';', '\t', '|'], default: ',' },
    header: { type: Boolean, default: true },
    columns: {
      type: [new Schema({ header: { type: String, default: '' }, field: { type: String, enum: BANK_FILE_FIELDS, required: true }, value: String }, { _id: false })],
      default: [],
    },
    amountDecimals: { type: Number, default: 2, min: 0, max: 3 },
    dateFormat: { type: String, enum: ['YYYY-MM-DD', 'DD/MM/YYYY', 'MM/DD/YYYY', 'YYYYMMDD'], default: 'YYYY-MM-DD' },
    referenceTemplate: { type: String, default: 'Salary {period}' },
    fileExtension: { type: String, enum: ['csv', 'txt'], default: 'csv' },
  },
  { timestamps: true }
);
formatSchema.index({ taskflowOrganizationId: 1, name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });
export const HrmsBankFileFormat = mongoose.model<IHrmsBankFileFormat>('HrmsBankFileFormat', formatSchema);

/** A bank payment file made for a run: what was in it (not the file itself), so paying can say which file was used. */
export interface IHrmsBankFile {
  _id: mongoose.Types.ObjectId;
  taskflowOrganizationId: mongoose.Types.ObjectId;
  runId: mongoose.Types.ObjectId;
  period: string;
  formatId?: mongoose.Types.ObjectId | null;
  formatName: string;
  fileName: string;
  sha256: string;
  currency: string;
  paymentDate: Date;
  employees: number;
  total: number;
  /** People left out: no bank details, or paid in another currency. */
  excluded: Array<{ employeeId: mongoose.Types.ObjectId; name: string; reason: string }>;
  createdBy: mongoose.Types.ObjectId;
  createdAt: Date;
}

const fileSchema = new Schema<IHrmsBankFile>(
  {
    taskflowOrganizationId: orgRef,
    runId: { type: Schema.Types.ObjectId, ref: 'HrmsPayrollRun', required: true, index: true },
    period: { type: String, required: true },
    formatId: { type: Schema.Types.ObjectId, ref: 'HrmsBankFileFormat', default: null },
    formatName: { type: String, required: true },
    fileName: { type: String, required: true },
    sha256: { type: String, required: true },
    currency: { type: String, required: true },
    paymentDate: { type: Date, required: true },
    employees: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    excluded: { type: [new Schema({ employeeId: Schema.Types.ObjectId, name: String, reason: String }, { _id: false })], default: [] },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
export const HrmsBankFile = mongoose.model<IHrmsBankFile>('HrmsBankFile', fileSchema);
