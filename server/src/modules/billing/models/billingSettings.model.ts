import mongoose, { Schema } from 'mongoose';

/** Per-workspace billing settings. */
const billingSettingsSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    /**
     * Hourly rate used for time to invoice when a project has no contract or accepted-quote rate (AUT-42).
     * null = no default: such projects must get a rate before their time can be invoiced.
     */
    defaultHourlyRate: { type: Number, default: null, min: 0 },
    /** Invoice numbering (AUT-148): prefix, then the year if numbering restarts each year, then the padded number. */
    invoiceNumberPrefix: { type: String, default: 'INV-', maxlength: 20 },
    invoiceNumberPadding: { type: Number, default: 4, min: 1, max: 10 },
    /** calendar: INV-2026-0001, restarting each January ; financial: INV-2026-27-0001, restarting each financial year ; none: INV-0001, never restarting. */
    invoiceNumberYear: { type: String, enum: ['calendar', 'financial', 'none'], default: 'calendar' },
    /** Tax rule used when neither the subscription nor the account chooses one (AUT-149). */
    defaultTaxRuleId: { type: Schema.Types.ObjectId, ref: 'BillingTaxRule', default: null },
    /** Days to pay an invoice when nothing else sets the due date (AUT-151). */
    defaultPaymentTermsDays: { type: Number, default: 30, min: 0, max: 365 },
    /**
     * Make subscription invoices automatically when their billing date comes (AUT-151).
     * null = not chosen yet: follows the old server switch BILLING_AUTO_INVOICE=true.
     */
    autoInvoice: { type: Boolean, default: null },
    /** draft: leave automatic invoices as drafts to review ; send: email them to the customer when they can be sent. */
    autoInvoiceMode: { type: String, enum: ['draft', 'send'], default: 'draft' },
    /** Days before a subscription renews or ends that its account owner is told; 0 = no notices (AUT-152). */
    renewalNoticeDays: { type: Number, default: 30, min: 0, max: 365 },
  },
  { timestamps: true }
);

export const BillingSettings = mongoose.model('BillingSettings', billingSettingsSchema);
