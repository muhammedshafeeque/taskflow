/**
 * AUT-245: the CRM's editable pick lists, with today's options as the defaults and today's keys, so stored records,
 * assignment rules, territories and imports keep working after the upgrade.
 */
import mongoose from 'mongoose';
import { registerPickList } from '../core/pickLists';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { CrmLead } from './models/crmLead.model';
import { CrmActivity } from './models/crmActivity.model';
import { CrmCampaign } from './models/crmCampaign.model';
import { CrmQuote } from './models/crmQuote.model';
import { BillingInvoice } from '../billing/models/billingInvoice.model';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const CRM_MANAGE = [T.CRM.SETTINGS.MANAGE];
type Oid = mongoose.Types.ObjectId;

/** Rename an option in the match lists of assignment rules (and territories), for a merge. */
async function replaceInRules(orgId: Oid, field: string, from: string, to: string, territories = false) {
  // By model name, so the rule and territory modules can import this file without a cycle; loading them here, when a
  // merge runs, registers the models even where nothing else has imported them yet.
  await import('./leads/leadAssignment');
  if (territories) await import('./territories/territories.service');
  const rules = await mongoose.model('CrmLeadAssignment').findOne({ taskflowOrganizationId: orgId });
  if (rules) {
    let changed = false;
    for (const r of (rules as unknown as { rules: Array<{ match: Record<string, string[]> }> }).rules) {
      const list = r.match?.[field];
      if (Array.isArray(list) && list.includes(from)) {
        r.match[field] = [...new Set(list.map((v) => (v === from ? to : v)))];
        changed = true;
      }
    }
    if (changed) {
      rules.markModified('rules');
      await rules.save();
    }
  }
  if (territories) {
    const all = await mongoose.model('CrmTerritory').find({ taskflowOrganizationId: orgId, [`match.${field}`]: from });
    for (const t of all) {
      const m = t.match as unknown as Record<string, string[]>;
      m[field] = [...new Set(m[field].map((v) => (v === from ? to : v)))];
      t.markModified('match');
      await t.save();
    }
  }
}

registerPickList({
  key: 'crm.lead_source',
  module: 'crm',
  label: 'Lead sources',
  description: 'Where a lead came from. Assignment rules can route by source.',
  defaults: [
    { key: 'website', label: 'Website', system: true },
    { key: 'email', label: 'Inbound email', system: true },
    { key: 'referral', label: 'Referral' },
    { key: 'linkedin', label: 'LinkedIn' },
    { key: 'cold', label: 'Cold outreach' },
    { key: 'partner', label: 'Partner' },
    { key: 'event', label: 'Event / webinar' },
    { key: 'rfp', label: 'RFP / tender' },
    { key: 'other', label: 'Other', system: true },
  ],
  manage: CRM_MANAGE,
  usage: (orgId, key) => CrmLead.countDocuments({ taskflowOrganizationId: orgId, source: key }),
  replace: async (orgId, from, to) => {
    await CrmLead.updateMany({ taskflowOrganizationId: orgId, source: from }, { $set: { source: to } });
    await replaceInRules(orgId, 'sources', from, to);
  },
});

registerPickList({
  key: 'crm.lead_service',
  module: 'crm',
  label: 'Services',
  description: 'What a lead is interested in buying.',
  defaults: [
    { key: 'custom_dev', label: 'Custom development' },
    { key: 'staff_aug', label: 'Staff augmentation' },
    { key: 'cloud', label: 'Cloud / DevOps' },
    { key: 'support_amc', label: 'Support / AMC' },
    { key: 'product', label: 'Product license' },
    { key: 'consulting', label: 'Consulting' },
    { key: 'integration', label: 'Integrations' },
    { key: 'other', label: 'Other', system: true },
  ],
  manage: CRM_MANAGE,
  usage: (orgId, key) => CrmLead.countDocuments({ taskflowOrganizationId: orgId, serviceInterest: key }),
  replace: async (orgId, from, to) => {
    const leads = await CrmLead.find({ taskflowOrganizationId: orgId, serviceInterest: from }).select('serviceInterest');
    for (const l of leads) {
      const list = (l as unknown as { serviceInterest: string[] }).serviceInterest;
      await CrmLead.updateOne({ _id: l._id }, { $set: { serviceInterest: [...new Set(list.map((v) => (v === from ? to : v)))] } });
    }
    await replaceInRules(orgId, 'serviceInterests', from, to);
  },
});

registerPickList({
  key: 'crm.company_size',
  module: 'crm',
  label: 'Company sizes',
  description: 'How big a lead’s company is. Assignment rules and territories can route by size.',
  defaults: [
    { key: 'startup', label: 'Startup' },
    { key: 'smb', label: 'SMB' },
    { key: 'mid_market', label: 'Mid-market' },
    { key: 'enterprise', label: 'Enterprise' },
  ],
  manage: CRM_MANAGE,
  usage: (orgId, key) => CrmLead.countDocuments({ taskflowOrganizationId: orgId, companySize: key }),
  replace: async (orgId, from, to) => {
    await CrmLead.updateMany({ taskflowOrganizationId: orgId, companySize: from }, { $set: { companySize: to } });
    await replaceInRules(orgId, 'companySizes', from, to, true);
  },
});

registerPickList({
  key: 'crm.activity_type',
  module: 'crm',
  label: 'Activity types',
  description: 'Kinds of CRM activity. The standard ones drive follow-ups, the deal copilot and meeting notes, so they can be renamed but not switched off.',
  defaults: [
    { key: 'call', label: 'Call', system: true },
    { key: 'meeting', label: 'Meeting', system: true },
    { key: 'email', label: 'Email', system: true },
    { key: 'task', label: 'Task', system: true },
    { key: 'note', label: 'Note', system: true },
    { key: 'demo', label: 'Demo', system: true },
    { key: 'follow_up', label: 'Follow-up', system: true },
  ],
  manage: CRM_MANAGE,
  usage: (orgId, key) => CrmActivity.countDocuments({ taskflowOrganizationId: orgId, type: key }),
  replace: async (orgId, from, to) => {
    await CrmActivity.updateMany({ taskflowOrganizationId: orgId, type: from }, { $set: { type: to } });
  },
});

registerPickList({
  key: 'crm.campaign_type',
  module: 'crm',
  label: 'Campaign types',
  defaults: [
    { key: 'inbound', label: 'Inbound' },
    { key: 'outbound', label: 'Outbound' },
    { key: 'event', label: 'Event' },
    { key: 'partner', label: 'Partner' },
    { key: 'other', label: 'Other', system: true },
  ],
  manage: [...CRM_MANAGE, T.CRM.CAMPAIGN.UPDATE],
  usage: (orgId, key) => CrmCampaign.countDocuments({ taskflowOrganizationId: orgId, type: key }),
  replace: async (orgId, from, to) => {
    await CrmCampaign.updateMany({ taskflowOrganizationId: orgId, type: from }, { $set: { type: to } });
  },
});

/** One list for quote and invoice lines, so a line keeps its category from quote to invoice. Keys are today's names. */
registerPickList({
  key: 'billing.line_category',
  module: 'crm',
  label: 'Quote and invoice line categories',
  description: 'Shown on quotation and invoice lines.',
  defaults: ['Frontend', 'Backend', 'Mobile', 'Integration', 'DevOps', 'QA', 'Design', 'Support', 'Other'].map((name) => ({ key: name, label: name, ...(name === 'Other' ? { system: true } : {}) })),
  manage: [...CRM_MANAGE, T.BILLING.INVOICE.MANAGE],
  usage: async (orgId, key) =>
    (await CrmQuote.countDocuments({ taskflowOrganizationId: orgId, 'lineItems.category': key })) + (await BillingInvoice.countDocuments({ taskflowOrganizationId: orgId, 'lines.category': key })),
  replace: async (orgId, from, to) => {
    await CrmQuote.updateMany({ taskflowOrganizationId: orgId, 'lineItems.category': from }, { $set: { 'lineItems.$[l].category': to } }, { arrayFilters: [{ 'l.category': from }] });
    await BillingInvoice.updateMany({ taskflowOrganizationId: orgId, 'lines.category': from }, { $set: { 'lines.$[l].category': to } }, { arrayFilters: [{ 'l.category': from }] });
  },
});

/**
 * AUT-246: contract kinds. The five standard kinds carry meaning in the code (MSAs hold statements of work, retainers
 * and AMCs count hours used, each family has its own permissions), so they stay on. A kind the workspace adds belongs
 * to the general contract permissions, like hourly and other.
 */
registerPickList({
  key: 'crm.contract_kind',
  module: 'contracts',
  label: 'Contract kinds',
  description: 'What a contract is. Kinds you add use the general contract permissions, like Hourly and Other.',
  defaults: [
    { key: 'msa', label: 'MSA', system: true },
    { key: 'retainer', label: 'Retainer', system: true },
    { key: 'amc', label: 'AMC', system: true },
    { key: 'hourly', label: 'Hourly', system: true },
    { key: 'other', label: 'Other', system: true },
  ],
  manage: [T.CRM.SETTINGS.MANAGE, T.CONTRACTS.MSA.MANAGE],
  usage: (orgId: Oid, key: string) => mongoose.model('CrmContract').countDocuments({ taskflowOrganizationId: orgId, kind: key }),
  replace: async (orgId: Oid, from: string, to: string) => {
    await mongoose.model('CrmContract').updateMany({ taskflowOrganizationId: orgId, kind: from }, { $set: { kind: to } });
  },
});
