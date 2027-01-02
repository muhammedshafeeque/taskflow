import mongoose, { Document, Schema } from 'mongoose';
import { legalEntityPlugin } from '../../core/legalEntity.plugin';
import { baseCurrencyDefault } from '../../core/baseCurrency';

export type CrmContractBillingCycle = 'monthly' | 'quarterly' | 'annual' | 'one_time';
/** A key of the workspace's contract kinds (AUT-246): msa, retainer, amc, hourly, other, or one it added. */
export type CrmContractKind = 'msa' | 'retainer' | 'amc' | 'hourly' | 'other' | (string & {});
export type CrmContractStatus = 'draft' | 'active' | 'expired' | 'cancelled';
export type CrmContractRenewalAction = 'auto_renewed' | 'expired' | 'renewed' | 'renewal_lost' | 'renewal_undone';

/**
 * One entry per renewal or expiry: automatic ones (AUT-131), and renewals won or lost through a renewal deal
 * (AUT-139), with the term's value and who approved it.
 */
export interface ICrmContractRenewal {
  at: Date;
  action: CrmContractRenewalAction;
  previousEndDate?: Date;
  newEndDate?: Date;
  terms?: number;
  previousValue?: number;
  newValue?: number;
  currency?: string;
  dealId?: mongoose.Types.ObjectId;
  /** Who approved the new term: the person who won or lost the renewal deal (AUT-298). Empty when the system did it. */
  approvedBy?: mongoose.Types.ObjectId;
  reason?: string;
  by: 'system' | 'user';
  /** What the renewal changed, so reopening the deal can put it back (AUT-298). */
  previousRenewalDate?: Date;
  previousCurrency?: string;
  previousStatus?: CrmContractStatus;
  previousAutoRenew?: boolean;
  /** Set when the deal was reopened and this renewal or loss was undone; it no longer counts. */
  undoneAt?: Date;
}

/** One uploaded version of the agreement (AUT-137). Versions never change once stored. */
export interface ICrmContractDocument {
  _id: mongoose.Types.ObjectId;
  version: number;
  url: string;
  originalName: string;
  mimeType: string;
  size: number;
  /** SHA-256 of the file's bytes, so a signature is tied to exactly this file. */
  sha256: string;
  note?: string;
  /** upload: a negotiation draft; signed_outside: a copy signed outside Atrium; certificate: the generated signature certificate. */
  /** signed_copy: the signed agreement with the signature page and audit trail appended (AUT-294). */
  source: 'upload' | 'signed_outside' | 'certificate' | 'signed_copy';
  /** Sent for signature or signed: kept as it is for good. */
  locked: boolean;
  uploadedBy?: mongoose.Types.ObjectId;
  uploadedAt: Date;
}

export type CrmContractSignatorySide = 'company' | 'customer';

export interface ICrmContractSignatory {
  _id: mongoose.Types.ObjectId;
  side: CrmContractSignatorySide;
  userId?: mongoose.Types.ObjectId;
  customerUserId?: mongoose.Types.ObjectId;
  /** A CRM contact with no portal account, who signs through a personal emailed link (AUT-295). */
  crmContactId?: mongoose.Types.ObjectId;
  /** SHA-256 of their current personal link, and when it stops working. Only the newest link works. */
  linkTokenHash?: string;
  linkExpiresAt?: Date;
  name: string;
  email: string;
  /** Signing order within the side. Customer signers sign first, then the company counter-signs. */
  order: number;
}

export type CrmContractSigningStatus = 'sent' | 'partially_signed' | 'signed' | 'declined' | 'cancelled';

export interface ICrmContractSignature {
  signatoryId: mongoose.Types.ObjectId;
  side: CrmContractSignatorySide;
  name: string;
  email: string;
  typedName: string;
  consent: true;
  signedAt: Date;
  ip?: string;
  userAgent?: string;
}

export interface ICrmContractSigningEvent {
  at: Date;
  action: string;
  by?: string;
  detail?: string;
  ip?: string;
}

export interface ICrmContractSigning {
  status: CrmContractSigningStatus;
  /** portal: signed in the customer portal; outside: a copy signed outside Atrium was uploaded. */
  via: 'portal' | 'outside';
  documentId: mongoose.Types.ObjectId;
  documentVersion: number;
  sha256: string;
  message?: string;
  sentAt?: Date;
  sentBy?: mongoose.Types.ObjectId;
  signatures: ICrmContractSignature[];
  declinedBy?: string;
  declineReason?: string;
  cancelReason?: string;
  outsideReason?: string;
  completedAt?: Date;
  certificateUrl?: string;
  /** One PDF: the agreement's pages, then the signature page and audit trail (AUT-294). */
  signedCopyUrl?: string;
  signedCopySha256?: string;
  events: ICrmContractSigningEvent[];
}

/** Fields an amendment can change, and that the value history follows (AUT-138). */
export type CrmContractTrackedField = 'value' | 'endDate' | 'hoursIncluded' | 'hourlyRate';

export interface ICrmContractTerms {
  value?: number;
  endDate?: Date | null;
  hoursIncluded?: number | null;
  hourlyRate?: number | null;
}

/** A numbered change to the contract, applied only once approved (AUT-138). */
export interface ICrmContractAmendment {
  _id: mongoose.Types.ObjectId;
  number: number;
  status: 'draft' | 'approved' | 'cancelled';
  reason: string;
  effectiveDate: Date;
  changes: { valueDelta?: number; endDate?: Date; hoursDelta?: number; hourlyRate?: number; scope?: string };
  document?: { url: string; originalName: string; mimeType: string; size: number; sha256: string };
  source: 'manual' | 'change_request';
  changeRequestId?: mongoose.Types.ObjectId;
  changeRequestKey?: string;
  before?: ICrmContractTerms;
  after?: ICrmContractTerms;
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  approvedBy?: mongoose.Types.ObjectId;
  approvedAt?: Date;
  cancelledAt?: Date;
  cancelReason?: string;
  /** Its own signing round, with the contract's signers, when the amendment needs the customer's signature (AUT-296). */
  signing?: ICrmAmendmentSigning;
}

/** A signing round on an amendment's document (AUT-296): the same order, typed name, consent and certificate as the agreement. */
export interface ICrmAmendmentSigning {
  status: 'sent' | 'partially_signed' | 'signed' | 'declined' | 'cancelled';
  sha256: string;
  message?: string;
  sentAt: Date;
  sentBy?: mongoose.Types.ObjectId;
  signatures: ICrmContractSignature[];
  events: ICrmContractSigningEvent[];
  /** Personal links for signers without a portal account; only the hash of the newest link is kept. */
  links?: Array<{ signatoryId: mongoose.Types.ObjectId; tokenHash: string; expiresAt: Date }>;
  declinedBy?: string;
  declineReason?: string;
  cancelReason?: string;
  completedAt?: Date;
  certificateUrl?: string;
  signedCopyUrl?: string;
  signedCopySha256?: string;
}

export interface ICrmContractValueChange {
  at: Date;
  by?: mongoose.Types.ObjectId;
  source: 'edit' | 'amendment' | 'renewal';
  amendmentNumber?: number;
  changes: Array<{ field: CrmContractTrackedField; from: unknown; to: unknown }>;
}

/**
 * One row of the contract's payment schedule (AUT-140): an instalment from the billing cycle, a milestone
 * payment (by date or when a project milestone is done), or retainer hours over the included amount.
 */
export interface ICrmContractBillingRow {
  _id: mongoose.Types.ObjectId;
  kind: 'instalment' | 'milestone' | 'overage';
  label: string;
  /** A fixed amount; a milestone may give a percent of the contract value instead. */
  amount?: number;
  percent?: number;
  dueDate?: Date;
  /** Invoiced once this project milestone is done. */
  milestoneId?: mongoose.Types.ObjectId;
  periodStart?: Date;
  periodEnd?: Date;
  hours?: number;
  rate?: number;
  /** invoicing: claimed by the billing job while it makes the invoice. */
  status: 'scheduled' | 'invoicing' | 'invoiced' | 'cancelled';
  invoiceId?: mongoose.Types.ObjectId;
  invoicedAt?: Date;
}

/** What one side promised under the contract (AUT-143): a report, a review, test data, a payment. */
export interface ICrmContractObligation {
  _id: mongoose.Types.ObjectId;
  title: string;
  party: 'us' | 'customer';
  /** status_report: ticked by a published status report of the contract's project; offboarding: made when the renewal was lost (AUT-299). */
  kind: 'status_report' | 'offboarding' | 'other';
  recurrence: 'once' | 'monthly' | 'quarterly' | 'annual';
  /** The next (or only) due date. */
  dueDate: Date;
  ownerId?: mongoose.Types.ObjectId;
  evidenceUrl?: string;
  /** open: waiting for the due date's occurrence; done: a one-off that was met; cancelled: dropped. */
  status: 'open' | 'done' | 'cancelled';
  /** The due date the reminder and the missed alert were last sent for, so each goes once. */
  remindedFor?: Date;
  missedAlertFor?: Date;
  history: Array<{ dueDate: Date; outcome: 'done' | 'missed'; at: Date; by?: mongoose.Types.ObjectId; evidenceUrl?: string; note?: string }>;
}

/** "Resolution breach on an urgent ticket gives 5% of the monthly fee back" (AUT-143). */
export interface ICrmContractSlaCreditRule {
  priority: 'low' | 'medium' | 'high' | 'urgent';
  breach: 'first_response' | 'resolution';
  percent: number;
}

/** The service credit worked out for one month of the SLA report, and how it was given. */
export interface ICrmContractSlaCredit {
  _id: mongoose.Types.ObjectId;
  /** YYYY-MM (UTC). */
  month: string;
  breaches: number;
  percent: number;
  amount: number;
  currency: string;
  status: 'owed' | 'applied' | 'waived';
  appliedAs?: 'credit_note' | 'next_invoice';
  invoiceId?: mongoose.Types.ObjectId;
  creditNoteId?: mongoose.Types.ObjectId;
  reason?: string;
  recordedAt: Date;
  recordedBy?: mongoose.Types.ObjectId;
  decidedAt?: Date;
  decidedBy?: mongoose.Types.ObjectId;
}

export type CrmContractSupportPeriod = 'lifelong_with_payment' | 'from_prod_release' | 'from_last_invoice';

export interface ICrmContract extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  accountId?: mongoose.Types.ObjectId;
  customerOrgId?: mongoose.Types.ObjectId;
  dealId?: mongoose.Types.ObjectId;
  projectId?: mongoose.Types.ObjectId;
  /** The accepted quotation this draft contract was made from (one contract per quotation). */
  quoteId?: mongoose.Types.ObjectId;
  title: string;
  kind: CrmContractKind;
  value: number;
  currency: string;
  billingCycle: CrmContractBillingCycle;
  startDate: Date;
  endDate?: Date;
  renewalDate?: Date;
  autoRenew: boolean;
  hoursIncluded?: number;
  /** Legacy hand-typed figure; hours used are now calculated (AUT-134). */
  hoursUsed?: number;
  /** Hours already used before tracking started, counted in the first billing period. */
  openingHoursUsed?: number;
  /** Count only billable time against the included hours. */
  billableOnly?: boolean;
  hourlyRate?: number;
  supportPeriod?: CrmContractSupportPeriod;
  supportDurationMonths?: number;
  prodReleaseDate?: Date;
  status: CrmContractStatus;
  slaPolicyId?: mongoose.Types.ObjectId;
  notes?: string;
  /** Terms the AI contract review can fill (AUT-304): days the customer has to pay, the liability cap, governing law. */
  paymentTermsDays?: number;
  liabilityCap?: string;
  governingLaw?: string;
  renewalHistory?: ICrmContractRenewal[];
  /** Days before the renewal date by which the customer must give notice to cancel or renegotiate (AUT-139). */
  noticePeriodDays?: number;
  /** Length of the next term when renewed; without it the next term repeats the current one. */
  renewalTermMonths?: number;
  /** Price increase on renewal, in percent (a negative value is a discount). */
  upliftPercent?: number;
  /** The account manager who owns the renewal. */
  renewalOwnerId?: mongoose.Types.ObjectId;
  /** Renewal date minus the notice period: the last day to settle the renewal. Kept in step with the dates. */
  noticeDeadline?: Date;
  /** The renewal deal made for the current term, and the end date it was made for. */
  renewalDealId?: mongoose.Types.ObjectId;
  renewalDealEndDate?: Date;
  /** Every status change, with who made it and why (AUT-135). */
  statusHistory?: Array<{ at: Date; from: CrmContractStatus; to: CrmContractStatus; by?: mongoose.Types.ObjectId; reason?: string }>;
  cancelReason?: string;
  cancelledAt?: Date;
  /** Agreement versions, newest last (AUT-137). */
  documents?: ICrmContractDocument[];
  currentDocumentId?: mongoose.Types.ObjectId;
  signatories?: ICrmContractSignatory[];
  /** The latest signature round, or the copy signed outside Atrium. */
  signing?: ICrmContractSigning;
  /** The MSA this statement of work sits under (AUT-138). */
  parentContractId?: mongoose.Types.ObjectId;
  amendments?: ICrmContractAmendment[];
  /** The terms as first agreed, kept from the first change on. */
  original?: ICrmContractTerms & { recordedAt: Date };
  valueHistory?: ICrmContractValueChange[];
  /** Payment schedule (AUT-140). cycle: equal instalments, remade when the value or dates change; manual: as entered. */
  billingSchedule?: ICrmContractBillingRow[];
  billingScheduleMode?: 'cycle' | 'manual';
  /** Rate for retainer hours above the included hours; no overage is billed without one. */
  overageRate?: number;
  /** The start of the last billing period checked for overage. */
  overageCheckedThrough?: Date;
  /** More projects whose time counts toward the included hours, and whether time on the contract's tickets counts (AUT-300). */
  hoursProjectIds?: mongoose.Types.ObjectId[];
  hoursFromTickets?: boolean;
  /** Promises each side made, with reminders and missed alerts (AUT-143). */
  obligations?: ICrmContractObligation[];
  /** A renewal won through its deal that waits for the approval chain; approving the terms applies it (AUT-302). */
  pendingRenewal?: { dealId: mongoose.Types.ObjectId; contentKey: string; actorId?: mongoose.Types.ObjectId; value: number; currency: string; endDate?: Date; at: Date };
  /** Set when the renewal was lost: the day support ends and the offboarding checklist was made for (AUT-299). */
  offboarding?: { supportEndsOn: Date; dealId?: mongoose.Types.ObjectId; startedAt: Date; ticketsFlagged?: number };
  /** Service credits when the SLA is breached, capped at a share of the monthly fee (AUT-143). */
  slaCreditRules?: ICrmContractSlaCreditRule[];
  slaCreditCapPercent?: number;
  /** Percent of the monthly fee credited for each Monitor SLO of the account's projects missed that month (AUT-431). */
  sloCreditPercent?: number;
  /** The fee credits are a share of; without it the contract value spread over its months. */
  slaMonthlyFee?: number;
  slaCredits?: ICrmContractSlaCredit[];
  createdAt: Date;
  updatedAt: Date;
}

const crmContractSchema = new Schema<ICrmContract>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    accountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount', index: true },
    customerOrgId: { type: Schema.Types.ObjectId, ref: 'CustomerOrg', index: true },
    dealId: { type: Schema.Types.ObjectId, ref: 'CrmDeal' },
    projectId: { type: Schema.Types.ObjectId, ref: 'Project' },
    quoteId: { type: Schema.Types.ObjectId, ref: 'CrmQuote' },
    title: { type: String, required: true },
    kind: { type: String, default: 'other', index: true },
    value: { type: Number, default: 0 },
    currency: { type: String, required: true },
    billingCycle: { type: String, enum: ['monthly', 'quarterly', 'annual', 'one_time'], default: 'monthly' },
    startDate: { type: Date, required: true },
    endDate: { type: Date },
    renewalDate: { type: Date, index: true },
    autoRenew: { type: Boolean, default: false },
    noticePeriodDays: { type: Number, min: 0, max: 3650 },
    renewalTermMonths: { type: Number, min: 1, max: 120 },
    upliftPercent: { type: Number, min: -100, max: 1000 },
    renewalOwnerId: { type: Schema.Types.ObjectId, ref: 'User' },
    noticeDeadline: { type: Date },
    renewalDealId: { type: Schema.Types.ObjectId, ref: 'CrmDeal', index: true },
    renewalDealEndDate: { type: Date },
    hoursIncluded: { type: Number },
    hoursUsed: { type: Number, default: 0 },
    openingHoursUsed: { type: Number, min: 0 },
    billableOnly: { type: Boolean, default: false },
    hourlyRate: { type: Number },
    supportPeriod: {
      type: String,
      enum: ['lifelong_with_payment', 'from_prod_release', 'from_last_invoice'],
    },
    supportDurationMonths: { type: Number },
    prodReleaseDate: { type: Date },
    status: { type: String, enum: ['draft', 'active', 'expired', 'cancelled'], default: 'draft', index: true },
    slaPolicyId: { type: Schema.Types.ObjectId, ref: 'SlaPolicy' },
    notes: { type: String },
    paymentTermsDays: { type: Number, min: 0, max: 365 },
    liabilityCap: { type: String, trim: true, maxlength: 500 },
    governingLaw: { type: String, trim: true, maxlength: 200 },
    statusHistory: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            from: { type: String, required: true },
            to: { type: String, required: true },
            by: { type: Schema.Types.ObjectId, ref: 'User' },
            reason: { type: String, maxlength: 1000 },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
    cancelReason: { type: String, maxlength: 1000 },
    cancelledAt: { type: Date },
    documents: {
      type: [
        new Schema(
          {
            version: { type: Number, required: true },
            url: { type: String, required: true },
            originalName: { type: String, required: true, maxlength: 300 },
            mimeType: { type: String, required: true },
            size: { type: Number, required: true },
            sha256: { type: String, required: true },
            note: { type: String, maxlength: 1000 },
            source: { type: String, enum: ['upload', 'signed_outside', 'certificate', 'signed_copy'], default: 'upload' },
            locked: { type: Boolean, default: false },
            uploadedBy: { type: Schema.Types.ObjectId, ref: 'User' },
            uploadedAt: { type: Date, required: true },
          },
          { _id: true }
        ),
      ],
      default: undefined,
    },
    currentDocumentId: { type: Schema.Types.ObjectId },
    parentContractId: { type: Schema.Types.ObjectId, ref: 'CrmContract', index: true },
    amendments: {
      type: [
        new Schema(
          {
            number: { type: Number, required: true },
            status: { type: String, enum: ['draft', 'approved', 'cancelled'], default: 'draft' },
            reason: { type: String, required: true, maxlength: 1000 },
            effectiveDate: { type: Date, required: true },
            changes: {
              valueDelta: { type: Number },
              endDate: { type: Date },
              hoursDelta: { type: Number },
              hourlyRate: { type: Number },
              scope: { type: String, maxlength: 5000 },
            },
            document: {
              type: new Schema(
                {
                  url: { type: String, required: true },
                  originalName: { type: String, required: true },
                  mimeType: { type: String },
                  size: { type: Number },
                  sha256: { type: String, required: true },
                },
                { _id: false }
              ),
            },
            source: { type: String, enum: ['manual', 'change_request'], default: 'manual' },
            changeRequestId: { type: Schema.Types.ObjectId, ref: 'ChangeRequest' },
            changeRequestKey: { type: String },
            before: { type: Schema.Types.Mixed },
            after: { type: Schema.Types.Mixed },
            createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
            createdAt: { type: Date, required: true },
            approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
            approvedAt: { type: Date },
            cancelledAt: { type: Date },
            cancelReason: { type: String, maxlength: 1000 },
            signing: { type: Schema.Types.Mixed },
          },
          { _id: true }
        ),
      ],
      default: undefined,
    },
    original: { type: Schema.Types.Mixed },
    billingSchedule: {
      type: [
        new Schema(
          {
            kind: { type: String, enum: ['instalment', 'milestone', 'overage'], required: true },
            label: { type: String, required: true, maxlength: 300 },
            amount: { type: Number, min: 0 },
            percent: { type: Number, min: 0, max: 100 },
            dueDate: { type: Date },
            milestoneId: { type: Schema.Types.ObjectId, ref: 'Milestone' },
            periodStart: { type: Date },
            periodEnd: { type: Date },
            hours: { type: Number },
            rate: { type: Number },
            status: { type: String, enum: ['scheduled', 'invoicing', 'invoiced', 'cancelled'], default: 'scheduled' },
            invoiceId: { type: Schema.Types.ObjectId, ref: 'BillingInvoice' },
            invoicedAt: { type: Date },
          },
          { _id: true }
        ),
      ],
      default: undefined,
    },
    billingScheduleMode: { type: String, enum: ['cycle', 'manual'] },
    overageRate: { type: Number, min: 0 },
    overageCheckedThrough: { type: Date },
    pendingRenewal: {
      type: new Schema(
        {
          dealId: { type: Schema.Types.ObjectId, ref: 'CrmDeal', required: true },
          contentKey: { type: String, required: true },
          actorId: { type: Schema.Types.ObjectId, ref: 'User' },
          value: { type: Number, required: true },
          currency: { type: String, required: true },
          endDate: { type: Date },
          at: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: undefined,
    },
    hoursProjectIds: { type: [{ type: Schema.Types.ObjectId, ref: 'Project' }], default: undefined },
    hoursFromTickets: { type: Boolean },
    offboarding: {
      type: new Schema(
        {
          supportEndsOn: { type: Date, required: true },
          dealId: { type: Schema.Types.ObjectId, ref: 'CrmDeal' },
          startedAt: { type: Date, required: true },
          ticketsFlagged: { type: Number },
        },
        { _id: false }
      ),
      default: undefined,
    },
    obligations: {
      type: [
        new Schema(
          {
            title: { type: String, required: true, trim: true, maxlength: 200 },
            party: { type: String, enum: ['us', 'customer'], required: true },
            kind: { type: String, enum: ['status_report', 'offboarding', 'other'], default: 'other' },
            recurrence: { type: String, enum: ['once', 'monthly', 'quarterly', 'annual'], default: 'once' },
            dueDate: { type: Date, required: true },
            ownerId: { type: Schema.Types.ObjectId, ref: 'User' },
            evidenceUrl: { type: String, maxlength: 1000 },
            status: { type: String, enum: ['open', 'done', 'cancelled'], default: 'open' },
            remindedFor: { type: Date },
            missedAlertFor: { type: Date },
            history: {
              type: [
                new Schema(
                  {
                    dueDate: { type: Date, required: true },
                    outcome: { type: String, enum: ['done', 'missed'], required: true },
                    at: { type: Date, required: true },
                    by: { type: Schema.Types.ObjectId, ref: 'User' },
                    evidenceUrl: { type: String, maxlength: 1000 },
                    note: { type: String, maxlength: 1000 },
                  },
                  { _id: false }
                ),
              ],
              default: [],
            },
          },
          { _id: true }
        ),
      ],
      default: undefined,
    },
    slaCreditRules: {
      type: [
        new Schema(
          {
            priority: { type: String, enum: ['low', 'medium', 'high', 'urgent'], required: true },
            breach: { type: String, enum: ['first_response', 'resolution'], required: true },
            percent: { type: Number, required: true, min: 0, max: 100 },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
    slaCreditCapPercent: { type: Number, min: 0, max: 100 },
    sloCreditPercent: { type: Number, min: 0, max: 100 },
    slaMonthlyFee: { type: Number, min: 0 },
    slaCredits: {
      type: [
        new Schema(
          {
            month: { type: String, required: true, match: /^\d{4}-\d{2}$/ },
            breaches: { type: Number, default: 0 },
            percent: { type: Number, default: 0 },
            amount: { type: Number, required: true },
            currency: { type: String, required: true },
            status: { type: String, enum: ['owed', 'applied', 'waived'], default: 'owed' },
            appliedAs: { type: String, enum: ['credit_note', 'next_invoice'] },
            invoiceId: { type: Schema.Types.ObjectId, ref: 'BillingInvoice' },
            creditNoteId: { type: Schema.Types.ObjectId },
            reason: { type: String, maxlength: 1000 },
            recordedAt: { type: Date, required: true },
            recordedBy: { type: Schema.Types.ObjectId, ref: 'User' },
            decidedAt: { type: Date },
            decidedBy: { type: Schema.Types.ObjectId, ref: 'User' },
          },
          { _id: true }
        ),
      ],
      default: undefined,
    },
    valueHistory: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            by: { type: Schema.Types.ObjectId, ref: 'User' },
            source: { type: String, enum: ['edit', 'amendment', 'renewal'], required: true },
            amendmentNumber: { type: Number },
            changes: { type: Schema.Types.Mixed, required: true },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
    signatories: {
      type: [
        new Schema(
          {
            side: { type: String, enum: ['company', 'customer'], required: true },
            userId: { type: Schema.Types.ObjectId, ref: 'User' },
            customerUserId: { type: Schema.Types.ObjectId, ref: 'CustomerUser', index: true },
            crmContactId: { type: Schema.Types.ObjectId, ref: 'CrmContact' },
            linkTokenHash: { type: String, index: true, sparse: true },
            linkExpiresAt: { type: Date },
            name: { type: String, required: true },
            email: { type: String, required: true },
            order: { type: Number, required: true },
          },
          { _id: true }
        ),
      ],
      default: undefined,
    },
    signing: {
      type: new Schema(
        {
          status: { type: String, enum: ['sent', 'partially_signed', 'signed', 'declined', 'cancelled'], required: true },
          via: { type: String, enum: ['portal', 'outside'], default: 'portal' },
          documentId: { type: Schema.Types.ObjectId, required: true },
          documentVersion: { type: Number, required: true },
          sha256: { type: String, required: true },
          message: { type: String, maxlength: 1000 },
          sentAt: { type: Date },
          sentBy: { type: Schema.Types.ObjectId, ref: 'User' },
          signatures: {
            type: [
              new Schema(
                {
                  signatoryId: { type: Schema.Types.ObjectId, required: true },
                  side: { type: String, enum: ['company', 'customer'], required: true },
                  name: { type: String, required: true },
                  email: { type: String, required: true },
                  typedName: { type: String, required: true, maxlength: 120 },
                  consent: { type: Boolean, required: true },
                  signedAt: { type: Date, required: true },
                  ip: { type: String },
                  userAgent: { type: String, maxlength: 300 },
                },
                { _id: false }
              ),
            ],
            default: [],
          },
          declinedBy: { type: String },
          declineReason: { type: String, maxlength: 1000 },
          cancelReason: { type: String, maxlength: 1000 },
          outsideReason: { type: String, maxlength: 1000 },
          completedAt: { type: Date },
          certificateUrl: { type: String },
          signedCopyUrl: { type: String },
          signedCopySha256: { type: String },
          events: {
            type: [
              new Schema(
                {
                  at: { type: Date, required: true },
                  action: { type: String, required: true },
                  by: { type: String },
                  detail: { type: String, maxlength: 1000 },
                  ip: { type: String },
                },
                { _id: false }
              ),
            ],
            default: [],
          },
        },
        { _id: false }
      ),
    },
    renewalHistory: {
      type: [
        new Schema(
          {
            at: { type: Date, required: true },
            action: { type: String, enum: ['auto_renewed', 'expired', 'renewed', 'renewal_lost', 'renewal_undone'], required: true },
            previousEndDate: { type: Date },
            newEndDate: { type: Date },
            terms: { type: Number },
            previousValue: { type: Number },
            newValue: { type: Number },
            currency: { type: String },
            dealId: { type: Schema.Types.ObjectId, ref: 'CrmDeal' },
            approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
            reason: { type: String, maxlength: 1000 },
            by: { type: String, enum: ['system', 'user'], default: 'system' },
            previousRenewalDate: { type: Date },
            previousCurrency: { type: String },
            previousStatus: { type: String },
            previousAutoRenew: { type: Boolean },
            undoneAt: { type: Date },
          },
          { _id: false }
        ),
      ],
      default: undefined,
    },
  },
  { timestamps: true }
);

crmContractSchema.index({ taskflowOrganizationId: 1, kind: 1, status: 1 });
crmContractSchema.index({ taskflowOrganizationId: 1, renewalDate: 1 });
// The daily lifecycle job looks for active contracts whose end date has passed (AUT-131).
crmContractSchema.index({ status: 1, endDate: 1 });
// Notice-deadline reminders and renewal deals look for active contracts by their notice deadline (AUT-139).
crmContractSchema.index({ status: 1, noticeDeadline: 1 });
// The obligations job looks for open obligations by due date (AUT-143).
crmContractSchema.index({ 'obligations.status': 1, 'obligations.dueDate': 1 }, { sparse: true });
// The billing job looks for scheduled rows (AUT-140).
crmContractSchema.index({ 'billingSchedule.status': 1 }, { sparse: true });
// A change request makes at most one draft amendment (AUT-138).
crmContractSchema.index({ 'amendments.changeRequestId': 1 }, { sparse: true });

// Retrying a quotation's handoff must never make a second contract for it (AUT-33).
crmContractSchema.index({ quoteId: 1 }, { unique: true, partialFilterExpression: { quoteId: { $type: 'objectId' } } });

// The legal entity that issues it (AUT-195).
crmContractSchema.plugin(legalEntityPlugin, { projectField: 'projectId', accountField: 'accountId' });
crmContractSchema.plugin(baseCurrencyDefault);
export const CrmContract = mongoose.model<ICrmContract>('CrmContract', crmContractSchema);
