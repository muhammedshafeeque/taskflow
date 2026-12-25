import mongoose, { Schema } from 'mongoose';

/** A budget for one account in one month (AUT-167). The budget vs actual report compares it with the books. */
const ledgerBudgetSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'LedgerAccount', required: true },
    /** YYYY-MM */
    month: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    amount: { type: Number, required: true },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
ledgerBudgetSchema.index({ taskflowOrganizationId: 1, accountId: 1, month: 1 }, { unique: true });
export const LedgerBudget = mongoose.model('LedgerBudget', ledgerBudgetSchema);
