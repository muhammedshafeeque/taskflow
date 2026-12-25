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
  },
  { timestamps: true }
);

export const BillingSettings = mongoose.model('BillingSettings', billingSettingsSchema);
