import mongoose, { Schema } from 'mongoose';

const orgRef = { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true } as const;

/**
 * Opening balances (AUT-168): one per workspace, posted as one journal entry on the go-live date. The customer and
 * vendor lists say who owes or is owed the opening receivable and payable.
 */
const partyBalanceSchema = new Schema(
  {
    crmAccountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', required: true },
    amount: { type: Number, required: true, min: 0 },
    reference: { type: String, trim: true },
    /** When the opening item falls due (AUT-317); the go-live date when not given. */
    dueDate: { type: Date },
  },
  { _id: false }
);
const openingBalanceSchema = new Schema(
  {
    taskflowOrganizationId: { ...orgRef, unique: true },
    date: { type: Date, required: true },
    journalEntryId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    customers: { type: [partyBalanceSchema], default: [] },
    vendors: { type: [partyBalanceSchema], default: [] },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const OpeningBalance = mongoose.model('OpeningBalance', openingBalanceSchema);

const recurringLineSchema = new Schema(
  {
    accountId: { type: Schema.Types.ObjectId, ref: 'LedgerAccount', required: true },
    debit: { type: Number, default: 0, min: 0 },
    credit: { type: Number, default: 0, min: 0 },
    description: { type: String },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
  },
  { _id: false }
);

/**
 * A journal posted on a schedule (AUT-168): rent, depreciation, prepaid expenses, accruals. In draft mode each due
 * entry waits for someone to post it. An accrual can be reversed on the first day of the next month.
 */
const recurringJournalSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    name: { type: String, required: true, trim: true },
    memo: { type: String, required: true, trim: true },
    currency: { type: String },
    lines: { type: [recurringLineSchema], default: [] },
    frequency: { type: String, enum: ['monthly', 'quarterly'], required: true },
    /** Day of the month it is dated; months without that day use their last day. */
    dayOfMonth: { type: Number, required: true, min: 1, max: 31 },
    startDate: { type: Date, required: true },
    endDate: { type: Date, default: null },
    nextRunDate: { type: Date, default: null, index: true },
    mode: { type: String, enum: ['posted', 'draft'], default: 'posted' },
    reverseNextMonth: { type: Boolean, default: false },
    active: { type: Boolean, default: true, index: true },
    /** Due entries waiting to be posted (draft mode). */
    pending: { type: [{ _id: false, date: { type: Date, required: true }, createdAt: { type: Date, default: Date.now } }], default: [] },
    /** The latest runs, newest last. */
    runs: {
      type: [
        {
          _id: false,
          date: { type: Date, required: true },
          status: { type: String, enum: ['posted', 'failed', 'voided'], required: true },
          entryId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
          number: { type: String },
          reversalNumber: { type: String },
          error: { type: String },
          at: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const RecurringJournal = mongoose.model('RecurringJournal', recurringJournalSchema);
