import mongoose, { Schema } from 'mongoose';

/**
 * draft: prepared, recalculated on request · approved: by someone other than whoever prepared it
 * paid: paid out (or what the person owes recorded) and posted to the ledger · cancelled.
 */
export type SettlementStatus = 'draft' | 'approved' | 'paid' | 'cancelled';

/**
 * A leaver's full and final settlement (AUT-182): one statement of what is still due to them (leave encashment,
 * gratuity, approved claims, commission and overtime not yet paid) and what they owe (notice shortfall, advances and
 * loans, unreturned assets, statutory deductions). Each line names its source record. The items it pays are held by it
 * (their `payrollRunId` is this settlement's id), so no payroll run pays them as well.
 */
const lineSchema = new Schema(
  {
    key: { type: String, required: true },
    name: { type: String, required: true },
    amount: { type: Number, required: true },
    kind: { type: String, enum: ['earning', 'deduction'], required: true },
    /** encashment, gratuity, expense, commission, overtime, notice, loan, asset, statutory, manual */
    source: { type: String, required: true },
    sourceId: { type: String, default: null },
    /** HR left it out (shown, not counted), with why. */
    waived: { type: Boolean, default: false },
    waiveReason: String,
  },
  { _id: false }
);

const settlementSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    number: { type: String, required: true },
    status: { type: String, enum: ['draft', 'approved', 'paid', 'cancelled'], default: 'draft', index: true },
    lastWorkingDay: { type: Date, required: true },
    currency: { type: String, required: true },
    lines: { type: [lineSchema], default: [] },
    /** Paid elsewhere or waiting elsewhere, for the record (the final payroll's salary, items a draft run holds). */
    notes: { type: [new Schema({ name: String, amount: Number, detail: String }, { _id: false })], default: [] },
    /** Lines HR added by hand (pay in lieu of notice, a bonus…), kept when it is recalculated. */
    manualLines: { type: [new Schema({ name: String, amount: Number, kind: { type: String, enum: ['earning', 'deduction'] } }, { _id: false })], default: [] },
    /** Keys of worked-out lines HR waived, with why; kept when it is recalculated. */
    waivers: { type: [new Schema({ key: String, reason: String }, { _id: false })], default: [] },
    totals: { earnings: { type: Number, default: 0 }, deductions: { type: Number, default: 0 }, net: { type: Number, default: 0 } },
    preparedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    preparedAt: { type: Date, required: true },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: Date,
    payment: {
      type: new Schema(
        { method: { type: String, enum: ['bank_transfer', 'cash', 'cheque', 'other'] }, reference: String, paidOn: Date, recordedBy: { type: Schema.Types.ObjectId, ref: 'User' }, recordedAt: Date },
        { _id: false }
      ),
      default: null,
    },
    cancelledAt: Date,
    cancelReason: String,
  },
  { timestamps: true }
);
settlementSchema.index({ taskflowOrganizationId: 1, number: 1 }, { unique: true });
// One open settlement per person.
settlementSchema.index({ employeeId: 1 }, { name: 'employeeId_open_unique', unique: true, partialFilterExpression: { status: { $in: ['draft', 'approved', 'paid'] } } });

export const HrmsSettlement = mongoose.model('HrmsSettlement', settlementSchema);
