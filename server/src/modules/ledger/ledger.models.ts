import mongoose, { Schema } from 'mongoose';

const orgRef = { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true } as const;

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';

/** Chart of accounts — fully company-defined (a starter template can be applied once). */
const ledgerAccountSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    code: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    type: { type: String, enum: ['asset', 'liability', 'equity', 'income', 'expense'], required: true },
    parentId: { type: Schema.Types.ObjectId, ref: 'LedgerAccount' },
    description: { type: String },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);
ledgerAccountSchema.index({ taskflowOrganizationId: 1, code: 1 }, { unique: true });
export const LedgerAccount = mongoose.model('LedgerAccount', ledgerAccountSchema);

/**
 * Which account each automatic posting uses. Set in Accounts → Settings; when a
 * key is missing, that document type is simply not posted (no guessing).
 */
export const POSTING_KEYS = [
  'receivable',
  'revenue',
  'taxPayable',
  'bank',
  'payable',
  'expenseDefault',
  'employeeReimbursements',
  'salaryExpense',
  'payrollDeductions',
  'inputTax',
  /** Employer statutory contributions (AUT-59): the cost, and what is owed until paid over. */
  'employerContributionExpense',
  'statutoryPayable',
  /** Customer payments (AUT-150): fees the bank or gateway kept, and tax the customer withheld (TDS). */
  'paymentFees',
  'taxWithheld',
  /** Equity account the year-end close moves the year's profit or loss into (AUT-159). */
  'retainedEarnings',
  /** Exchange gains and losses: realised on payments, unrealised on revaluation (AUT-157). */
  'fxGainLoss',
] as const;
export type PostingKey = (typeof POSTING_KEYS)[number];

const accountsSettingsSchema = new Schema(
  {
    taskflowOrganizationId: { ...orgRef, unique: true },
    accountMap: { type: Map, of: Schema.Types.ObjectId, default: {} },
    /** Expense category → account (overrides expenseDefault). */
    expenseCategoryAccounts: { type: Map, of: Schema.Types.ObjectId, default: {} },
    expenseCategories: {
      type: [String],
      default: ['payroll', 'software', 'hardware', 'infrastructure', 'travel', 'marketing', 'office', 'professional_services', 'other'],
    },
    /** Month (1–12) the financial year starts. */
    fiscalYearStartMonth: { type: Number, default: 4, min: 1, max: 12 },
    autoPost: { type: Boolean, default: true },
    /**
     * Books closed through this day (AUT-159): nothing can be posted on or before it. Manual entries are refused and
     * automatic postings move to the next open day. Moved only by people with the period close permission.
     */
    booksClosedThrough: { type: Date, default: null },
    billNumberPrefix: { type: String, default: 'BILL-' },
    /** Prefix of journal entry numbers (AUT-160). Numbers come from an atomic counter per prefix. */
    journalNumberPrefix: { type: String, default: 'JE-' },
    creditNotePrefix: { type: String, default: 'CN-' },
    /** Expense claim approval limits (see accounts/expenseApproval.ts). Empty = one approver, no limit. */
    expenseApproval: {
      singleApproverLimit: { type: Number, default: null },
      maxClaimAmount: { type: Number, default: null },
      secondApproverIds: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
      approverLimits: {
        type: [
          {
            _id: false,
            userId: { type: Schema.Types.ObjectId, ref: 'User' },
            roleId: { type: Schema.Types.ObjectId, ref: 'Role' },
            maxAmount: { type: Number, required: true, min: 0 },
          },
        ],
        default: [],
      },
    },
  },
  { timestamps: true }
);
export const AccountsSettings = mongoose.model('AccountsSettings', accountsSettingsSchema);

const journalLineSchema = new Schema(
  {
    accountId: { type: Schema.Types.ObjectId, ref: 'LedgerAccount', required: true },
    debit: { type: Number, default: 0, min: 0 },
    credit: { type: Number, default: 0, min: 0 },
    /** The same amounts in the workspace's base currency, at the entry's rate (AUT-157). Missing when no rate was found. */
    baseDebit: { type: Number },
    baseCredit: { type: Number },
    description: { type: String },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
  },
  { _id: false }
);

const journalEntrySchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    number: { type: String, required: true },
    date: { type: Date, required: true, index: true },
    memo: { type: String, required: true },
    currency: { type: String, default: 'USD' },
    /**
     * The base currency the line base amounts are in, and how many units of it one unit of `currency` was worth on the
     * entry's date (AUT-157). Unset while no rate is known: reports then show the entry apart, in its own currency.
     */
    baseCurrency: { type: String },
    exchangeRate: { type: Number },
    lines: { type: [journalLineSchema], default: [] },
    /** Where it came from; (type,id) is unique so auto-posting is idempotent. */
    sourceType: { type: String, default: 'manual', index: true },
    /** The date the posting asked for when it fell in a closed period and was moved to the next open day (AUT-159). */
    requestedDate: { type: Date },
    sourceId: { type: String },
    status: { type: String, enum: ['posted', 'void'], default: 'posted', index: true },
    /** Why it was voided or reversed (AUT-158). */
    voidReason: { type: String },
    voidedAt: { type: Date },
    voidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    /** A reversal points at the entry it reverses; the reversed entry points back (AUT-158). Both stay posted. */
    reversesEntryId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    reversedById: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    /** The number it had before duplicates were renumbered (AUT-160). */
    previousNumber: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
/** One number per entry in a workspace (AUT-160). Existing duplicates are renumbered by migrateJournalNumbers. */
journalEntrySchema.index({ taskflowOrganizationId: 1, number: 1 }, { unique: true });
journalEntrySchema.index(
  { taskflowOrganizationId: 1, sourceType: 1, sourceId: 1 },
  { unique: true, partialFilterExpression: { sourceId: { $type: 'string' }, status: 'posted' } }
);
export const JournalEntry = mongoose.model('JournalEntry', journalEntrySchema);

const billLineSchema = new Schema(
  {
    description: { type: String, required: true },
    quantity: { type: Number, default: 1 },
    unitPrice: { type: Number, default: 0 },
    taxRate: { type: Number, default: 0 },
    amount: { type: Number, default: 0 },
    accountId: { type: Schema.Types.ObjectId, ref: 'LedgerAccount' },
  },
  { _id: false }
);

/** Supplier invoice (accounts payable). */
const vendorBillSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    number: { type: String, required: true },
    vendorBillRef: { type: String },
    vendorAccountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', required: true },
    purchaseOrderId: { type: Schema.Types.ObjectId, ref: 'PurchaseOrder' },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    billDate: { type: Date, required: true },
    dueDate: { type: Date },
    currency: { type: String, default: 'USD' },
    lines: { type: [billLineSchema], default: [] },
    subtotal: { type: Number, default: 0 },
    taxTotal: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
    amountPaid: { type: Number, default: 0 },
    /** pending_approval: sent for approval, waiting on someone with bill approve rights or the bill chain (AUT-161). */
    status: { type: String, enum: ['draft', 'pending_approval', 'approved', 'paid', 'void'], default: 'draft', index: true },
    attachmentUrls: { type: [String], default: [] },
    /** SHA-256 of a bill read from a file (AUT-117), so the same file entered twice is found. */
    attachmentHashes: { type: [String], default: undefined },
    notes: { type: String },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    submittedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    submittedAt: { type: Date },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const VendorBill = mongoose.model('VendorBill', vendorBillSchema);

/** Reduces what a customer owes on an invoice. */
const creditNoteSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    number: { type: String, required: true },
    invoiceId: { type: Schema.Types.ObjectId, ref: 'BillingInvoice', required: true, index: true },
    date: { type: Date, required: true },
    amount: { type: Number, required: true, min: 0 },
    taxAmount: { type: Number, default: 0 },
    currency: { type: String, default: 'USD' },
    reason: { type: String },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);
export const CreditNote = mongoose.model('CreditNote', creditNoteSchema);

const bankAccountSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    name: { type: String, required: true, trim: true },
    ledgerAccountId: { type: Schema.Types.ObjectId, ref: 'LedgerAccount', required: true },
    currency: { type: String, default: 'USD' },
    accountNumberLast4: { type: String },
    active: { type: Boolean, default: true },
  },
  { timestamps: true }
);
export const BankAccount = mongoose.model('BankAccount', bankAccountSchema);

/** Imported statement line; reconciled when matched to a journal entry. */
const bankTransactionSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    bankAccountId: { type: Schema.Types.ObjectId, ref: 'BankAccount', required: true, index: true },
    date: { type: Date, required: true },
    description: { type: String, required: true },
    /** Positive = money in, negative = money out. */
    amount: { type: Number, required: true },
    reference: { type: String },
    importHash: { type: String, required: true },
    /** The first matched entry; set while the line is reconciled. */
    matchedEntryId: { type: Schema.Types.ObjectId, ref: 'JournalEntry' },
    /** Every entry the line is matched to (AUT-163): one, or several whose bank amounts add up to the line. */
    matchedEntryIds: { type: [Schema.Types.ObjectId], ref: 'JournalEntry', default: undefined },
    reconciledAt: { type: Date },
    reconciledBy: { type: Schema.Types.ObjectId, ref: 'User' },
    /** Why a reconciled line was opened again, e.g. its entry was voided (AUT-163). */
    unreconciledReason: { type: String },
    unreconciledAt: { type: Date },
  },
  { timestamps: true }
);
bankTransactionSchema.index({ bankAccountId: 1, importHash: 1 }, { unique: true });
/** An entry clears one statement line only (AUT-163). Lines with nothing matched are left out of the index. */
bankTransactionSchema.index(
  { taskflowOrganizationId: 1, matchedEntryIds: 1 },
  { unique: true, partialFilterExpression: { matchedEntryIds: { $type: 'objectId' } }, name: 'one_line_per_entry' }
);
export const BankTransaction = mongoose.model('BankTransaction', bankTransactionSchema);

/**
 * A document that should be in the books but is not (AUT-164): its automatic posting was skipped, because an account is
 * not mapped or automatic posting is off, or it failed. One row per document, kept up to date on every try, closed
 * (resolvedAt) once the document is posted or no longer needs posting. `poster` and `args` say how to post it again.
 */
const postingIssueSchema = new Schema(
  {
    taskflowOrganizationId: orgRef,
    sourceType: { type: String, required: true },
    sourceId: { type: String, required: true },
    label: { type: String },
    kind: { type: String, enum: ['skipped', 'failed'], required: true },
    reason: { type: String, required: true },
    poster: { type: String, required: true },
    args: { type: Schema.Types.Mixed, default: [] },
    attempts: { type: Number, default: 0 },
    firstAt: { type: Date },
    lastAt: { type: Date },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
postingIssueSchema.index({ taskflowOrganizationId: 1, sourceType: 1, sourceId: 1 }, { unique: true });
postingIssueSchema.index({ taskflowOrganizationId: 1, resolvedAt: 1, lastAt: -1 });
export const PostingIssue = mongoose.model('PostingIssue', postingIssueSchema);
