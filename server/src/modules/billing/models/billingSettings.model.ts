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
    /**
     * The invoice and credit note PDF (AUT-155). Empty fields fall back to the company profile: legal name, address,
     * tax ID and logo.
     */
    invoiceTemplate: {
      type: new Schema(
        {
          title: { type: String, maxlength: 40 },
          creditNoteTitle: { type: String, maxlength: 40 },
          legalName: { type: String, maxlength: 200 },
          address: { type: String, maxlength: 500 },
          taxIds: { type: [new Schema({ label: { type: String, maxlength: 40 }, value: { type: String, maxlength: 60 } }, { _id: false })], default: undefined },
          logoUrl: { type: String, maxlength: 500 },
          bankDetails: { type: String, maxlength: 1000 },
          terms: { type: String, maxlength: 2000 },
          footer: { type: String, maxlength: 300 },
          accentColor: { type: String, maxlength: 7 },
          columns: { type: [String], default: undefined },
        },
        { _id: false }
      ),
      default: undefined,
    },
    /**
     * The quotation PDF (AUT-251), on the same layout and company details as the invoice template. Empty fields use
     * the defaults in crm/quotes/quotePdf.ts.
     */
    quoteTemplate: {
      type: new Schema(
        {
          title: { type: String, maxlength: 40 },
          accentColor: { type: String, maxlength: 7 },
          showSummary: { type: Boolean },
          showHours: { type: Boolean },
          showAcceptance: { type: Boolean },
          acceptanceText: { type: String, maxlength: 500 },
          signatoryCaption: { type: String, maxlength: 80 },
          customerCaption: { type: String, maxlength: 80 },
          validityText: { type: String, maxlength: 300 },
          /** null/absent = say nothing; set once for workspaces that had the old fixed wording. */
          noEndDateText: { type: String, maxlength: 300 },
          terms: { type: String, maxlength: 3000 },
          footer: { type: String, maxlength: 300 },
        },
        { _id: false }
      ),
      default: undefined,
    },
    /** Days before a subscription renews or ends that its account owner is told; 0 = no notices (AUT-152). */
    renewalNoticeDays: { type: Number, default: 30, min: 0, max: 365 },
    /** Payment reminders to customers, by days from the due date (AUT-154). Off until a workspace turns them on. */
    paymentReminders: {
      type: new Schema(
        {
          enabled: { type: Boolean, default: false },
          /** Hour of the day (0 to 23), in the workspace time zone, when reminders go out (AUT-312). */
          sendHour: { type: Number, min: 0, max: 23 },
          steps: {
            type: [
              new Schema(
                {
                  offsetDays: { type: Number, required: true },
                  subject: { type: String, maxlength: 200 },
                  body: { type: String, maxlength: 3000 },
                  /** A copy to the account owner, and to the account's CC addresses (AUT-312). */
                  copyOwner: { type: Boolean },
                  copyCc: { type: Boolean },
                },
                { _id: false }
              ),
            ],
            default: undefined,
          },
        },
        { _id: false }
      ),
      default: undefined,
    },
  },
  { timestamps: true }
);

export const BillingSettings = mongoose.model('BillingSettings', billingSettingsSchema);
