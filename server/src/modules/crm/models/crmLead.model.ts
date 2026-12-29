import mongoose, { Document, Schema } from 'mongoose';
import {
  CRM_LEAD_DECISION_ROLES,
  CRM_LEAD_STATUSES,
  CRM_LEAD_TIMELINES,
  type CrmLeadStatus,
} from '../leads/leads.constants';
import { baseCurrencyDefault } from '../../core/baseCurrency';
import { phoneFieldsPlugin } from '../../core/phoneFields.plugin';

export type { CrmLeadStatus };

export interface ICrmLead extends Document {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  title: string;
  source: string;
  status: CrmLeadStatus;
  score?: number;
  assigneeId?: mongoose.Types.ObjectId;
  contactName?: string;
  contactEmail?: string;
  /** The contact email is at a throwaway domain (AUT-273). Marked, never refused. */
  throwawayEmail?: boolean;
  contactPhone?: string;
  /** International form of contactPhone, e.g. +919876543210 (AUT-261). */
  contactPhoneE164?: string;
  jobTitle?: string;
  companyName?: string;
  website?: string;
  industry?: string;
  /** The industry's key in the Industries pick list (AUT-263), when the text names one. */
  industryCode?: string;
  companySize?: string;
  country?: string;
  /** Two-letter code beside the country (AUT-258). */
  countryCode?: string;
  /** State, province or region within the country; used by territory matching (AUT-47). */
  region?: string;
  /** ISO 3166-2 code beside the region (AUT-259). */
  regionCode?: string;
  /** Sales territory (AUT-47): matched automatically unless territoryManual. */
  territoryId?: mongoose.Types.ObjectId;
  territoryManual?: boolean;
  serviceInterest: string[];
  techStack?: string;
  estimatedBudget?: number;
  currency?: string;
  timeline?: string;
  decisionRole?: string;
  campaign?: string;
  campaignId?: mongoose.Types.ObjectId;
  tags: string[];
  competitor?: string;
  ndaRequired?: boolean;
  rfpReceived?: boolean;
  nextFollowUpAt?: Date;
  disqualifyReason?: string;
  additionalContacts: Array<{
    name?: string;
    email?: string;
    phone?: string;
    /** International form of the phone (AUT-261). */
    phoneE164?: string;
    jobTitle?: string;
    decisionRole?: string;
    contactId?: mongoose.Types.ObjectId;
  }>;
  accountId?: mongoose.Types.ObjectId;
  customerOrgId?: mongoose.Types.ObjectId;
  dealId?: mongoose.Types.ObjectId;
  /** Leads merged into this one; their old ids still resolve here. */
  mergedLeadIds: mongoose.Types.ObjectId[];
  /** Automatic assignments by the CRM assignment rules (AUT-46), oldest first. */
  assignmentLog: Array<{
    at: Date;
    assigneeId: mongoose.Types.ObjectId;
    ruleId?: mongoose.Types.ObjectId;
    ruleName?: string;
    teamId?: mongoose.Types.ObjectId;
    method?: string;
    byId?: mongoose.Types.ObjectId;
  }>;
  notes?: string;
  createdAt: Date;
  updatedAt: Date;
}

const crmLeadSchema = new Schema<ICrmLead>(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    title: { type: String, required: true, trim: true },
    source: { type: String, default: 'website', trim: true },
    status: { type: String, enum: CRM_LEAD_STATUSES, default: 'new', index: true },
    score: { type: Number, min: 0, max: 100 },
    assigneeId: { type: Schema.Types.ObjectId, ref: 'User' },
    contactName: { type: String, trim: true },
    contactEmail: { type: String, lowercase: true, trim: true },
    throwawayEmail: { type: Boolean },
    contactPhone: { type: String, trim: true },
    jobTitle: { type: String, trim: true },
    companyName: { type: String, trim: true },
    website: { type: String, trim: true },
    industry: { type: String, trim: true },
    industryCode: { type: String },
    // Checked against the workspace's company sizes when saved (AUT-245).
    companySize: { type: String, trim: true },
    country: { type: String, trim: true },
    /** Two-letter code beside the country text (AUT-258); empty when the text matched no country for certain. */
    countryCode: { type: String, uppercase: true, trim: true },
    region: { type: String, trim: true },
    /** ISO 3166-2 code beside the region text, e.g. IN-KL (AUT-259). */
    regionCode: { type: String, uppercase: true, trim: true },
    territoryId: { type: Schema.Types.ObjectId, ref: 'CrmTerritory' },
    territoryManual: { type: Boolean },
    serviceInterest: { type: [String], default: [] },
    techStack: { type: String, trim: true },
    estimatedBudget: { type: Number, min: 0 },
    currency: { type: String, required: true, trim: true, uppercase: true },
    timeline: { type: String, enum: CRM_LEAD_TIMELINES },
    decisionRole: { type: String, enum: CRM_LEAD_DECISION_ROLES },
    campaign: { type: String, trim: true },
    campaignId: { type: Schema.Types.ObjectId, ref: 'CrmCampaign' },
    tags: { type: [String], default: [] },
    competitor: { type: String, trim: true },
    ndaRequired: { type: Boolean, default: false },
    rfpReceived: { type: Boolean, default: false },
    nextFollowUpAt: { type: Date },
    disqualifyReason: { type: String, trim: true },
    additionalContacts: {
      type: [
        {
          name: { type: String, trim: true },
          email: { type: String, lowercase: true, trim: true },
          phone: { type: String, trim: true },
          phoneE164: { type: String },
          jobTitle: { type: String, trim: true },
          decisionRole: { type: String, enum: CRM_LEAD_DECISION_ROLES },
          contactId: { type: Schema.Types.ObjectId, ref: 'CrmContact' },
        },
      ],
      default: [],
    },
    accountId: { type: Schema.Types.ObjectId, ref: 'CrmAccount' },
    customerOrgId: { type: Schema.Types.ObjectId, ref: 'CustomerOrg' },
    dealId: { type: Schema.Types.ObjectId, ref: 'CrmDeal' },
    mergedLeadIds: { type: [Schema.Types.ObjectId], default: [] },
    assignmentLog: {
      type: [
        {
          _id: false,
          at: { type: Date, default: Date.now },
          assigneeId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
          ruleId: { type: Schema.Types.ObjectId },
          ruleName: { type: String },
          teamId: { type: Schema.Types.ObjectId, ref: 'ResourceTeam' },
          method: { type: String },
          byId: { type: Schema.Types.ObjectId, ref: 'User' },
        },
      ],
      default: [],
    },
    notes: { type: String },
  },
  { timestamps: true }
);

// The contact's phone in its international form beside what was typed (AUT-261).
crmLeadSchema.plugin(phoneFieldsPlugin, { fields: [{ path: 'contactPhone', e164: 'contactPhoneE164' }], arrays: [{ path: 'additionalContacts', phone: 'phone', e164: 'phoneE164' }], countryField: 'countryCode' });
crmLeadSchema.index({ taskflowOrganizationId: 1, status: 1, createdAt: -1 });
crmLeadSchema.index({ taskflowOrganizationId: 1, assigneeId: 1, status: 1 });
crmLeadSchema.index({ taskflowOrganizationId: 1, contactEmail: 1 });
crmLeadSchema.index({ taskflowOrganizationId: 1, nextFollowUpAt: 1 });
crmLeadSchema.index({ taskflowOrganizationId: 1, mergedLeadIds: 1 });

crmLeadSchema.index({ nextFollowUpAt: 1 });
crmLeadSchema.index({ taskflowOrganizationId: 1, territoryId: 1 });

crmLeadSchema.plugin(baseCurrencyDefault);
export const CrmLead = mongoose.model<ICrmLead>('CrmLead', crmLeadSchema);
