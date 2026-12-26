import mongoose, { Schema } from 'mongoose';
import { legalEntityPlugin } from '../../core/legalEntity.plugin';

/**
 * A salary component, applied to each employee's monthly CTC.
 * `percent_of_ctc` / `percent_of_basic` take `value` as a percentage; `fixed` is an amount.
 * The earning named "Basic" (case-insensitive) is the base for `percent_of_basic`.
 */
export type PayComponent = {
  name: string;
  kind: 'earning' | 'deduction';
  calc: 'fixed' | 'percent_of_ctc' | 'percent_of_basic';
  value: number;
};

export const DEFAULT_COMPONENTS: PayComponent[] = [
  { name: 'Basic', kind: 'earning', calc: 'percent_of_ctc', value: 50 },
  { name: 'HRA', kind: 'earning', calc: 'percent_of_basic', value: 40 },
  { name: 'Special allowance', kind: 'earning', calc: 'percent_of_ctc', value: 30 },
];

const componentSchema = new Schema<PayComponent>(
  {
    name: { type: String, required: true, trim: true },
    kind: { type: String, enum: ['earning', 'deduction'], required: true },
    calc: { type: String, enum: ['fixed', 'percent_of_ctc', 'percent_of_basic'], required: true },
    value: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const payrollSettingsSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    components: { type: [componentSchema], default: DEFAULT_COMPONENTS },
    /** Working days used to pro-rate loss of pay (unpaid leave / absences). */
    workingDaysPerMonth: { type: Number, default: 22, min: 1, max: 31 },
    /** Overtime pay (AUT-57). */
    overtime: {
      type: new Schema(
        {
          /** Pay multiplier for overtime on a working day, e.g. 1.5×. */
          rate: { type: Number, default: 1.5, min: 0 },
          /** Multiplier for overtime on a day off (their shift or the weekend) or a holiday. */
          offDayRate: { type: Number, default: 2, min: 0 },
          /** Hourly pay: from salary (monthly CTC ÷ working days ÷ hours per day) or the employee's hourly cost rate. */
          basis: { type: String, enum: ['salary', 'hourly_cost'], default: 'salary' },
          hoursPerDay: { type: Number, default: 8, min: 1, max: 24 },
          /** Most overtime one person can claim for one day, in minutes. */
          maxMinutesPerDay: { type: Number, default: 480, min: 15, max: 1440 },
          /** Whether people may take comp-off instead of pay. */
          allowCompOff: { type: Boolean, default: true },
        },
        { _id: false }
      ),
      default: () => ({}),
    },
    /** Salary advances and loans (AUT-187): who may ask, how much and over how long. */
    loans: {
      type: new Schema(
        {
          enabled: { type: Boolean, default: true },
          maxInstalments: { type: Number, default: 12, min: 1, max: 60 },
          afterProbationOnly: { type: Boolean, default: true },
          interestRate: { type: Number, default: 0, min: 0, max: 100 },
          /** Most anyone may owe, in months of net pay; a line per level, and one with no level for everyone else. */
          limits: { type: [new Schema({ level: { type: String, default: '' }, maxMonthsOfPay: { type: Number, min: 0, max: 60 } }, { _id: false })], default: undefined },
        },
        { _id: false }
      ),
      default: () => ({}),
    },
  },
  { timestamps: true }
);

export const OVERTIME_DEFAULTS = { rate: 1.5, offDayRate: 2, basis: 'salary' as const, hoursPerDay: 8, maxMinutesPerDay: 480, allowCompOff: true };
export type OvertimeSettings = typeof OVERTIME_DEFAULTS | { rate: number; offDayRate: number; basis: 'salary' | 'hourly_cost'; hoursPerDay: number; maxMinutesPerDay: number; allowCompOff: boolean };

export const HrmsPayrollSettings = mongoose.model('HrmsPayrollSettings', payrollSettingsSchema);

const lineSchema = new Schema({ name: String, amount: Number }, { _id: false });

const payslipSchema = new Schema(
  {
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true },
    name: String,
    employeeCode: String,
    department: String,
    designation: String,
    currency: String,
    monthlyCtc: Number,
    workingDays: Number,
    lopDays: { type: Number, default: 0 },
    /** Working days (on the payroll basis) before joining or after leaving that month. */
    daysNotEmployed: { type: Number, default: 0 },
    earnings: { type: [lineSchema], default: [] },
    deductions: { type: [lineSchema], default: [] },
    /** Approved sales commission paid in this run (shown as earnings); `paid` false when in another currency. */
    commissions: {
      type: [new Schema({ entryId: Schema.Types.ObjectId, name: String, amount: Number, currency: String, paid: Boolean }, { _id: false })],
      default: [],
    },
    /** Approved overtime paid in this run (AUT-57), also listed in earnings. */
    overtime: {
      type: [new Schema({ overtimeId: Schema.Types.ObjectId, workDate: Date, minutes: Number, rate: Number, hourly: Number, amount: Number }, { _id: false })],
      default: [],
    },
    /** Instalments of advances and loans taken back by this run (AUT-187), also listed in deductions. */
    loanRecoveries: {
      type: [new Schema({ loanId: Schema.Types.ObjectId, number: String, amount: Number, interest: Number }, { _id: false })],
      default: [],
    },
    /** Manual one-off lines for this month (bonus, reimbursement…). Advances and loans are recovered on their own. */
    adjustments: { type: [new Schema({ name: String, amount: Number, kind: { type: String, enum: ['earning', 'deduction'] } }, { _id: false })], default: [] },
    /** Statutory deductions and employer contributions worked out from HR's rules (AUT-59). */
    statutory: {
      type: [new Schema({ ruleId: Schema.Types.ObjectId, code: String, name: String, base: Number, employee: Number, employer: Number }, { _id: false })],
      default: [],
    },
    /** How this month's income tax was worked out from the person's declaration (AUT-186). */
    taxProjection: {
      type: new Schema(
        { taxYear: String, regime: String, projectedGross: Number, standardDeduction: Number, deductions: Number, taxable: Number, annualTax: Number, deductedSoFar: Number, monthsLeft: Number, thisMonth: Number },
        { _id: false }
      ),
      default: undefined,
    },
    /** Employer contributions: a cost to the company, not taken from pay. */
    employerContributions: { type: Number, default: 0 },
    gross: Number,
    totalDeductions: Number,
    net: Number,
  },
  { _id: false }
);

const payrollRunSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    /** "YYYY-MM" */
    period: { type: String, required: true },
    status: { type: String, enum: ['draft', 'finalized', 'paid'], default: 'draft' },
    payslips: { type: [payslipSchema], default: [] },
    /** Main currency only, head count included; see totalsByCurrency for every currency. */
    totals: {
      currency: String,
      gross: { type: Number, default: 0 },
      deductions: { type: Number, default: 0 },
      net: { type: Number, default: 0 },
      employer: { type: Number, default: 0 },
      employees: { type: Number, default: 0 },
    },
    totalsByCurrency: {
      type: [new Schema({ currency: String, gross: Number, deductions: Number, net: Number, employer: Number, employees: Number }, { _id: false })],
      default: [],
    },
    /** How the run was paid (AUT-60): the bank file used, or another way, and who said so. */
    payment: {
      type: new Schema(
        {
          method: { type: String, enum: ['bank_file', 'other'] },
          /** The files used: one per currency when a run pays in several. */
          files: {
            type: [
              new Schema(
                { bankFileId: { type: Schema.Types.ObjectId, ref: 'HrmsBankFile' }, fileName: String, sha256: String, currency: String, employees: Number, total: Number },
                { _id: false }
              ),
            ],
            default: [],
          },
          note: String,
          recordedBy: { type: Schema.Types.ObjectId, ref: 'User' },
          recordedAt: Date,
        },
        { _id: false }
      ),
      default: null,
    },
    /** The statutory rules the draft was worked out with (AUT-59); finalizing needs them unchanged. */
    statutoryRulesHash: { type: String, default: '' },
    /** Who generated or last recalculated the draft; they can't also approve it (AUT-43). */
    preparedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    preparedAt: Date,
    finalizedAt: Date,
    finalizedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    paidAt: Date,
  },
  { timestamps: true }
);
payrollRunSchema.index({ taskflowOrganizationId: 1, period: 1 }, { unique: true });

// The legal entity that issues it (AUT-195).
payrollRunSchema.plugin(legalEntityPlugin, {});
export const HrmsPayrollRun = mongoose.model('HrmsPayrollRun', payrollRunSchema);
