/**
 * Vendor records in Procurement (AUT-200): edit and deactivate vendors, keep their tax registrations, bank accounts,
 * payment terms, contacts and documents, approve new vendors before POs or bills go to them, and a vendor 360 with
 * POs, bills, spend, on-time delivery and rejection rate.
 */
import mongoose from 'mongoose';
import { taxRegistrationProblems } from '../../shared/taxIds';
import { assertTaxIdsLookRight } from '../../shared/taxIdsAssert';
import { resolveCountry, resolveRegion } from '../core/referenceData/places';
import { addressParts } from '../../shared/addressFields';
import { industryFields } from '../crm/industries';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { VendorBankAccount, VendorBill } from '../ledger/ledger.models';
import { cleanBankInput } from '../hrms/bankPayments.service';
import { PurchaseOrder } from './models/purchaseOrder.model';
import { ProcurementSettings } from './models/procurementSettings.model';
import { VENDOR_DOC_KINDS, VENDOR_TAX_KINDS, VendorProfile, type IVendorProfile } from './models/vendorProfile.model';
import { decryptSecret, encryptSecret } from '../../utils/secretCrypto';
import { saveUpload } from '../uploads/files.service';
import { logAudit } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { canDecideRecord, decideForRecord, isApprovalChainEnabled, submitForApproval } from '../approvals/approvals.service';

const VENDOR = TASK_FLOW_PERMISSIONS.TASKFLOW.PROCUREMENT.VENDOR;
type Oid = mongoose.Types.ObjectId;
type Ws = string | null | undefined;
export type VendorActor = { userId: string; permissions?: string[] };
type UploadedFile = { buffer: Buffer; originalName: string; mimeType: string };

const round2 = (n: number) => Math.round(n * 100) / 100;
const text = (v: unknown, max: number) => String(v ?? '').trim().slice(0, max);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ── Checks other modules use ────────────────────────────────────────────────

/**
 * Refuse a PO or bill to a vendor that is deactivated, waiting for approval, or rejected. Vendors without a
 * Procurement profile (made before AUT-200, or in CRM) count as approved and active.
 */
export async function assertVendorUsable(orgOid: Oid, vendorId: unknown, use: 'po' | 'bill') {
  if (!vendorId || !mongoose.isValidObjectId(String(vendorId))) return;
  const p = await VendorProfile.findOne({ taskflowOrganizationId: orgOid, accountId: vendorId }).select('active approvalStatus').lean();
  if (!p) return;
  const what = use === 'po' ? 'purchase orders' : 'bills';
  if (p.active === false) throw new ApiError(400, `This vendor is deactivated, so no new ${what} can be raised to it`);
  if (p.approvalStatus === 'pending_approval') throw new ApiError(400, `This vendor is waiting for approval, so no ${what} can be raised to it yet`);
  if (p.approvalStatus === 'rejected') throw new ApiError(400, `This vendor was not approved, so no ${what} can be raised to it`);
  if (use === 'po') await assertVendorDocumentsValid(orgOid, vendorId);
}

const DOC_LABELS: Record<string, string> = { registration: 'registration', tax_certificate: 'tax certificate', nda: 'NDA', insurance: 'insurance', contract: 'contract', bank_letter: 'bank letter', other: 'document' };

/** Each document's state: expired, expiring within `days`, or fine (AUT-332). The newest of a kind is what counts. */
export function documentStates(docs: Array<{ kind: string; expiresOn?: Date | null; uploadedAt?: Date }>, now = new Date(), days = 30) {
  const latest = new Map<string, { kind: string; expiresOn?: Date | null }>();
  for (const d of [...docs].sort((a, b) => new Date(a.uploadedAt ?? 0).getTime() - new Date(b.uploadedAt ?? 0).getTime())) {
    const cur = latest.get(d.kind);
    // A newer upload of the same kind replaces it; one with a later expiry wins over one with none.
    if (!cur || !cur.expiresOn || (d.expiresOn && new Date(d.expiresOn) >= new Date(cur.expiresOn))) latest.set(d.kind, d);
  }
  const soon = now.getTime() + days * 86_400_000;
  return [...latest.values()].map((d) => ({
    kind: d.kind,
    expiresOn: d.expiresOn ?? null,
    state: !d.expiresOn ? ('valid' as const) : new Date(d.expiresOn).getTime() < now.getTime() ? ('expired' as const) : new Date(d.expiresOn).getTime() <= soon ? ('expiring' as const) : ('valid' as const),
  }));
}

/** Procurement settings can require some document kinds to be on file and valid before a PO goes to the vendor. */
export async function assertVendorDocumentsValid(orgOid: Oid, vendorId: unknown) {
  const { ProcurementSettings } = await import('./models/procurementSettings.model');
  const s = (await ProcurementSettings.findOne({ taskflowOrganizationId: orgOid }).select('requiredVendorDocuments').lean()) as { requiredVendorDocuments?: string[] } | null;
  const required = s?.requiredVendorDocuments ?? [];
  if (!required.length) return;
  const p = await VendorProfile.findOne({ taskflowOrganizationId: orgOid, accountId: vendorId }).select('documents').lean();
  const states = new Map(documentStates((p?.documents ?? []) as never).map((d) => [d.kind, d]));
  const problems = required.flatMap((k) => {
    const d = states.get(k);
    if (!d) return [`no ${DOC_LABELS[k] ?? k} on file`];
    if (d.state === 'expired') return [`the ${DOC_LABELS[k] ?? k} expired on ${new Date(d.expiresOn!).toISOString().slice(0, 10)}`];
    return [];
  });
  if (problems.length) throw new ApiError(400, `This vendor can't get a purchase order yet: ${problems.join(' and ')}. Upload a current one on the vendor page`, { code: 'VENDOR_DOCUMENTS' });
}

/** Days from bill date to due date for a vendor: its payment terms, else 30. */
export async function vendorPaymentTermsDays(orgOid: Oid, vendorId: unknown): Promise<number> {
  if (!vendorId || !mongoose.isValidObjectId(String(vendorId))) return 30;
  const p = await VendorProfile.findOne({ taskflowOrganizationId: orgOid, accountId: vendorId }).select('paymentTermsDays').lean();
  return p?.paymentTermsDays ?? 30;
}

// ── Reading ─────────────────────────────────────────────────────────────────

async function vendorAccount(orgOid: Oid, id: string) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Vendor not found');
  const acc = await CrmAccount.findOne({ _id: id, taskflowOrganizationId: orgOid, type: 'vendor' });
  if (!acc) throw new ApiError(404, 'Vendor not found');
  return acc;
}

async function profileFor(orgOid: Oid, accountId: Oid) {
  return (
    (await VendorProfile.findOne({ taskflowOrganizationId: orgOid, accountId })) ??
    (await VendorProfile.findOneAndUpdate(
      { taskflowOrganizationId: orgOid, accountId },
      { $setOnInsert: { taskflowOrganizationId: orgOid, accountId, approvalStatus: 'approved', active: true } },
      { upsert: true, new: true }
    ))!
  );
}

const maskTail = (last4: string) => (last4 ? `•••• ${last4}` : '');

/** The profile as screens see it: bank account numbers masked, document storage keys left out. */
type BankRow = { _id: unknown; accountName: string; bankName?: string | null; branch?: string | null; last4: string; ibanEnc?: string | null; routingType?: string | null; routingCode?: string | null; updatedAt?: Date | null };

function profileView(p: Partial<IVendorProfile> | null, bank: BankRow | null = null) {
  return {
    approvalStatus: p?.approvalStatus ?? 'approved',
    submittedBy: p?.submittedBy ? String(p.submittedBy) : null,
    submittedAt: p?.submittedAt ?? null,
    decidedBy: p?.decidedBy ? String(p.decidedBy) : null,
    decidedAt: p?.decidedAt ?? null,
    decisionNote: p?.decisionNote ?? null,
    active: p?.active !== false,
    deactivatedAt: p?.deactivatedAt ?? null,
    deactivationReason: p?.deactivationReason ?? null,
    paymentTermsDays: p?.paymentTermsDays ?? null,
    taxRegistrations: (p?.taxRegistrations ?? []).map((t) => ({ _id: String(t._id), kind: t.kind, number: t.number, country: t.country ?? '' })),
    // Where the vendor is paid: the one account payment runs pay into (AUT-166), shown masked.
    bankAccounts: bank
      ? [
          {
            _id: String(bank._id),
            accountName: bank.accountName,
            bankName: bank.bankName ?? '',
            branch: bank.branch ?? '',
            accountNumber: maskTail(bank.last4),
            hasIban: Boolean(bank.ibanEnc),
            routingType: bank.routingType ?? 'other',
            routingCode: bank.routingCode ?? '',
            currency: '',
            primary: true,
            addedAt: bank.updatedAt ?? null,
          },
        ]
      : [],
    contacts: (p?.contacts ?? []).map((c) => ({ _id: String(c._id), name: c.name, email: c.email ?? '', phone: c.phone ?? '', role: c.role ?? '', primary: Boolean(c.primary) })),
    documents: (p?.documents ?? []).map((d) => ({
      _id: String(d._id),
      kind: d.kind,
      title: d.title,
      originalName: d.originalName,
      mimeType: d.mimeType,
      size: d.size,
      expiresOn: d.expiresOn ?? null,
      uploadedAt: d.uploadedAt,
      // AUT-332: expired or expiring within 30 days, so the vendor page can flag it.
      expiry: !d.expiresOn ? 'none' : documentStates([d as never])[0].state,
    })),
    expiredDocuments: documentStates((p?.documents ?? []) as never).filter((d) => d.state === 'expired').map((d) => d.kind),
  };
}

/** Vendors with their Procurement state, for the vendor list and PO forms. */
export async function listVendors(ws: Ws): Promise<Array<Record<string, unknown>>> {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const [accounts, profiles, banks] = await Promise.all([
    CrmAccount.find({ taskflowOrganizationId: orgOid, type: 'vendor' }).sort({ name: 1 }).lean(),
    VendorProfile.find({ taskflowOrganizationId: orgOid }).lean(),
    VendorBankAccount.find({ taskflowOrganizationId: orgOid }).select('vendorAccountId').lean(),
  ]);
  const byAccount = new Map(profiles.map((p) => [String(p.accountId), p]));
  const withBank = new Set(banks.map((b) => String(b.vendorAccountId)));
  return accounts.map((a) => {
    const v = profileView(byAccount.get(String(a._id)) ?? null);
    return {
      ...a,
      vendor: {
        approvalStatus: v.approvalStatus,
        active: v.active,
        paymentTermsDays: v.paymentTermsDays,
        taxRegistrations: v.taxRegistrations,
        primaryContact: v.contacts.find((c) => c.primary) ?? v.contacts[0] ?? null,
        bankAccounts: withBank.has(String(a._id)) ? 1 : 0,
        documents: v.documents.length,
        // The kinds whose newest document has expired (AUT-332).
        expiredDocuments: v.expiredDocuments,
      },
    };
  });
}

/**
 * Vendor 360: the record, its POs and bills, what was spent with it, how often its deliveries came on time and how
 * much of what it delivered was turned away.
 */
export async function getVendor(ws: Ws, id: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const acc = await vendorAccount(orgOid, id);
  const [profile, bank, pos, bills] = await Promise.all([
    VendorProfile.findOne({ taskflowOrganizationId: orgOid, accountId: acc._id }).lean(),
    VendorBankAccount.findOne({ taskflowOrganizationId: orgOid, vendorAccountId: acc._id }).lean(),
    PurchaseOrder.find({ taskflowOrganizationId: orgOid, vendorAccountId: acc._id }).select('poNumber title status total currency expectedDate receivedDate receipts lines createdAt').sort({ createdAt: -1 }).lean(),
    VendorBill.find({ taskflowOrganizationId: orgOid, vendorAccountId: acc._id }).select('number vendorBillRef status total amountPaid amountCredited currency billDate dueDate purchaseOrderId').sort({ billDate: -1 }).lean(),
  ]);
  const live = bills.filter((b) => b.status !== 'void');
  const spendByCurrency: Record<string, { billed: number; paid: number; open: number }> = {};
  for (const b of live) {
    const c = (spendByCurrency[b.currency] ??= { billed: 0, paid: 0, open: 0 });
    c.billed = round2(c.billed + b.total);
    c.paid = round2(c.paid + (b.amountPaid ?? 0));
    if (b.status === 'approved' || b.status === 'pending_approval' || b.status === 'draft') c.open = round2(c.open + b.total - (b.amountPaid ?? 0) - (b.amountCredited ?? 0));
  }
  // On time: a fully received PO whose last delivery came by the end of its expected day.
  const due = pos.filter((p) => p.status === 'received' && p.expectedDate && p.receivedDate);
  const onTime = due.filter((p) => new Date(p.receivedDate!).getTime() <= new Date(p.expectedDate!).setHours(23, 59, 59, 999)).length;
  let accepted = 0;
  let rejected = 0;
  for (const p of pos) for (const r of p.receipts ?? []) for (const l of r.lines ?? []) { accepted += l.receivedQty ?? 0; rejected += l.rejectedQty ?? 0; }
  const late = pos.filter((p) => ['approved', 'ordered', 'partially_received'].includes(p.status) && p.expectedDate && new Date(p.expectedDate).setHours(23, 59, 59, 999) < Date.now()).length;
  return {
    account: acc.toObject(),
    profile: profileView(profile, bank as BankRow | null),
    // Tax IDs whose format looks wrong for the country, saved before the check or with "Save anyway" (AUT-366).
    taxWarnings: vendorTaxProblems((profile?.taxRegistrations ?? []) as Array<{ kind: string; number: string; country?: string }>, acc),
    purchaseOrders: pos.slice(0, 50).map((p) => ({ _id: String(p._id), poNumber: p.poNumber, title: p.title, status: p.status, total: p.total, currency: p.currency, expectedDate: p.expectedDate ?? null, receivedDate: p.receivedDate ?? null })),
    bills: live.slice(0, 50).map((b) => ({ _id: String(b._id), number: b.number, vendorBillRef: b.vendorBillRef ?? null, status: b.status, total: b.total, amountPaid: b.amountPaid ?? 0, currency: b.currency, billDate: b.billDate, dueDate: b.dueDate ?? null })),
    stats: {
      purchaseOrders: pos.length,
      openPurchaseOrders: pos.filter((p) => !['received', 'cancelled'].includes(p.status)).length,
      bills: live.length,
      spendByCurrency,
      deliveriesDue: due.length,
      onTimeDeliveryRate: due.length ? round2((onTime / due.length) * 100) : null,
      lateOpenOrders: late,
      unitsAccepted: accepted,
      unitsRejected: rejected,
      rejectionRate: accepted + rejected ? round2((rejected / (accepted + rejected)) * 100) : null,
    },
  };
}

// ── Writing ─────────────────────────────────────────────────────────────────

/** The tax registrations' format problems for this vendor's country and state (AUT-366). */
function vendorTaxProblems(regs: Array<{ kind: string; number: string; country?: string }>, acc: { billingCountry?: string | null; billingState?: string | null }) {
  const country = acc.billingCountry || null;
  const gstStateCode = country === 'IN' && acc.billingState ? resolveRegion('IN', acc.billingState)?.gstStateCode ?? null : null;
  return taxRegistrationProblems(
    regs.map((r) => ({ ...r, country: r.country ? resolveCountry(r.country)?.iso2 ?? r.country : undefined })),
    { country, gstStateCode }
  );
}

function parseTaxRegistrations(raw: unknown) {
  if (!Array.isArray(raw)) throw new ApiError(400, 'Tax registrations must be a list');
  if (raw.length > 20) throw new ApiError(400, 'At most 20 tax registrations');
  return raw.map((r: Record<string, unknown>) => {
    const kind = String(r.kind ?? 'other');
    if (!(VENDOR_TAX_KINDS as readonly string[]).includes(kind)) throw new ApiError(400, `Tax registration type must be one of ${VENDOR_TAX_KINDS.join(', ')}`);
    const number = text(r.number, 40).toUpperCase();
    if (!number) throw new ApiError(400, 'Each tax registration needs its number');
    if (kind === 'gstin' && !/^[0-9]{2}[A-Z0-9]{13}$/.test(number)) throw new ApiError(400, `${number} is not a 15-character GSTIN`);
    if (kind === 'pan' && !/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(number)) throw new ApiError(400, `${number} is not a valid PAN`);
    return { kind, number, ...(r.country ? { country: text(r.country, 60) } : {}) };
  });
}

function parseContacts(raw: unknown) {
  if (!Array.isArray(raw)) throw new ApiError(400, 'Contacts must be a list');
  if (raw.length > 50) throw new ApiError(400, 'At most 50 contacts');
  const out = raw.map((r: Record<string, unknown>) => {
    const name = text(r.name, 120);
    if (!name) throw new ApiError(400, 'Each contact needs a name');
    const email = text(r.email, 200).toLowerCase();
    if (email && !EMAIL_RE.test(email)) throw new ApiError(400, `${email} is not an email address`);
    return { name, ...(email ? { email } : {}), ...(r.phone ? { phone: text(r.phone, 40) } : {}), ...(r.role ? { role: text(r.role, 80) } : {}), primary: Boolean(r.primary) };
  });
  if (out.filter((c) => c.primary).length > 1) throw new ApiError(400, 'Only one contact can be the main contact');
  return out;
}

function parseTerms(raw: unknown): number | null {
  if (raw === null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 365) throw new ApiError(400, 'Payment terms are a whole number of days from 0 to 365');
  return n;
}

async function requireApproval(orgOid: Oid) {
  return Boolean((await ProcurementSettings.findOne({ taskflowOrganizationId: orgOid }).select('requireVendorApproval').lean())?.requireVendorApproval);
}

/** Send a vendor for approval: the approval chain when one is set up for vendors, else anyone with vendor approve rights. */
async function startApproval(orgId: string, profile: InstanceType<typeof VendorProfile>, userId: string) {
  profile.approvalStatus = 'pending_approval';
  profile.submittedBy = new mongoose.Types.ObjectId(userId);
  profile.submittedAt = new Date();
  profile.set('decidedBy', undefined);
  profile.set('decidedAt', undefined);
  profile.set('decisionNote', undefined);
  await profile.save();
  if (await isApprovalChainEnabled(orgId, 'vendor')) await submitForApproval(orgId, 'vendor', String(profile.accountId), userId);
}

/**
 * A CRM account that has just become a vendor outside Procurement: made in CRM with type vendor, or changed to vendor
 * (AUT-330). With vendor approval on, it waits for approval like a vendor made in Procurement, so POs and bills to it
 * are refused until someone else approves it.
 */
export async function vendorTypeAssigned(orgId: string, accountId: string, userId: string) {
  const orgOid = toOrgOid(orgId);
  if (!(await requireApproval(orgOid))) return;
  const profile = await profileFor(orgOid, new mongoose.Types.ObjectId(accountId));
  if (profile.approvalStatus === 'pending_approval') return;
  await startApproval(orgId, profile, userId);
  logAudit({ userId, action: 'procurement.vendor.approval_started', resourceType: 'vendor', resourceId: accountId, meta: { from: 'crm' } });
}

/** A new vendor: the CRM account, and its profile. With vendor approval on, it waits for approval. */
export async function createVendor(ws: Ws, input: Record<string, unknown>, userId?: string) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const name = text(input.name, 200);
  if (!name) throw new ApiError(400, 'Vendor name is required');
  const taxRegistrations = input.taxRegistrations !== undefined ? parseTaxRegistrations(input.taxRegistrations) : [];
  const contacts = input.contacts !== undefined ? parseContacts(input.contacts) : [];
  const terms = input.paymentTermsDays !== undefined ? parseTerms(input.paymentTermsDays) : null;
  // A tax ID whose format looks wrong for the country is refused unless they chose "Save anyway" (AUT-366).
  const parts = addressParts(input);
  assertTaxIdsLookRight(vendorTaxProblems(taxRegistrations, { billingCountry: parts.billingCountry, billingState: parts.billingState }), { confirmed: input.taxIdConfirmed, field: 'taxRegistrations' });
  const acc = await CrmAccount.create({
    taskflowOrganizationId: orgOid,
    name,
    type: 'vendor',
    ...(await industryFields(orgId, input.industry ? text(input.industry, 120) : undefined)),
    website: input.website ? text(input.website, 300) : undefined,
    billingAddress: input.billingAddress ? text(input.billingAddress, 1000) : undefined,
    ...Object.fromEntries(Object.entries(addressParts(input)).filter(([, v]) => v)),
    notes: input.notes ? text(input.notes, 4000) : undefined,
  });
  const profile = await VendorProfile.create({
    taskflowOrganizationId: orgOid,
    accountId: acc._id,
    approvalStatus: 'approved',
    active: true,
    taxRegistrations,
    contacts,
    ...(terms !== null ? { paymentTermsDays: terms } : {}),
  });
  if (userId && (await requireApproval(orgOid))) await startApproval(orgId, profile, userId);
  logAudit({ userId, action: 'procurement.vendor.created', resourceType: 'vendor', resourceId: String(acc._id), meta: { name, approvalStatus: profile.approvalStatus } });
  return { ...acc.toObject(), vendor: profileView(profile.toObject()) };
}

/** Edit a vendor: its name and details, payment terms, tax registrations and contacts. */
export async function updateVendor(ws: Ws, id: string, input: Record<string, unknown>, actor: VendorActor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const acc = await vendorAccount(orgOid, id);
  const profile = await profileFor(orgOid, acc._id);
  const changed: string[] = [];
  if (input.name !== undefined) {
    const name = text(input.name, 200);
    if (!name) throw new ApiError(400, 'Vendor name is required');
    acc.name = name;
    changed.push('name');
  }
  if (input.industry !== undefined) {
    // AUT-263: a known industry saves its name and key; other text is kept as typed.
    const f = await industryFields(orgOid, text(input.industry, 120));
    acc.set('industry', f.industry);
    acc.set('industryCode', f.industryCode);
    changed.push('industry');
  }
  for (const [k, max] of [['website', 300], ['billingAddress', 1000], ['notes', 4000]] as const) {
    if (input[k] !== undefined) {
      acc.set(k, text(input[k], max) || undefined);
      changed.push(k);
    }
  }
  // Postal code, city, state and country beside the address (AUT-363).
  for (const [k, v] of Object.entries(addressParts(input))) {
    acc.set(k, v ?? undefined);
    changed.push(k);
  }
  if (input.paymentTermsDays !== undefined) {
    const t = parseTerms(input.paymentTermsDays);
    profile.set('paymentTermsDays', t === null ? undefined : t);
    changed.push('paymentTermsDays');
  }
  if (input.taxRegistrations !== undefined) {
    const regs = parseTaxRegistrations(input.taxRegistrations);
    // Numbers saved before are only marked; new or changed ones that look wrong need "Save anyway" (AUT-366).
    assertTaxIdsLookRight(vendorTaxProblems(regs, acc), { confirmed: input.taxIdConfirmed, before: (profile.taxRegistrations ?? []).map((t) => t.number), field: 'taxRegistrations' });
    profile.set('taxRegistrations', regs);
    changed.push('taxRegistrations');
  }
  if (input.contacts !== undefined) {
    profile.set('contacts', parseContacts(input.contacts));
    changed.push('contacts');
  }
  await acc.save();
  await profile.save();
  if (changed.length) logAudit({ userId: actor.userId, action: 'procurement.vendor.updated', resourceType: 'vendor', resourceId: id, meta: { fields: changed } });
  return getVendor(ws, id);
}

/** Deactivate (with a reason) or reactivate a vendor. A deactivated vendor gets no new POs or bills. */
export async function setVendorActive(ws: Ws, id: string, active: boolean, reasonRaw: unknown, actor: VendorActor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const acc = await vendorAccount(orgOid, id);
  const profile = await profileFor(orgOid, acc._id);
  const reason = text(reasonRaw, 500);
  if (!active) {
    if (profile.active === false) throw new ApiError(400, `${acc.name} is already deactivated`);
    if (!reason) throw new ApiError(400, 'Give a reason for deactivating the vendor');
    profile.active = false;
    profile.deactivatedAt = new Date();
    profile.deactivatedBy = new mongoose.Types.ObjectId(actor.userId);
    profile.deactivationReason = reason;
  } else {
    if (profile.active !== false) throw new ApiError(400, `${acc.name} is already active`);
    profile.active = true;
    profile.set('deactivatedAt', undefined);
    profile.set('deactivatedBy', undefined);
    profile.set('deactivationReason', undefined);
  }
  await profile.save();
  logAudit({ userId: actor.userId, action: active ? 'procurement.vendor.reactivated' : 'procurement.vendor.deactivated', resourceType: 'vendor', resourceId: id, meta: { name: acc.name, reason: reason || undefined } });
  return getVendor(ws, id);
}

/**
 * After the account a vendor is paid into changes (here or in Accounts): with vendor approval on, an approved vendor
 * goes back for approval, since a changed payee account is how payment fraud happens.
 */
export async function vendorBankChanged(orgId: string, vendorId: string, userId: string) {
  const orgOid = toOrgOid(orgId);
  if (!(await requireApproval(orgOid))) return;
  const acc = await CrmAccount.findOne({ _id: vendorId, taskflowOrganizationId: orgOid, type: 'vendor' }).select('_id').lean();
  if (!acc) return;
  const profile = await profileFor(orgOid, acc._id);
  if (profile.approvalStatus === 'approved') await startApproval(orgId, profile, userId);
}

/**
 * Set the bank account the vendor is paid into: the same record payment runs pay into (AUT-166). The number and
 * IBAN are encrypted and only the last four digits are shown.
 */
export async function addBankAccount(ws: Ws, id: string, input: Record<string, unknown>, actor: VendorActor) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const acc = await vendorAccount(orgOid, id);
  const c = cleanBankInput(input);
  const before = await VendorBankAccount.findOne({ taskflowOrganizationId: orgOid, vendorAccountId: acc._id }).select('last4').lean();
  await VendorBankAccount.findOneAndUpdate(
    { taskflowOrganizationId: orgOid, vendorAccountId: acc._id },
    {
      $set: {
        accountName: c.accountName,
        accountNumberEnc: encryptSecret(c.accountNumber),
        last4: c.accountNumber.slice(-4),
        routingType: c.routingType,
        routingCode: c.routingCode,
        bankName: c.bankName,
        branch: c.branch,
        updatedBy: new mongoose.Types.ObjectId(actor.userId),
        ...(c.iban ? { ibanEnc: encryptSecret(c.iban) } : {}),
      },
      ...(c.iban ? {} : { $unset: { ibanEnc: 1 } }),
    },
    { upsert: true }
  );
  logAudit({ userId: actor.userId, action: before ? 'accounts.vendor_bank.update' : 'accounts.vendor_bank.add', resourceType: 'crm_account', resourceId: id, meta: { vendor: acc.name, from: before ? `••••${before.last4}` : null, to: `••••${c.accountNumber.slice(-4)}` } });
  await vendorBankChanged(orgId, id, actor.userId);
  return getVendor(ws, id);
}

export async function removeBankAccount(ws: Ws, id: string, bankId: string, actor: VendorActor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const acc = await vendorAccount(orgOid, id);
  const b = mongoose.isValidObjectId(bankId) ? await VendorBankAccount.findOneAndDelete({ _id: bankId, taskflowOrganizationId: orgOid, vendorAccountId: acc._id }).lean() : null;
  if (!b) throw new ApiError(404, 'Bank account not found');
  logAudit({ userId: actor.userId, action: 'accounts.vendor_bank.remove', resourceType: 'crm_account', resourceId: id, meta: { vendor: acc.name, last4: b.last4 } });
  return getVendor(ws, id);
}

/** The full account number and IBAN, for someone paying the vendor. Every look is recorded. */
export async function revealBankAccount(ws: Ws, id: string, bankId: string, actor: VendorActor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const acc = await vendorAccount(orgOid, id);
  const b = mongoose.isValidObjectId(bankId) ? await VendorBankAccount.findOne({ _id: bankId, taskflowOrganizationId: orgOid, vendorAccountId: acc._id }).lean() : null;
  if (!b) throw new ApiError(404, 'Bank account not found');
  logAudit({ userId: actor.userId, action: 'procurement.vendor.bank_revealed', resourceType: 'vendor', resourceId: id, meta: { name: acc.name, last4: b.last4 } });
  return { accountNumber: decryptSecret(b.accountNumberEnc), iban: b.ibanEnc ? decryptSecret(b.ibanEnc) : null };
}

/** Upload a vendor document (registration, NDA, insurance…). The file is checked and stored; it is only served back here. */
export async function addDocument(ws: Ws, id: string, input: Record<string, unknown>, file: UploadedFile | undefined, actor: VendorActor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const acc = await vendorAccount(orgOid, id);
  if (!file?.buffer?.length) throw new ApiError(400, 'Attach the document file');
  const kind = String(input.kind ?? 'other');
  if (!(VENDOR_DOC_KINDS as readonly string[]).includes(kind)) throw new ApiError(400, `Document type must be one of ${VENDOR_DOC_KINDS.join(', ')}`);
  let expiresOn: Date | undefined;
  if (input.expiresOn) {
    expiresOn = new Date(String(input.expiresOn));
    if (Number.isNaN(expiresOn.getTime())) throw new ApiError(400, 'Invalid expiry date');
  }
  const profile = await profileFor(orgOid, acc._id);
  if (profile.documents.length >= 50) throw new ApiError(400, 'A vendor can have at most 50 documents');
  const saved = await saveUpload(file);
  profile.documents.push({
    kind,
    title: text(input.title, 120) || saved.originalName,
    key: saved.key,
    originalName: saved.originalName,
    mimeType: saved.mimeType,
    size: saved.size,
    ...(expiresOn ? { expiresOn } : {}),
    uploadedBy: new mongoose.Types.ObjectId(actor.userId),
    uploadedAt: new Date(),
  } as never);
  await profile.save();
  logAudit({ userId: actor.userId, action: 'procurement.vendor.document_added', resourceType: 'vendor', resourceId: id, meta: { name: acc.name, kind, file: saved.originalName } });
  return getVendor(ws, id);
}

export async function removeDocument(ws: Ws, id: string, docId: string, actor: VendorActor) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const acc = await vendorAccount(orgOid, id);
  const profile = await profileFor(orgOid, acc._id);
  const d = profile.documents.find((x) => String(x._id) === docId);
  if (!d) throw new ApiError(404, 'Document not found');
  profile.documents = profile.documents.filter((x) => String(x._id) !== docId) as never;
  await profile.save();
  logAudit({ userId: actor.userId, action: 'procurement.vendor.document_removed', resourceType: 'vendor', resourceId: id, meta: { name: acc.name, kind: d.kind, file: d.originalName } });
  return getVendor(ws, id);
}

export async function documentFile(ws: Ws, id: string, docId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const acc = await vendorAccount(orgOid, id);
  const profile = await VendorProfile.findOne({ taskflowOrganizationId: orgOid, accountId: acc._id }).lean();
  const d = profile?.documents.find((x) => String(x._id) === docId);
  if (!d) throw new ApiError(404, 'Document not found');
  return { key: d.key, name: d.originalName };
}

// ── Approval ────────────────────────────────────────────────────────────────

/** Send a rejected (or never-approved) vendor for approval again. */
export async function submitVendor(ws: Ws, id: string, actor: VendorActor) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const acc = await vendorAccount(orgOid, id);
  const profile = await profileFor(orgOid, acc._id);
  if (profile.approvalStatus === 'approved') throw new ApiError(400, `${acc.name} is already approved`);
  if (profile.approvalStatus === 'pending_approval') throw new ApiError(400, `${acc.name} is already waiting for approval`);
  await startApproval(orgId, profile, actor.userId);
  return getVendor(ws, id);
}

/**
 * Approve or reject a vendor waiting for approval. Needs vendor approve rights, and whoever sent the vendor for
 * approval can't approve it, so one person can't create a vendor and then pay it. With a vendor approval chain on,
 * the chain decides.
 */
export async function decideVendor(ws: Ws, id: string, decisionRaw: unknown, noteRaw: unknown, actor: VendorActor) {
  const orgId = requireWorkspaceId(ws);
  const orgOid = toOrgOid(orgId);
  const acc = await vendorAccount(orgOid, id);
  const profile = await profileFor(orgOid, acc._id);
  const decision = decisionRaw === 'approve' ? 'approve' : decisionRaw === 'reject' ? 'reject' : null;
  if (!decision) throw new ApiError(400, 'Decision must be approve or reject');
  const note = text(noteRaw, 500);
  if (profile.approvalStatus !== 'pending_approval') throw new ApiError(400, `${acc.name} is not waiting for approval`);
  if (decision === 'reject' && !note) throw new ApiError(400, 'Give a reason for rejecting the vendor');
  if (await isApprovalChainEnabled(orgId, 'vendor')) {
    if (!(await canDecideRecord(orgId, 'vendor', id, actor.userId))) throw new ApiError(403, 'This vendor is waiting on another approver in its approval chain');
    await decideForRecord(orgId, 'vendor', id, actor, decision, note || undefined);
    if (note) await VendorProfile.updateOne({ _id: profile._id }, { $set: { decisionNote: note } });
    return getVendor(ws, id);
  }
  if (!userHasPermission(actor.permissions ?? [], VENDOR.APPROVE)) throw new ApiError(403, 'Approving vendors needs the vendor approve permission');
  if (profile.submittedBy && String(profile.submittedBy) === actor.userId) throw new ApiError(403, 'You sent this vendor for approval, so someone else must approve it');
  await applyVendorDecision(orgId, id, decision === 'approve' ? 'approved' : 'rejected', actor.userId, note);
  return getVendor(ws, id);
}

/** Record a vendor decision (directly, or when the approval chain finishes). */
export async function applyVendorDecision(orgId: string, id: string, outcome: 'approved' | 'rejected', userId: string, note?: string) {
  const orgOid = toOrgOid(orgId);
  const p = await VendorProfile.findOneAndUpdate(
    { taskflowOrganizationId: orgOid, accountId: id, approvalStatus: 'pending_approval' },
    { $set: { approvalStatus: outcome, decidedBy: new mongoose.Types.ObjectId(userId), decidedAt: new Date(), ...(note ? { decisionNote: note } : {}) } },
    { new: true }
  );
  if (!p) return;
  logAudit({ userId, action: outcome === 'approved' ? 'procurement.vendor.approved' : 'procurement.vendor.rejected', resourceType: 'vendor', resourceId: id, meta: { note: note || undefined } });
}
