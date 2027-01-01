import mongoose, { Schema } from 'mongoose';

const orgRef = { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true } as const;

/** Company-defined leave type (Casual, Sick, Earned, Unpaid, …). */
const leaveTypeSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    name: { type: String, required: true, trim: true },
    code: { type: String, required: true, trim: true, lowercase: true },
    /** Unpaid types count as loss of pay in payroll and have no balance. */
    paid: { type: Boolean, default: true },
    /** Days granted per leave year. */
    annualAllowance: { type: Number, default: 12, min: 0 },
    /** 'yearly' = full allowance on day one; 'monthly' = allowance/12 earned each month. */
    accrual: { type: String, enum: ['yearly', 'monthly'], default: 'yearly' },
    /** Unused days that roll into next year (0 = none). */
    carryForwardMax: { type: Number, default: 0, min: 0 },
    /** Allow going below zero (borrowing against future accrual). */
    allowNegative: { type: Boolean, default: false },
    active: { type: Boolean, default: true },
    color: { type: String },
    /**
     * Comp-off (AUT-55): the balance is only what approved comp-off claims earned (no yearly allowance, no carry
     * forward), and each claim's days expire this many days after the day worked (0 = never).
     */
    compOff: { type: Boolean, default: false },
    compOffExpiryDays: { type: Number, default: 90, min: 0, max: 3650 },
    /** Unused days are paid out in a leaver's full and final settlement (AUT-182), up to encashMaxDays (empty: all). */
    encashable: { type: Boolean, default: false },
    encashMaxDays: { type: Number, default: null, min: 0 },
  },
  { timestamps: true }
);
leaveTypeSchema.index({ taskflowOrganizationId: 1, code: 1 }, { unique: true });
export const HrmsLeaveType = mongoose.model('HrmsLeaveType', leaveTypeSchema);

/** Days taken per employee, leave type and leave year. Allocation is computed from the type. */
const leaveLedgerSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    leaveTypeId: { type: Schema.Types.ObjectId, ref: 'HrmsLeaveType', required: true },
    year: { type: Number, required: true },
    used: { type: Number, default: 0 },
    /** Manual +/- corrections by HR. */
    adjustment: { type: Number, default: 0 },
    carriedForward: { type: Number, default: 0 },
  },
  { timestamps: true }
);
leaveLedgerSchema.index({ employeeId: 1, leaveTypeId: 1, year: 1 }, { unique: true });
export const HrmsLeaveLedger = mongoose.model('HrmsLeaveLedger', leaveLedgerSchema);

/** Public / company holidays; `location` empty = applies everywhere. */
const holidaySchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    date: { type: Date, required: true },
    name: { type: String, required: true, trim: true },
    optional: { type: Boolean, default: false },
    location: { type: String, trim: true },
    /** Imported holidays (AUT-262): public, bank, optional or observance, as the source has it. */
    type: { type: String, enum: ['public', 'bank', 'optional', 'observance'] },
    /** Where an imported holiday came from: "holidays" (the shipped public holiday rules) or "csv". */
    source: { type: String },
    /** Stable id of the imported holiday, so importing again does not add it twice even after HR moves or renames it. */
    sourceKey: { type: String },
    /** Dates announced each year (holidays that follow the moon): shown as to be confirmed until HR moves or confirms them. */
    toBeConfirmed: { type: Boolean, default: false },
  },
  { timestamps: true }
);
holidaySchema.index({ taskflowOrganizationId: 1, date: 1 });
holidaySchema.index({ taskflowOrganizationId: 1, sourceKey: 1 }, { sparse: true });
export const HrmsHoliday = mongoose.model('HrmsHoliday', holidaySchema);

/** Per-workspace HR settings (weekends, leave year start, recruitment stages). */
const hrSettingsSchema = new Schema(
  {
    taskflowOrganizationId: { ...orgRef, unique: true },
    /** 0 = Sunday … 6 = Saturday */
    weekendDays: { type: [Number], default: [0, 6] },
    /** Month (1–12) the leave year starts. */
    leaveYearStartMonth: { type: Number, default: 1, min: 1, max: 12 },
    /** Days rejected or withdrawn applications are kept before they are purged; null keeps them (AUT-372). */
    candidateRetentionDays: { type: Number, default: null, min: 30, max: 3650 },
    recruitmentStages: {
      type: [String],
      default: ['Applied', 'Screening', 'Interview', 'Offer', 'Hired'],
    },
    /** Seniority levels the company uses, most junior first. */
    levels: { type: [String], default: ['Intern', 'Junior', 'Senior', 'Lead', 'Manager'] },
    /** Promotions, transfers and conversions need a second person to approve them. */
    jobChangeNeedsApproval: { type: Boolean, default: true },
    /** Weekday (0–6) to remind people with incomplete timesheets; null = off. */
    timesheetReminderWeekday: { type: Number, default: null, min: 0, max: 6 },
    expectedWeeklyHours: { type: Number, default: 40, min: 1, max: 80 },
    /** Timesheet suggestions (AUT-109): minutes each kind of activity is worth, and whether planned time fills the day. */
    timesheetDraft: {
      commit: { type: Number, default: 45, min: 0, max: 480 },
      pr: { type: Number, default: 30, min: 0, max: 480 },
      status: { type: Number, default: 30, min: 0, max: 480 },
      comment: { type: Number, default: 15, min: 0, max: 480 },
      update: { type: Number, default: 10, min: 0, max: 480 },
      ticket: { type: Number, default: 20, min: 0, max: 480 },
      usePlanned: { type: Boolean, default: true },
    },
    /** Used to turn annual CTC into an hourly cost rate. */
    standardHoursPerDay: { type: Number, default: 8, min: 1, max: 24 },
    workingDaysPerYear: { type: Number, default: 260, min: 100, max: 366 },
    /** Who approves leave when the employee has no manager with an account. */
    leaveApproverUserIds: { type: [{ type: Schema.Types.ObjectId, ref: 'User' }], default: [] },
    /** Hiring a candidate needs an offer they accepted (AUT-37). */
    requireAcceptedOffer: { type: Boolean, default: false },
    /** Offer letter text; {{name}}, {{designation}}, {{ctc}}, {{currency}}, {{joiningDate}}, {{company}}, {{expiresAt}} are filled in. */
    offerLetterTemplate: { type: String, default: '' },
    /** Public careers page listing published openings (AUT-37). */
    careersPageEnabled: { type: Boolean, default: false },
    careersIntro: { type: String, default: '' },
    /** Tell candidates on the careers page that AI helps review applications, and that people decide (AUT-115). */
    aiRecruitingNotice: { type: Boolean, default: false },
    /** Automatic employee codes (AUT-40): prefix, then the number padded to this many digits, e.g. EMP-0042. */
    employeeCodePrefix: { type: String, default: 'EMP-' },
    employeeCodeDigits: { type: Number, default: 4, min: 1, max: 9 },
    /** Last number handed out; only ever goes up, so a deleted employee's code is never reused. null = not started yet. */
    employeeCodeLastNumber: { type: Number, default: null },
    /** Clock in/out (AUT-58): minutes allowed after the start or before the end before a day is flagged late or early. */
    punchGraceMinutes: { type: Number, default: 10, min: 0, max: 240 },
    /** Attendance corrections from Me (AUT-183): how many days back, whether closed payroll months are allowed, and HR after the manager. */
    correctionWindowDays: { type: Number, default: 30, min: 1, max: 365 },
    correctionsInClosedMonths: { type: Boolean, default: false },
    attendanceRequestsNeedHr: { type: Boolean, default: false },
    /** Most work-from-home days one person may ask for in a calendar month; null = no limit. */
    wfhDaysPerMonth: { type: Number, default: null, min: 0, max: 31 },
    /** Workday for people without a shift, "HH:MM"; empty = don't flag late or early for them. */
    defaultStartTime: { type: String, default: '' },
    defaultEndTime: { type: String, default: '' },
    /** Probation (AUT-61): default length for new people on probation, in months (0 = no default end date). */
    probationMonths: { type: Number, default: 6, min: 0, max: 36 },
    /** How many days before probation ends the manager and HR are reminded. */
    probationReminderDays: { type: Number, default: 14, min: 0, max: 90 },
    /** Employee document types (AUT-63); the sensitive ones need the extra document permission to see. */
    documentTypes: { type: [String], default: ['ID proof', 'Passport', 'Visa', 'Signed contract', 'Certificate', 'Other'] },
    sensitiveDocumentTypes: { type: [String], default: ['ID proof', 'Passport', 'Visa'] },
    /** Days before a document expires that the employee and HR are reminded. */
    documentReminderDays: { type: Number, default: 30, min: 0, max: 365 },
    /** Days before a training is due, or a completion expires, that the person is reminded (AUT-64). */
    trainingReminderDays: { type: Number, default: 14, min: 0, max: 90 },
    /** Disciplinary warning levels, mildest first (AUT-65), and grievance categories. */
    warningLevels: { type: [String], default: ['Verbal warning', 'Written warning', 'Final written warning'] },
    grievanceCategories: { type: [String], default: ['Workplace conduct', 'Harassment', 'Pay and benefits', 'Working conditions', 'Other'] },
    /**
     * Pay edited straight on an employee record (AUT-62): 'reason' asks why (and from when) for the salary history;
     * 'job_change' refuses CTC and currency edits there, so pay only changes through an approved job change.
     */
    payEditMode: { type: String, enum: ['reason', 'job_change'], default: 'reason' },
    /** My details in Me (AUT-184): per section, direct / approval / hr_only (empty: the defaults). */
    detailPolicy: { type: Schema.Types.Mixed, default: undefined },
    /** Bank changes this many days before the month ends are flagged as close to payroll (0 = only while a run is open). */
    bankChangeFlagDays: { type: Number, default: 5, min: 0, max: 31 },
  },
  { timestamps: true }
);
export const HrmsSettings = mongoose.model('HrmsSettings', hrSettingsSchema);
