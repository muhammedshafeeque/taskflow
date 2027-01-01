import { assertNewWorkAllowed } from './workPause';
import { checkTaxId } from '../../../shared/taxIds';
import { assertTaxIdsLookRight } from '../../../shared/taxIdsAssert';
import { resolveRegion } from '../../core/referenceData/places';
import { addressParts } from '../../../shared/addressFields';
import { DATE_FORMATS, NUMBER_FORMATS } from '../../core/regional';
import mongoose from 'mongoose';
import { industryFields } from '../industries';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContact } from '../models/crmContact.model';
import { CrmActivity } from '../models/crmActivity.model';
import { CrmDeal } from '../models/crmDeal.model';
import { Project } from '../../projects/project.model';
import { CustomerRequest } from '../../customer-portal/customer-request/customerRequest.model';
import { Issue } from '../../issues/issue.model';
import { CrmContract } from '../models/crmContract.model';
import { BillingInvoice } from '../../billing/models/billingInvoice.model';
import { BillingSubscription } from '../../billing/models/billingSubscription.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { Asset } from '../../assets/models/asset.model';
import { DocumentRecord } from '../../documents/models/documentRecord.model';
import { ApiError } from '../../../utils/ApiError';
import { escapeRegex } from '../../../utils/safeUrl';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { logAudit } from '../../auditLogs/logAudit';

export async function listAccounts(
  workspaceId: string | null | undefined,
  opts: { type?: string; search?: string; page?: number; limit?: number } = {}
) {
  const orgId = requireWorkspaceId(workspaceId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: toOrgOid(orgId) };
  if (opts.type) filter.type = opts.type;
  if (opts.search?.trim()) {
    filter.name = { $regex: escapeRegex(opts.search.trim()), $options: 'i' };
  }
  const page = opts.page ?? 1;
  const limit = Math.min(opts.limit ?? 50, 100);
  const skip = (page - 1) * limit;
  const [data, total] = await Promise.all([
    CrmAccount.find(filter).sort({ updatedAt: -1 }).skip(skip).limit(limit).lean(),
    CrmAccount.countDocuments(filter),
  ]);
  return { data, total, page, limit };
}

export async function getAccountById(id: string, workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const account = await CrmAccount.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) })
    .populate('ownerId', 'name email')
    .lean();
  if (!account) throw new ApiError(404, 'Account not found');
  return account;
}

export async function getAccount360(id: string, workspaceId: string | null | undefined) {
  const account = await getAccountById(id, workspaceId);
  const accountOid = new mongoose.Types.ObjectId(id);
  const [contacts, activities, deals, projects, requests, contracts, invoices, subscriptions, tickets, assets, documents] =
    await Promise.all([
      CrmContact.find({ accountId: accountOid }).sort({ isPrimary: -1, name: 1 }).lean(),
      CrmActivity.find({ relatedType: 'account', relatedId: accountOid }).sort({ createdAt: -1 }).limit(50).lean(),
      CrmDeal.find({ accountId: accountOid }).sort({ updatedAt: -1 }).lean(),
      Project.find({ crmAccountId: accountOid }).select('name key archived').lean(),
      (account as { customerOrgId?: mongoose.Types.ObjectId }).customerOrgId
        ? CustomerRequest.find({ customerOrgId: (account as { customerOrgId: mongoose.Types.ObjectId }).customerOrgId })
            .sort({ createdAt: -1 })
            .limit(20)
            .lean()
        : Promise.resolve([]),
      CrmContract.find({ accountId: accountOid }).sort({ updatedAt: -1 }).lean(),
      BillingInvoice.find({ accountId: accountOid }).sort({ issueDate: -1 }).limit(20).lean(),
      BillingSubscription.find({ accountId: accountOid }).sort({ updatedAt: -1 }).lean(),
      ServiceTicket.find({ accountId: accountOid }).sort({ updatedAt: -1 }).limit(20).lean(),
      Asset.find({ accountId: accountOid }).sort({ updatedAt: -1 }).limit(20).lean(),
      DocumentRecord.find({ accountId: accountOid }).sort({ updatedAt: -1 }).limit(20).lean(),
    ]);
  const projectIds = (account as { projectIds?: mongoose.Types.ObjectId[] }).projectIds ?? [];
  const linkedProjects = projects.length
    ? projects
    : projectIds.length
      ? await Project.find({ _id: { $in: projectIds } }).select('name key archived').lean()
      : [];
  const issueIds = (requests as { linkedIssueId?: mongoose.Types.ObjectId }[])
    .map((r) => r.linkedIssueId)
    .filter(Boolean);
  const issues = issueIds.length
    ? await Issue.find({ _id: { $in: issueIds } }).select('key title status').lean()
    : [];

  const invoiced = Math.round(invoices.reduce((s, i) => s + (i.total ?? 0), 0) * 100) / 100;
  const collected = Math.round(invoices.reduce((s, i) => s + (i.amountPaid ?? 0), 0) * 100) / 100;
  const mrr = Math.round(
    subscriptions
      .filter((s) => s.status === 'active')
      .reduce((sum, s) => {
        const monthly = s.billingCycle === 'annual' ? s.amount / 12 : s.billingCycle === 'quarterly' ? s.amount / 3 : s.amount;
        return sum + monthly;
      }, 0) * 100
  ) / 100;
  const financials = {
    lifetimeValue: Math.round((deals.filter((d) => d.status === 'won').reduce((s, d) => s + (d.value ?? 0), 0)) * 100) / 100,
    contractValue: Math.round(contracts.filter((c) => c.status === 'active').reduce((s, c) => s + (c.value ?? 0), 0) * 100) / 100,
    invoiced,
    collected,
    outstanding: Math.round((invoiced - collected) * 100) / 100,
    mrr,
    openTickets: tickets.filter((t) => !['resolved', 'closed'].includes(t.status)).length,
  };

  return {
    account,
    contacts,
    activities,
    deals,
    projects: linkedProjects,
    requests,
    issues,
    contracts,
    invoices,
    subscriptions,
    tickets,
    assets,
    documents,
    financials,
  };
}

const ACCOUNT_TYPES = ['prospect', 'client', 'partner', 'vendor'];

/** Checks and tidies the type, domain, phone and address sent for an account (AUT-308); leaves out what wasn't sent. */
function contactFields(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if ('type' in input && input.type !== undefined) {
    const t = String(input.type ?? '').trim();
    if (!ACCOUNT_TYPES.includes(t)) throw new ApiError(400, `Type must be one of: ${ACCOUNT_TYPES.join(', ')}`);
    out.type = t;
  }
  if ('domain' in input && input.domain !== undefined) {
    const d = String(input.domain ?? '')
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .replace(/\/.*$/, '');
    if (d && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)) throw new ApiError(400, 'Domain must be a web domain, like acme.com');
    out.domain = d || null;
  }
  if ('phone' in input && input.phone !== undefined) {
    const ph = String(input.phone ?? '').trim();
    if (ph && (ph.length > 40 || !/^[+0-9 ()./-]+$/.test(ph) || !/\d/.test(ph))) throw new ApiError(400, 'Phone must be a phone number, like +91 98470 00000');
    out.phone = ph || null;
  }
  if ('billingAddress' in input && input.billingAddress !== undefined) {
    out.billingAddress = String(input.billingAddress ?? '').trim().slice(0, 2000) || null;
  }
  return out;
}

/**
 * A customer's tax ID, checked against the country's format like the company profile's (AUT-366): refused when it
 * looks wrong unless they chose "Save anyway"; one saved before and sent back unchanged is kept.
 */
async function checkedTaxId(input: Record<string, unknown>, where: { billingCountry?: string | null; billingState?: string | null }, before?: string | null) {
  if (input.taxId === undefined) return {};
  const taxId = String(input.taxId ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!taxId) return { taxId: null };
  if (taxId.length > 40) throw new ApiError(400, 'Tax ID is too long');
  const country = where.billingCountry ? String(where.billingCountry).toUpperCase() : null;
  const gstStateCode = country === 'IN' && where.billingState ? resolveRegion('IN', where.billingState)?.gstStateCode ?? null : null;
  const r = checkTaxId(country, taxId, { gstStateCode });
  const problems = r.ok ? [] : [{ number: taxId, label: r.label, problem: r.problem ?? '' }];
  assertTaxIdsLookRight(problems, { confirmed: input.taxIdConfirmed, before: before ? [before] : [], field: 'taxId' });
  return { taxId };
}

export async function createAccount(
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  userId: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const doc = await CrmAccount.create({
    taskflowOrganizationId: toOrgOid(orgId),
    name: String(input.name ?? '').trim(),
    type: input.type ?? 'client',
    ...(await industryFields(orgId, input.industry)),
    size: input.size,
    website: input.website,
    billingAddress: input.billingAddress ?? input.address,
    ...Object.fromEntries(Object.entries(addressParts(input)).filter(([, v]) => v)),
    ...(await checkedTaxId(input, addressParts(input))),
    ...(() => {
      const f = contactFields({ domain: input.domain, phone: input.phone });
      return { ...(f.domain ? { domain: f.domain } : {}), ...(f.phone ? { phone: f.phone } : {}) };
    })(),
    tags: input.tags ?? [],
    ownerId: input.ownerId,
    notes: input.notes,
    customFields: input.customFields,
  });
  logAudit({
    userId,
    action: 'create',
    resourceType: 'crm_account',
    resourceId: String(doc._id),
    meta: { name: doc.name },
  });
  // A vendor made here goes through vendor approval like one made in Procurement (AUT-330).
  if (doc.type === 'vendor') await (await import('../../procurement/vendorProfile.service')).vendorTypeAssigned(orgId, String(doc._id), userId);
  return doc.toObject();
}

export async function updateAccount(
  id: string,
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  userId: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const { pickUpdateFields } = await import('../../../utils/pickUpdateFields');
  // Fields an account doesn't have are refused by name instead of answered 200 and dropped (AUT-308).
  if (input.status !== undefined) throw new ApiError(400, 'Accounts have no status field. Use type: prospect, client, partner or vendor');
  if (input.crmAccountId !== undefined) throw new ApiError(400, "crmAccountId can't be set on an account");
  if (input.address !== undefined) {
    // The account's address is its billing address.
    if (input.billingAddress !== undefined && String(input.billingAddress ?? '') !== String(input.address ?? '')) {
      throw new ApiError(400, 'Send address or billingAddress, not both');
    }
    input = { ...input, billingAddress: input.address };
  }
  const $set = pickUpdateFields(input, [
    'name',
    'type',
    'size',
    'domain',
    'industry',
    'website',
    'phone',
    'ownerId',
    'notes',
    'tags',
    'billingAddress',
    'billingPostalCode',
    'billingCity',
    'billingState',
    'billingCountry',
    'taxId',
    'billingEmail',
    'billingCc',
    'customerOrgId',
    'billingTaxRuleId',
    'billingCurrency',
    'documentDateFormat',
    'documentNumberFormat',
  ]);
  // AUT-263: a known industry saves its name and key; other text is kept as typed.
  let unsetIndustryCode = false;
  if ('industry' in $set) {
    const f = await industryFields(orgId, $set.industry);
    $set.industry = f.industry ?? null;
    if (f.industryCode) $set.industryCode = f.industryCode;
    else unsetIndustryCode = true;
  }
  Object.assign($set, contactFields($set), addressParts($set));
  if ('taxId' in $set) {
    const before = await CrmAccount.findOne({ _id: id, taskflowOrganizationId: toOrgOid(orgId) }).select('taxId billingCountry billingState').lean();
    Object.assign($set, await checkedTaxId({ ...$set, taxIdConfirmed: input.taxIdConfirmed }, { billingCountry: ($set.billingCountry as string | null | undefined) ?? before?.billingCountry, billingState: ($set.billingState as string | null | undefined) ?? before?.billingState }, before?.taxId));
  }
  if ('billingEmail' in $set) {
    // Where invoices and payment reminders go (AUT-154): one address, or none.
    const email = String($set.billingEmail ?? '').trim().toLowerCase();
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError(400, 'Billing email must be one email address');
    $set.billingEmail = email || null;
  }
  if ('billingCc' in $set) {
    // Copies of payment reminders (AUT-312): up to 5 addresses, as a list or separated by commas.
    const raw = $set.billingCc;
    const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[,;\s]+/)).map((e) => String(e ?? '').trim().toLowerCase()).filter(Boolean);
    const bad = list.find((e) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
    if (bad) throw new ApiError(400, `${bad} is not an email address`);
    const unique = [...new Set(list)];
    if (unique.length > 5) throw new ApiError(400, 'Give up to 5 CC addresses');
    $set.billingCc = unique;
  }
  if ('billingCurrency' in $set) {
    // The customer's invoice currency (AUT-151): a three-letter code, or none for the workspace base currency.
    const code = String($set.billingCurrency ?? '').trim().toUpperCase();
    if (code && !/^[A-Z]{3}$/.test(code)) throw new ApiError(400, 'Billing currency must be a three-letter code, like INR or USD');
    $set.billingCurrency = code || null;
  }
  // How this customer's documents write dates and numbers (AUT-251): one of the formats, or none for the workspace's.
  for (const [key, list, label] of [
    ['documentDateFormat', DATE_FORMATS, 'Date format'],
    ['documentNumberFormat', NUMBER_FORMATS, 'Number format'],
  ] as const) {
    if (!(key in $set)) continue;
    const v = String($set[key] ?? '').trim();
    if (v && !(list as readonly string[]).includes(v)) throw new ApiError(400, `${label} must be one of: ${list.join(', ')}`);
    $set[key] = v || null;
  }
  if ('billingTaxRuleId' in $set) {
    // The customer's tax rule (AUT-149): one of this workspace's, or none.
    const ruleId = $set.billingTaxRuleId;
    if (!ruleId) $set.billingTaxRuleId = null;
    else {
      const { BillingTaxRule } = await import('../../billing/models/billingTaxRule.model');
      if (!mongoose.isValidObjectId(ruleId) || !(await BillingTaxRule.exists({ _id: ruleId, taskflowOrganizationId: toOrgOid(orgId) }))) {
        throw new ApiError(400, 'Unknown tax rule');
      }
    }
  }
  const before = await CrmAccount.findOneAndUpdate(
    { _id: id, taskflowOrganizationId: toOrgOid(orgId) },
    { $set, ...(unsetIndustryCode ? { $unset: { industryCode: 1 } } : {}) },
    { new: false }
  )
    .select('type')
    .lean();
  if (!before) throw new ApiError(404, 'Account not found');
  // An account changed to vendor goes through vendor approval like one made in Procurement (AUT-330).
  if ($set.type === 'vendor' && before.type !== 'vendor') await (await import('../../procurement/vendorProfile.service')).vendorTypeAssigned(orgId, id, userId);
  const updated = await CrmAccount.findById(id).lean();
  if (!updated) throw new ApiError(404, 'Account not found');
  logAudit({ userId, action: 'update', resourceType: 'crm_account', resourceId: id, meta: { name: updated.name } });
  return updated;
}

export async function deleteAccount(id: string, workspaceId: string | null | undefined, userId: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const deleted = await CrmAccount.findOneAndDelete({ _id: id, taskflowOrganizationId: toOrgOid(orgId) });
  if (!deleted) throw new ApiError(404, 'Account not found');
  await CrmContact.deleteMany({ taskflowOrganizationId: toOrgOid(orgId), accountId: id });
  logAudit({ userId, action: 'delete', resourceType: 'crm_account', resourceId: id });
  return { ok: true };
}

export async function linkProject(accountId: string, projectId: string, workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const account = await CrmAccount.findOne({ _id: accountId, taskflowOrganizationId: toOrgOid(orgId) });
  if (!account) throw new ApiError(404, 'Account not found');
  const project = await Project.findOne({ _id: projectId, taskflowOrganizationId: toOrgOid(orgId) });
  if (!project) throw new ApiError(404, 'Project not found');
  if (!account.projectIds.some((x) => String(x) === projectId)) await assertNewWorkAllowed(orgId, { accountId });
  const pid = new mongoose.Types.ObjectId(projectId);
  if (!account.projectIds.some((x) => String(x) === projectId)) {
    account.projectIds.push(pid);
    await account.save();
  }
  await Project.findByIdAndUpdate(projectId, { $set: { crmAccountId: account._id } });
  return account.toObject();
}
