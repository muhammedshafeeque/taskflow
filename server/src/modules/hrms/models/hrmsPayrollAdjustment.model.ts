import mongoose, { Schema } from 'mongoose';
import { baseCurrencyDefault } from '../../core/baseCurrency';

/**
 * AUT-179: a change to leave or attendance in a month whose payroll was already finalized or paid. The difference in
 * loss-of-pay days is settled in the next payroll run: a recovery when more days became unpaid, arrears when fewer did.
 */
const payrollAdjustmentSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    employeeId: { type: Schema.Types.ObjectId, ref: 'HrmsEmployee', required: true, index: true },
    /** The closed month the change was for, YYYY-MM. */
    period: { type: String, required: true },
    /** Loss-of-pay days added (positive: recovery) or removed (negative: arrears). */
    lopDays: { type: Number, required: true },
    kind: { type: String, enum: ['recovery', 'arrears'], required: true },
    /** At that month's pay: the day rate from its payslip times the days. */
    amount: { type: Number, required: true },
    currency: { type: String, required: true },
    reason: { type: String, required: true },
    /** notice: a notice shortfall recovered in the leaver's final run (AUT-181). */
    source: { type: String, enum: ['leave', 'attendance', 'notice'], required: true },
    sourceId: { type: Schema.Types.ObjectId, default: null },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    /** Pending until a run pays it; held by a draft run meanwhile. */
    status: { type: String, enum: ['pending', 'applied'], default: 'pending', index: true },
    payrollRunId: { type: Schema.Types.ObjectId, ref: 'HrmsPayrollRun', default: null },
  },
  { timestamps: true }
);

payrollAdjustmentSchema.plugin(baseCurrencyDefault);
export const HrmsPayrollAdjustment = mongoose.model('HrmsPayrollAdjustment', payrollAdjustmentSchema);
