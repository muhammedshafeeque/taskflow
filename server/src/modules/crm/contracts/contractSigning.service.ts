/**
 * Contract documents, versions and signing (AUT-137).
 *
 * Staff upload versions of the agreement while it is negotiated; each new upload becomes the current version
 * and older ones stay as they were. They name who signs for each side, then send the current version for
 * signature: it is locked, and the customer signers sign it in the customer portal (typed name plus consent,
 * time and IP), one after the other. Then the company signers counter-sign in Atrium. When the last one signs,
 * a signature certificate with the audit trail is generated and kept with the signed version, and a draft
 * contract becomes active. A copy signed outside Atrium can be uploaded instead, with the reason.
 *
 * Workspace setting: a draft contract may become active only once signed (checked in contracts.service).
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { env } from '../../../config/env';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { sendCustomerEmail } from '../../../services/email.service';
import { readStoredObject } from '../../../services/storage';
import { saveUpload } from '../../uploads/files.service';
import { User } from '../../auth/user.model';
import { permissionsFor, type PermissionSubject } from '../../auth/accessProfile';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Organization } from '../../organizations/organization.model';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { CustomerUser } from '../../customer-portal/customer-user/customerUser.model';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { canFullyUpdate } from '../../contracts/contractAccess';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContact } from '../models/crmContact.model';
import { appLink } from '../../../config/links';
import {
  CrmContract,
  type ICrmContract,
  type ICrmContractDocument,
  type ICrmContractSignatory,
  type ICrmContractSigning,
} from '../models/crmContract.model';
import { CrmContractSettings } from '../models/crmContractSettings.model';
import { pickRenewalSettings, renewalSettingsOf } from './contractRenewals.service';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { renderSigningCertificate } from './signingCertificate';
import { appendCertificate, readAll } from './signedCopy';
import { isSigned } from './contractSignedRule';
import { assertContractApproved, assertRedFlagsCleared } from './contractApproval';
import { PRODUCT_NAME } from '../../../config/brand';
import { brandOf } from '../../core/brand';

export { assertSignedIfRequired, isSigned } from './contractSignedRule';

type Contract = ICrmContract & { _id: mongoose.Types.ObjectId };
type Actor = { id?: string; name: string; ip?: string; userAgent?: string };

const MAX_PER_SIDE = 5;
const AGREEMENT_EXT = /\.(pdf|docx?)$/i;
const UPLOAD_PATH = /^\/api\/uploads\/([A-Za-z0-9._~%-]+)$/;
const IN_PROGRESS = ['sent', 'partially_signed'];

const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));

function audit(userId: string | undefined, action: string, id: unknown, meta: Record<string, unknown>): void {
  logAudit({ userId, action, resourceType: 'crm_contract', resourceId: String(id), meta });
}

export function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ── Settings ───────────────────────────────────────────────────────────────

export async function getContractSettings(workspaceId: string | null | undefined) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const doc = await CrmContractSettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  // Renewal reminders and renewal deals (AUT-139).
  return {
    requireSignatureToActivate: Boolean(doc?.requireSignatureToActivate),
    requireSignedAmendments: Boolean(doc?.requireSignedAmendments),
    ...renewalSettingsOf(doc as unknown as Record<string, unknown> | null),
  };
}

/** Changes only the settings given. */
export async function updateContractSettings(workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  const set: Record<string, unknown> = await pickRenewalSettings(orgOid, input);
  if ('requireSignatureToActivate' in input) {
    if (typeof input.requireSignatureToActivate !== 'boolean') throw new ApiError(400, 'Say whether a signature is needed to activate a contract');
    set.requireSignatureToActivate = input.requireSignatureToActivate;
  }
  if ('requireSignedAmendments' in input) {
    if (typeof input.requireSignedAmendments !== 'boolean') throw new ApiError(400, 'Say whether an amendment must be signed before it applies');
    set.requireSignedAmendments = input.requireSignedAmendments;
  }
  if (!Object.keys(set).length) throw new ApiError(400, 'Nothing to change');
  const unset: Record<string, 1> = {};
  if (set.renewalPipelineId === null) {
    delete set.renewalPipelineId;
    unset.renewalPipelineId = 1;
  }
  await CrmContractSettings.updateOne(
    { taskflowOrganizationId: orgOid },
    { $set: { ...set, ...(userId ? { updatedBy: oid(userId) } : {}) }, ...(Object.keys(unset).length ? { $unset: unset } : {}) },
    { upsert: true }
  );
  logAudit({ userId, action: 'contract.settings_changed', resourceType: 'crm_contract_settings', resourceId: String(orgOid), meta: { ...set, ...(unset.renewalPipelineId ? { renewalPipelineId: null } : {}) } });
  return getContractSettings(workspaceId);
}

// ── Loading ────────────────────────────────────────────────────────────────

async function loadContract(id: string, workspaceId: string | null | undefined): Promise<Contract> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Contract not found');
  const c = await CrmContract.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!c) throw new ApiError(404, 'Contract not found');
  return c as unknown as Contract;
}

/** Saves `set` only if nobody changed the contract since it was read. */
async function saveIfUnchanged(c: Contract, set: Record<string, unknown>): Promise<Contract> {
  const updated = await CrmContract.findOneAndUpdate({ _id: c._id, updatedAt: c.updatedAt }, { $set: set }, { new: true }).lean();
  if (!updated) throw new ApiError(409, 'The contract changed in the meantime. Reload and try again');
  return updated as unknown as Contract;
}

export async function customerOrgOf(c: Contract): Promise<mongoose.Types.ObjectId | null> {
  if (c.customerOrgId) return oid(c.customerOrgId);
  if (!c.accountId) return null;
  const account = await CrmAccount.findById(c.accountId).select('customerOrgId').lean();
  if (account?.customerOrgId) return oid(account.customerOrgId);
  const linked = await CustomerOrg.findOne({ taskflowOrganizationId: c.taskflowOrganizationId, crmAccountId: c.accountId }).select('_id').lean();
  return linked ? oid(linked._id) : null;
}

/** The CRM accounts that stand for this contract's customer: its account, and any linked to its customer organisation. */
async function customerAccountsOf(c: Contract, orgOfCustomer: mongoose.Types.ObjectId | null): Promise<mongoose.Types.ObjectId[]> {
  const ids = new Set<string>();
  if (c.accountId) ids.add(String(c.accountId));
  if (orgOfCustomer) {
    const [byOrg, linked] = await Promise.all([
      CrmAccount.find({ taskflowOrganizationId: c.taskflowOrganizationId, customerOrgId: orgOfCustomer }).distinct('_id'),
      CustomerOrg.findById(orgOfCustomer).select('crmAccountId').lean(),
    ]);
    for (const a of byOrg) ids.add(String(a));
    const linkedId = (linked as { crmAccountId?: unknown } | null)?.crmAccountId;
    if (linkedId) ids.add(String(linkedId));
  }
  return [...ids].map(oid);
}

function currentDocument(c: Contract): ICrmContractDocument | undefined {
  return (c.documents ?? []).find((d) => String(d._id) === String(c.currentDocumentId));
}

/** Customer signers in order, then company signers in order. */
export function signingOrder(c: Contract): ICrmContractSignatory[] {
  const list = [...(c.signatories ?? [])];
  const side = (s: ICrmContractSignatory) => (s.side === 'customer' ? 0 : 1);
  return list.sort((a, b) => side(a) - side(b) || a.order - b.order);
}

/** Whose turn it is in the open round, or null. */
export function nextSigner(c: Contract): ICrmContractSignatory | null {
  if (!c.signing || !IN_PROGRESS.includes(c.signing.status)) return null;
  const done = new Set((c.signing.signatures ?? []).map((s) => String(s.signatoryId)));
  return signingOrder(c).find((s) => !done.has(String(s._id))) ?? null;
}

export function event(action: string, actor: Actor | null, detail?: string) {
  return { at: new Date(), action, by: actor?.name, detail: detail?.slice(0, 1000), ip: actor?.ip };
}

export async function sha256Of(url: string): Promise<string> {
  const m = UPLOAD_PATH.exec(url);
  if (!m) throw new ApiError(400, 'Upload the agreement file first');
  const key = decodeURIComponent(m[1]);
  const obj = await readStoredObject(key);
  if (!obj) throw new ApiError(400, 'The uploaded file could not be found. Upload it again');
  const hash = crypto.createHash('sha256');
  for await (const chunk of obj.stream) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

export function fileInput(input: Record<string, unknown>) {
  const url = String(input.url ?? '').trim();
  const originalName = String(input.originalName ?? '').trim().slice(0, 300);
  if (!UPLOAD_PATH.test(url)) throw new ApiError(400, 'Upload the agreement file first');
  if (!originalName) throw new ApiError(400, 'The file needs a name');
  if (!AGREEMENT_EXT.test(originalName) || !AGREEMENT_EXT.test(decodeURIComponent(UPLOAD_PATH.exec(url)![1]))) {
    throw new ApiError(400, 'Upload the agreement as a PDF or Word file');
  }
  return {
    url,
    originalName,
    mimeType: String(input.mimeType ?? 'application/octet-stream').slice(0, 200),
    size: Math.max(0, Number(input.size) || 0),
    note: input.note != null ? String(input.note).trim().slice(0, 1000) || undefined : undefined,
  };
}

function nextVersion(c: Contract): number {
  return Math.max(0, ...(c.documents ?? []).map((d) => d.version)) + 1;
}

// ── Documents ──────────────────────────────────────────────────────────────

/** Adds a new version of the agreement; it becomes the current one. Not while it is out for signature or signed. */
export async function addDocumentVersion(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const c = await loadContract(id, workspaceId);
  if (c.signing && IN_PROGRESS.includes(c.signing.status)) throw new ApiError(409, 'The agreement is out for signature. Cancel the signature request before uploading a new version');
  if (isSigned(c)) throw new ApiError(409, 'This contract is signed, so its agreement can no longer change');
  if (c.status === 'cancelled' || c.status === 'expired') throw new ApiError(409, `A ${c.status} contract's agreement can't change`);
  const file = fileInput(input);
  const sha256 = await sha256Of(file.url);
  const doc = {
    _id: new mongoose.Types.ObjectId(),
    version: nextVersion(c),
    ...file,
    sha256,
    source: 'upload' as const,
    locked: false,
    uploadedBy: userId && mongoose.isValidObjectId(userId) ? oid(userId) : undefined,
    uploadedAt: new Date(),
  };
  const updated = await saveIfUnchanged(c, { documents: [...(c.documents ?? []), doc], currentDocumentId: doc._id });
  audit(userId, 'contract.document_uploaded', c._id, { version: doc.version, file: doc.originalName, sha256, note: doc.note });
  return updated;
}

// ── Signatories ────────────────────────────────────────────────────────────

/**
 * Names who signs: company signers are workspace members with edit rights on this kind of contract, customer
 * signers are active portal users of the contract's customer organisation. The order in each list is the
 * signing order.
 */
export async function setSignatories(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, userId?: string) {
  const c = await loadContract(id, workspaceId);
  if (c.signing && (IN_PROGRESS.includes(c.signing.status) || isSigned(c))) {
    throw new ApiError(409, isSigned(c) ? 'This contract is signed, so its signers can no longer change' : 'Cancel the signature request before changing who signs');
  }
  const raw = Array.isArray(input.signatories) ? (input.signatories as Array<Record<string, unknown>>) : null;
  if (!raw) throw new ApiError(400, 'List who signs for each side');
  const company = raw.filter((s) => s.side === 'company');
  const customer = raw.filter((s) => s.side === 'customer');
  if (company.length + customer.length !== raw.length) throw new ApiError(400, 'Each signer is either for the company or for the customer');
  if (company.length > MAX_PER_SIDE || customer.length > MAX_PER_SIDE) throw new ApiError(400, `Up to ${MAX_PER_SIDE} signers for each side`);

  const out: Array<Omit<ICrmContractSignatory, '_id'> & { _id: mongoose.Types.ObjectId }> = [];
  const seen = new Set<string>();
  for (const [order, s] of company.entries()) {
    const uid = String(s.userId ?? '');
    if (!mongoose.isValidObjectId(uid) || seen.has(`u${uid}`)) throw new ApiError(400, 'Pick each company signer once');
    seen.add(`u${uid}`);
    const [user, member] = await Promise.all([
      User.findById(uid).select('name email role roleId permissionOverrides').lean(),
      OrganizationMember.exists({ organization: c.taskflowOrganizationId, user: uid, status: 'active' }),
    ]);
    if (!user || !member) throw new ApiError(400, 'A company signer must be a member of this workspace');
    const perms = await permissionsFor(user as unknown as PermissionSubject, String(c.taskflowOrganizationId));
    if (!canFullyUpdate(perms, c.kind)) throw new ApiError(400, `${user.name} can't edit this kind of contract, so they can't sign it for the company`);
    out.push({ _id: new mongoose.Types.ObjectId(), side: 'company', userId: oid(uid), name: user.name, email: user.email, order });
  }
  const orgOfCustomer = customer.length ? await customerOrgOf(c) : null;
  const contactAccounts = customer.some((s) => s.crmContactId != null) ? await customerAccountsOf(c, orgOfCustomer) : [];
  const emails = new Set<string>();
  for (const [order, s] of customer.entries()) {
    if (s.crmContactId != null) {
      // A CRM contact with no portal account signs through a personal emailed link (AUT-295).
      const kid = String(s.crmContactId);
      if (!mongoose.isValidObjectId(kid) || seen.has(`k${kid}`)) throw new ApiError(400, 'Pick each customer signer once');
      seen.add(`k${kid}`);
      const contact = await CrmContact.findOne({ _id: kid, taskflowOrganizationId: c.taskflowOrganizationId, accountId: { $in: contactAccounts } }).select('name email').lean();
      if (!contact) throw new ApiError(400, "A customer signer must be a contact of this contract's customer");
      const email = String(contact.email ?? '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError(400, `${contact.name} has no email address, so they can't be sent a signing link`);
      if (emails.has(email)) throw new ApiError(400, 'Pick each customer signer once');
      emails.add(email);
      out.push({ _id: new mongoose.Types.ObjectId(), side: 'customer', crmContactId: oid(kid), name: contact.name, email, order });
      continue;
    }
    if (!orgOfCustomer) throw new ApiError(400, 'Link this contract to a customer organisation with portal users first');
    const cid = String(s.customerUserId ?? '');
    if (!mongoose.isValidObjectId(cid) || seen.has(`c${cid}`)) throw new ApiError(400, 'Pick each customer signer once');
    seen.add(`c${cid}`);
    const cu = await CustomerUser.findOne({ _id: cid, customerOrgId: orgOfCustomer, status: 'active' }).select('name email').lean();
    if (!cu) throw new ApiError(400, "A customer signer must be an active portal user of this contract's customer");
    const email = String(cu.email ?? '').toLowerCase();
    if (emails.has(email)) throw new ApiError(400, 'Pick each customer signer once');
    emails.add(email);
    out.push({ _id: new mongoose.Types.ObjectId(), side: 'customer', customerUserId: oid(cid), name: cu.name, email: cu.email, order });
  }
  const updated = await saveIfUnchanged(c, { signatories: out });
  audit(userId, 'contract.signatories_changed', c._id, { signers: out.map((s) => `${s.side}: ${s.name}`) });
  return updated;
}

/** People who may be picked: company members with edit rights on this kind, and the customer's portal users. */
export async function signatoryCandidates(id: string, workspaceId: string | null | undefined) {
  const c = await loadContract(id, workspaceId);
  const members = await OrganizationMember.find({ organization: c.taskflowOrganizationId, status: 'active' }).select('user').limit(500).lean();
  const users = await User.find({ _id: { $in: members.map((m) => m.user) } }).select('name email role roleId permissionOverrides').lean();
  const company: Array<{ userId: string; name: string; email: string }> = [];
  for (const u of users) {
    const perms = await permissionsFor(u as unknown as PermissionSubject, String(c.taskflowOrganizationId));
    if (canFullyUpdate(perms, c.kind)) company.push({ userId: String(u._id), name: u.name, email: u.email });
  }
  const orgOfCustomer = await customerOrgOf(c);
  const customer = orgOfCustomer
    ? (await CustomerUser.find({ customerOrgId: orgOfCustomer, status: 'active' }).select('name email').sort({ name: 1 }).limit(200).lean()).map((u) => ({
        customerUserId: String(u._id),
        name: u.name,
        email: u.email,
      }))
    : [];
  // CRM contacts of the customer with an email and no portal account sign by emailed link (AUT-295).
  const portalEmails = new Set(customer.map((u) => String(u.email).toLowerCase()));
  const accounts = await customerAccountsOf(c, orgOfCustomer);
  const contacts = accounts.length
    ? (await CrmContact.find({ taskflowOrganizationId: c.taskflowOrganizationId, accountId: { $in: accounts }, email: { $nin: [null, ''] } }).select('name email').sort({ name: 1 }).limit(200).lean())
        .filter((k) => !portalEmails.has(String(k.email).toLowerCase()))
        .map((k) => ({ crmContactId: String(k._id), name: k.name, email: String(k.email) }))
    : [];
  return { company: company.sort((a, b) => a.name.localeCompare(b.name)), customer, contacts, hasCustomerOrg: Boolean(orgOfCustomer) };
}

// ── Sending and signing ────────────────────────────────────────────────────

function portalLink(id: unknown): string {
  return `${env.frontendUrl.replace(/\/$/, '')}/portal/agreements/${String(id)}`;
}

export async function companyName(orgOid: unknown): Promise<string> {
  return ((await Organization.findById(orgOid).select('name').lean()) as { name?: string } | null)?.name ?? '';
}

/** Emails (customer) or notifies and emails (company) whoever signs next. */
async function tellNextSigner(c: Contract, message?: string): Promise<void> {
  const next = nextSigner(c);
  if (!next) return;
  const company = await companyName(c.taskflowOrganizationId);
  if (next.side === 'customer' && next.crmContactId) {
    await emailSigningLink(c, next, company, message);
    return;
  }
  if (next.side === 'customer') {
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px">
<p>Hi ${esc(next.name)},</p>
<p>${esc(company || 'We')} sent you <strong>${esc(c.title)}</strong> to review and sign.</p>
${message ? `<p style="white-space:pre-wrap">${esc(message)}</p>` : ''}
<p><a href="${esc(portalLink(c._id))}" style="display:inline-block;padding:10px 16px;background:#4f46e5;color:#fff;border-radius:6px;text-decoration:none">Review and sign</a></p>
<p style="color:#666;font-size:12px">Sign in to the customer portal with this email address to sign.</p></div>`;
    await sendCustomerEmail(next.email, `Please sign: ${c.title}`, html, undefined, await brandOf(c.taskflowOrganizationId)).catch((err) => console.error('[contract-sign] email failed', err));
    return;
  }
  if (next.userId) {
    await notifyUser({
      userId: String(next.userId),
      eventKey: 'document_shared',
      title: `${c.title} is ready for your counter-signature`,
      body: 'The customer has signed. Open the contract to counter-sign it.',
      link: `/contracts/${String(c._id)}`,
    }).catch(() => undefined);
  }
}

const LINK_DAYS = 30;
export const tokenHash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

/**
 * A personal, expiring link for a customer signer who has no portal account (AUT-295). Each email carries a
 * new link and the one before it stops working; only its hash is kept.
 */
async function emailSigningLink(c: Contract, signer: ICrmContractSignatory, company: string, message?: string): Promise<void> {
  const token = crypto.randomBytes(24).toString('base64url');
  const expires = new Date(Date.now() + LINK_DAYS * 86_400_000);
  await CrmContract.updateOne(
    { _id: c._id, 'signatories._id': signer._id },
    { $set: { 'signatories.$.linkTokenHash': tokenHash(token), 'signatories.$.linkExpiresAt': expires } },
    { timestamps: false }
  );
  const link = `${appLink()}/contract-sign/${token}`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px">
<p>Hi ${esc(signer.name)},</p>
<p>${esc(company || 'We')} sent you <strong>${esc(c.title)}</strong> to review and sign.</p>
${message ? `<p style="white-space:pre-wrap">${esc(message)}</p>` : ''}
<p><a href="${esc(link)}" style="display:inline-block;padding:10px 16px;background:#4f46e5;color:#fff;border-radius:6px;text-decoration:none">Review and sign</a></p>
<p style="color:#666;font-size:12px">This link is personal to you and works until ${expires.toDateString()}. Please don't forward it.</p></div>`;
  await sendCustomerEmail(signer.email, `Please sign: ${c.title}`, html, undefined, await brandOf(c.taskflowOrganizationId)).catch((err) => console.error('[contract-sign] email failed', err));
}

export async function tellSender(c: Contract, title: string, body = ''): Promise<void> {
  const to = c.signing?.sentBy;
  if (!to) return;
  await notifyUser({ userId: String(to), eventKey: 'document_shared', title, body, link: `/contracts/${String(c._id)}` }).catch(() => undefined);
}

/** Locks the current version and starts the round: the first customer signer gets the portal link. */
export async function sendForSignature(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, actor: Actor) {
  const c = await loadContract(id, workspaceId);
  if (c.status !== 'draft' && c.status !== 'active') throw new ApiError(409, `A ${c.status} contract can't be sent for signature`);
  if (c.signing && IN_PROGRESS.includes(c.signing.status)) throw new ApiError(409, 'The agreement is already out for signature');
  if (isSigned(c)) throw new ApiError(409, 'This contract is already signed');
  const doc = currentDocument(c);
  if (!doc || doc.source !== 'upload') throw new ApiError(400, 'Upload the agreement before sending it for signature');
  // What is signed must be the final layout, and only a PDF can carry the signature pages (AUT-294).
  if (!/\.pdf$/i.test(doc.originalName)) throw new ApiError(400, 'Save the agreement as a PDF and upload it as a new version before sending it for signature');
  const signers = c.signatories ?? [];
  if (!signers.some((s) => s.side === 'customer')) throw new ApiError(400, 'Add at least one customer signer');
  if (!signers.some((s) => s.side === 'company')) throw new ApiError(400, 'Add at least one company signer to counter-sign');
  // Portal signers must still be active portal users; contact signers must still be contacts with that email.
  const customerIds = signers.filter((s) => s.side === 'customer' && s.customerUserId).map((s) => s.customerUserId);
  const active = await CustomerUser.countDocuments({ _id: { $in: customerIds }, status: 'active' });
  if (active !== customerIds.length) throw new ApiError(400, 'A customer signer is no longer an active portal user. Update the signers');
  for (const s of signers.filter((x) => x.side === 'customer' && x.crmContactId)) {
    const k = await CrmContact.findOne({ _id: s.crmContactId, taskflowOrganizationId: c.taskflowOrganizationId }).select('email').lean();
    if (!k || String(k.email ?? '').toLowerCase() !== s.email.toLowerCase()) throw new ApiError(400, `${s.name}'s contact details changed. Update the signers`);
  }
  // The approval chain must have approved these terms (AUT-142).
  await assertContractApproved(String(c.taskflowOrganizationId), String(c._id), actor.id && mongoose.isValidObjectId(actor.id) ? actor.id : undefined, 'send it for signature', {
    value: c.value,
    currency: c.currency,
    endDate: c.endDate,
    kind: c.kind,
  });
  await assertRedFlagsCleared(String(c.taskflowOrganizationId), c, actor.id && mongoose.isValidObjectId(actor.id) ? actor.id : undefined, 'send it for signature');
  // The bytes must still be what was uploaded.
  if ((await sha256Of(doc.url)) !== doc.sha256) throw new ApiError(409, 'The stored agreement file has changed since it was uploaded. Upload it again');

  const message = input.message != null ? String(input.message).trim().slice(0, 1000) || undefined : undefined;
  const signing: ICrmContractSigning = {
    status: 'sent',
    via: 'portal',
    documentId: doc._id,
    documentVersion: doc.version,
    sha256: doc.sha256,
    message,
    sentAt: new Date(),
    sentBy: actor.id && mongoose.isValidObjectId(actor.id) ? oid(actor.id) : undefined,
    signatures: [],
    events: [event('Sent for signature', actor, `version ${doc.version}`)],
  };
  const documents = (c.documents ?? []).map((d) => (String(d._id) === String(doc._id) ? { ...d, locked: true } : d));
  const updated = await saveIfUnchanged(c, { signing, documents });
  audit(actor.id, 'contract.sent_for_signature', c._id, { version: doc.version, sha256: doc.sha256, signers: signers.map((s) => `${s.side}: ${s.name}`) });
  await tellNextSigner(updated, message);
  return updated;
}

/** Emails or notifies whoever signs next again. */
export async function remindSigner(id: string, workspaceId: string | null | undefined, actor: Actor) {
  const c = await loadContract(id, workspaceId);
  const next = nextSigner(c);
  if (!next) throw new ApiError(409, 'Nobody is waiting to sign this contract');
  const updated = await saveIfUnchanged(c, { 'signing.events': [...(c.signing?.events ?? []), event('Reminder sent', actor, `to ${next.name}`)] });
  audit(actor.id, 'contract.signature_reminder', c._id, { to: next.name });
  await tellNextSigner(updated, c.signing?.message);
  return updated;
}

export async function cancelSignature(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, actor: Actor) {
  const c = await loadContract(id, workspaceId);
  if (!c.signing || !IN_PROGRESS.includes(c.signing.status)) throw new ApiError(409, 'There is no open signature request to cancel');
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Give a reason for cancelling the signature request');
  const updated = await saveIfUnchanged(c, {
    'signing.status': 'cancelled',
    'signing.cancelReason': reason.slice(0, 1000),
    'signing.events': [...(c.signing.events ?? []), event('Signature request cancelled', actor, reason)],
  });
  audit(actor.id, 'contract.signing_cancelled', c._id, { reason });
  return updated;
}

export function typedSignature(input: Record<string, unknown>): string {
  if (input.consent !== true) throw new ApiError(400, 'Tick the box to agree to sign electronically');
  const typed = String(input.typedName ?? '').trim();
  if (typed.length < 2) throw new ApiError(400, 'Type your full name to sign');
  return typed.slice(0, 120);
}

/**
 * Records one signature. Customer signers sign in the portal, company signers counter-sign in Atrium; each in
 * turn. The last signature completes the round.
 */
async function sign(c: Contract, signer: ICrmContractSignatory, typedName: string, actor: Actor): Promise<Contract> {
  const doc = (c.documents ?? []).find((d) => String(d._id) === String(c.signing!.documentId));
  if (!doc || (await sha256Of(doc.url)) !== c.signing!.sha256) throw new ApiError(409, 'The agreement file changed after it was sent. Ask for it to be sent again');
  const signature = {
    signatoryId: signer._id,
    side: signer.side,
    name: signer.name,
    email: signer.email,
    typedName,
    consent: true as const,
    signedAt: new Date(),
    ip: actor.ip,
    userAgent: actor.userAgent?.slice(0, 300),
  };
  const signatures = [...(c.signing!.signatures ?? []), signature];
  const all = signingOrder(c).every((s) => signatures.some((x) => String(x.signatoryId) === String(s._id)));
  const events = [
    ...(c.signing!.events ?? []),
    event(signer.side === 'customer' ? `Signed for the customer as "${typedName}"` : `Counter-signed for the company as "${typedName}"`, actor),
  ];
  const updated = await saveIfUnchanged(c, {
    'signing.signatures': signatures,
    'signing.status': all ? 'signed' : 'partially_signed',
    'signing.events': events,
    ...(all ? { 'signing.completedAt': new Date() } : {}),
  });
  audit(actor.id, signer.side === 'customer' ? 'contract.signed_by_customer' : 'contract.countersigned', c._id, {
    signer: signer.name,
    typedName,
    ip: actor.ip,
    version: c.signing!.documentVersion,
    ...(signer.customerUserId ? { customerUserId: String(signer.customerUserId) } : {}),
    ...(signer.crmContactId ? { crmContactId: String(signer.crmContactId), via: 'email link' } : {}),
  });
  if (!all) {
    await tellNextSigner(updated, c.signing!.message);
    if (signer.side === 'customer') await tellSender(updated, `${signer.name} signed ${c.title}`);
    return updated;
  }
  return completeSigning(updated, actor);
}

/**
 * The agreement with the certificate appended, saved and locked, for a PDF agreement (AUT-294). Null for a
 * file that can't be read as a PDF; the agreement and the certificate then stay two files.
 */
async function buildSignedCopy(doc: ICrmContractDocument, certificate: Buffer, baseName: string) {
  if (!/\.pdf$/i.test(doc.originalName)) return null;
  const m = UPLOAD_PATH.exec(doc.url.replace(/\?.*$/, ''));
  const obj = m ? await readStoredObject(decodeURIComponent(m[1])) : null;
  if (!obj) return null;
  const merged = await appendCertificate(await readAll(obj.stream as AsyncIterable<unknown>), certificate);
  if (!merged) return null;
  const saved = await saveUpload({ buffer: merged, originalName: `signed-agreement-v${doc.version}.pdf`, mimeType: 'application/pdf' });
  return {
    _id: new mongoose.Types.ObjectId(),
    version: doc.version,
    url: saved.url,
    originalName: `${baseName} - signed.pdf`,
    mimeType: 'application/pdf',
    size: saved.size,
    sha256: crypto.createHash('sha256').update(merged).digest('hex'),
    source: 'signed_copy' as const,
    locked: true,
    uploadedAt: new Date(),
  };
}

/** Generates the certificate, locks it with the agreement, and activates a draft contract. */
async function completeSigning(c: Contract, actor: Actor): Promise<Contract> {
  const doc = (c.documents ?? []).find((d) => String(d._id) === String(c.signing!.documentId))!;
  const orgOfCustomer = await customerOrgOf(c);
  const [company, customer] = await Promise.all([
    companyName(c.taskflowOrganizationId),
    orgOfCustomer ? CustomerOrg.findById(orgOfCustomer).select('name').lean() : null,
  ]);
  const events = [...(c.signing!.events ?? []), event(c.signing!.via === 'outside' ? `Recorded as signed outside ${PRODUCT_NAME}` : 'Fully signed', null)];
  const pdf = renderSigningCertificate({
    title: c.title,
    company,
    customer: (customer as { name?: string } | null)?.name ?? '',
    document: { originalName: doc.originalName, version: doc.version, sha256: doc.sha256 },
    signatures: c.signing!.signatures ?? [],
    events,
    generatedAt: new Date(),
  });
  const saved = await saveUpload({ buffer: pdf, originalName: `signature-certificate-v${doc.version}.pdf`, mimeType: 'application/pdf' });
  const baseName = c.title.replace(/[^\w .-]+/g, '').trim().slice(0, 80) || 'contract';
  // One file for "the signed contract": the agreement's pages, then the signature page and audit trail (AUT-294).
  const signedCopy = await buildSignedCopy(doc, pdf, baseName);
  const certificate = {
    _id: new mongoose.Types.ObjectId(),
    version: doc.version,
    url: saved.url,
    originalName: `${baseName} - signature certificate.pdf`,
    mimeType: 'application/pdf',
    size: saved.size,
    sha256: crypto.createHash('sha256').update(pdf).digest('hex'),
    source: 'certificate' as const,
    locked: true,
    uploadedAt: new Date(),
  };
  let updated = await saveIfUnchanged(c, {
    documents: [...(c.documents ?? []), certificate, ...(signedCopy ? [signedCopy] : [])],
    'signing.certificateUrl': saved.url,
    ...(signedCopy ? { 'signing.signedCopyUrl': signedCopy.url, 'signing.signedCopySha256': signedCopy.sha256 } : {}),
    'signing.events': events,
  });
  audit(actor.id, 'contract.fully_signed', c._id, {
    version: doc.version,
    via: c.signing!.via,
    certificate: certificate.sha256,
    ...(signedCopy ? { signedCopy: signedCopy.sha256 } : {}),
  });

  if (updated.status === 'draft') {
    // Activation goes through the normal status path, so its checks and history apply.
    const { updateContract } = await import('./contracts.service');
    try {
      await updateContract(String(c._id), String(c.taskflowOrganizationId), { status: 'active' }, actor.id && mongoose.isValidObjectId(actor.id) ? actor.id : undefined);
      updated = await loadContract(String(c._id), String(c.taskflowOrganizationId));
    } catch (err) {
      const why = err instanceof ApiError ? err.message : 'it could not be activated';
      updated = await saveIfUnchanged(await loadContract(String(c._id), String(c.taskflowOrganizationId)), {
        'signing.events': [...events, event('Not activated yet', null, why)],
      });
    }
  }
  await tellSender(updated, `${c.title} is fully signed`, updated.status === 'active' ? 'The contract is now active.' : '');
  return updated;
}

/** A company signer counter-signs, in turn. */
export async function countersign(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, actor: Actor & { id: string }) {
  const c = await loadContract(id, workspaceId);
  const typed = typedSignature(input);
  const next = nextSigner(c);
  if (!next) throw new ApiError(409, 'Nobody is waiting to sign this contract');
  if (next.side !== 'company') throw new ApiError(409, `Waiting for ${next.name} to sign for the customer first`);
  if (String(next.userId) !== String(actor.id)) throw new ApiError(403, `It's ${next.name}'s turn to counter-sign`);
  return sign(c, next, typed, actor);
}

/** A copy signed outside Atrium, with the reason. Counts as signed; a draft becomes active. */
export async function recordSignedOutside(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>, actor: Actor) {
  const c = await loadContract(id, workspaceId);
  if (c.status !== 'draft' && c.status !== 'active') throw new ApiError(409, `A ${c.status} contract can't be marked signed`);
  if (isSigned(c)) throw new ApiError(409, 'This contract is already signed');
  if (c.signing && IN_PROGRESS.includes(c.signing.status)) throw new ApiError(409, `Cancel the signature request in ${PRODUCT_NAME} first`);
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, `Say why it was signed outside ${PRODUCT_NAME}`);
  const file = fileInput(input);
  if (!/\.pdf$/i.test(file.originalName)) throw new ApiError(400, 'Upload the signed copy as a PDF');
  const sha256 = await sha256Of(file.url);
  const doc = {
    _id: new mongoose.Types.ObjectId(),
    version: nextVersion(c),
    ...file,
    sha256,
    source: 'signed_outside' as const,
    locked: true,
    uploadedBy: actor.id && mongoose.isValidObjectId(actor.id) ? oid(actor.id) : undefined,
    uploadedAt: new Date(),
  };
  const signing: ICrmContractSigning = {
    status: 'signed',
    via: 'outside',
    documentId: doc._id,
    documentVersion: doc.version,
    sha256,
    outsideReason: reason.slice(0, 1000),
    signatures: [],
    completedAt: new Date(),
    events: [event(`Signed copy uploaded (signed outside ${PRODUCT_NAME})`, actor, reason)],
  };
  const updated = await saveIfUnchanged(c, { documents: [...(c.documents ?? []), doc], currentDocumentId: doc._id, signing });
  audit(actor.id, 'contract.signed_outside', c._id, { version: doc.version, sha256, reason });
  return completeSigning(updated, actor);
}

// ── Customer portal ────────────────────────────────────────────────────────

type CustomerActor = { id: string; orgId: string; name?: string; email?: string; ip?: string; userAgent?: string };

/** What a customer signer sees: the agreement and where the round stands, nothing internal. */
async function customerView(c: Contract, cu: CustomerActor) {
  const me = (c.signatories ?? []).find((s) => String(s.customerUserId) === cu.id);
  const doc = (c.documents ?? []).find((d) => String(d._id) === String(c.signing?.documentId));
  const next = nextSigner(c);
  const signed = new Map((c.signing?.signatures ?? []).map((s) => [String(s.signatoryId), s.signedAt]));
  return {
    _id: String(c._id),
    title: c.title,
    company: await companyName(c.taskflowOrganizationId),
    status: c.signing?.status ?? null,
    sentAt: c.signing?.sentAt,
    message: c.signing?.message,
    document: doc ? { url: doc.url, originalName: doc.originalName, version: doc.version, sha256: doc.sha256 } : null,
    yourTurn: Boolean(me && next && String(next._id) === String(me._id)),
    youSigned: me ? signed.get(String(me._id)) ?? null : null,
    signers: signingOrder(c).map((s) => ({ name: s.name, side: s.side, signedAt: signed.get(String(s._id)) ?? null })),
    certificateUrl: c.signing?.status === 'signed' ? c.signing.certificateUrl ?? null : null,
    signedCopyUrl: c.signing?.status === 'signed' ? c.signing.signedCopyUrl ?? null : null,
    declineReason: c.signing?.status === 'declined' ? c.signing.declineReason : undefined,
    // Amendments sent to this signer (AUT-296).
    amendments: (await import('./amendmentSigning.service')).amendmentsForCustomer(c, cu.id),
  };
}

function portalFilter(cu: CustomerActor) {
  return {
    'signatories.customerUserId': oid(cu.id),
    $or: [
      { 'signing.via': 'portal', 'signing.status': { $in: ['sent', 'partially_signed', 'signed', 'declined'] } },
      { 'amendments.signing.status': { $in: ['sent', 'partially_signed', 'signed', 'declined'] } },
    ],
  };
}

export async function listForCustomer(cu: CustomerActor) {
  const rows = await CrmContract.find(portalFilter(cu)).sort({ 'signing.sentAt': -1 }).limit(100).lean();
  return Promise.all(rows.map((c) => customerView(c as unknown as Contract, cu)));
}

async function portalContract(id: string, cu: CustomerActor): Promise<Contract> {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Agreement not found');
  const c = await CrmContract.findOne({ _id: id, ...portalFilter(cu) }).lean();
  if (!c) throw new ApiError(404, 'Agreement not found');
  return c as unknown as Contract;
}

export async function getForCustomer(id: string, cu: CustomerActor) {
  return customerView(await portalContract(id, cu), cu);
}

export async function customerSign(id: string, input: Record<string, unknown>, cu: CustomerActor) {
  const c = await portalContract(id, cu);
  const typed = typedSignature(input);
  const next = nextSigner(c);
  const me = (c.signatories ?? []).find((s) => String(s.customerUserId) === cu.id);
  if (!next || !me) throw new ApiError(409, 'This agreement is not waiting for your signature');
  if (String(next._id) !== String(me._id)) throw new ApiError(409, `Waiting for ${next.name} to sign first`);
  const updated = await sign(c, me, typed, { name: me.name, ip: cu.ip, userAgent: cu.userAgent });
  return customerView(updated, cu);
}

export async function customerDecline(id: string, input: Record<string, unknown>, cu: CustomerActor) {
  const c = await portalContract(id, cu);
  const next = nextSigner(c);
  const me = (c.signatories ?? []).find((s) => String(s.customerUserId) === cu.id);
  if (!next || !me || String(next._id) !== String(me._id)) throw new ApiError(409, 'This agreement is not waiting for your signature');
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Tell us why, so we can change the agreement');
  const updated = await saveIfUnchanged(c, {
    'signing.status': 'declined',
    'signing.declinedBy': me.name,
    'signing.declineReason': reason.slice(0, 1000),
    'signing.events': [...(c.signing?.events ?? []), event('Declined to sign', { name: me.name, ip: cu.ip }, reason)],
  });
  audit(undefined, 'contract.signature_declined', c._id, { signer: me.name, customerUserId: cu.id, reason, ip: cu.ip });
  await tellSender(updated, `${me.name} declined to sign ${c.title}`, reason);
  return customerView(updated, cu);
}

// ── Personal signing link (AUT-295) ────────────────────────────────────────

type LinkMeta = { ip?: string; userAgent?: string };

/** The contract and signer behind a personal link, or 404 for a link that is wrong, replaced or expired. */
async function byLink(token: string): Promise<{ c: Contract; me: ICrmContractSignatory }> {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) throw new ApiError(404, 'This signing link is not valid');
  const h = tokenHash(token);
  const c = (await CrmContract.findOne({ signatories: { $elemMatch: { linkTokenHash: h, crmContactId: { $exists: true } } } }).lean()) as unknown as Contract | null;
  const me = c?.signatories?.find((s) => s.linkTokenHash === h);
  if (!c || !me) throw new ApiError(404, 'This signing link is not valid. Use the newest email you were sent');
  if (!me.linkExpiresAt || me.linkExpiresAt < new Date()) throw new ApiError(410, 'This signing link has expired. Ask for it to be sent again');
  return { c, me };
}

/** What the signer sees on the link: the agreement and where the round stands, nothing internal. */
async function linkView(c: Contract, me: ICrmContractSignatory) {
  const open = c.signing?.via === 'portal' && ['sent', 'partially_signed', 'signed', 'declined'].includes(c.signing.status);
  const doc = open ? (c.documents ?? []).find((d) => String(d._id) === String(c.signing?.documentId)) : undefined;
  const next = nextSigner(c);
  const signed = new Map((c.signing?.signatures ?? []).map((s) => [String(s.signatoryId), s.signedAt]));
  return {
    title: c.title,
    company: await companyName(c.taskflowOrganizationId),
    signerName: me.name,
    status: open ? c.signing!.status : 'cancelled',
    message: open ? c.signing?.message : undefined,
    document: doc ? { url: doc.url, originalName: doc.originalName, version: doc.version, sha256: doc.sha256 } : null,
    yourTurn: Boolean(next && String(next._id) === String(me._id)),
    youSigned: signed.get(String(me._id)) ?? null,
    signers: open ? signingOrder(c).map((s) => ({ name: s.name, side: s.side, signedAt: signed.get(String(s._id)) ?? null })) : [],
    signedCopyUrl: c.signing?.status === 'signed' ? c.signing.signedCopyUrl ?? c.signing.certificateUrl ?? null : null,
  };
}

/** A personal link is for the agreement or for one amendment's round (AUT-296). */
async function amendmentLink(token: string) {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const { byAmendmentLink } = await import('./amendmentSigning.service');
  return byAmendmentLink(token);
}

export async function getForLink(token: string) {
  const found = await amendmentLink(token);
  if (found) return (await import('./amendmentSigning.service')).linkViewOfAmendment(found.c, found.a, found.me);
  const { c, me } = await byLink(token);
  return linkView(c, me);
}

/** Signs through the personal link: typed name, consent, IP and the file-hash check, as in the portal. */
export async function signByLink(token: string, input: Record<string, unknown>, meta: LinkMeta) {
  const found = await amendmentLink(token);
  if (found) return (await import('./amendmentSigning.service')).signAmendmentByLink(found, input, meta);
  const { c, me } = await byLink(token);
  const typed = typedSignature(input);
  const next = nextSigner(c);
  if (!next || String(next._id) !== String(me._id)) throw new ApiError(409, next ? `Waiting for ${next.name} to sign first` : 'This agreement is not waiting for your signature');
  const updated = await sign(c, me, typed, { name: me.name, ip: meta.ip, userAgent: meta.userAgent });
  return linkView(updated, me);
}

export async function declineByLink(token: string, input: Record<string, unknown>, meta: LinkMeta) {
  const found = await amendmentLink(token);
  if (found) return (await import('./amendmentSigning.service')).declineAmendmentByLink(found, input, meta);
  const { c, me } = await byLink(token);
  const next = nextSigner(c);
  if (!next || String(next._id) !== String(me._id)) throw new ApiError(409, 'This agreement is not waiting for your signature');
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Tell us why, so we can change the agreement');
  const updated = await saveIfUnchanged(c, {
    'signing.status': 'declined',
    'signing.declinedBy': me.name,
    'signing.declineReason': reason.slice(0, 1000),
    'signing.events': [...(c.signing?.events ?? []), event('Declined to sign', { name: me.name, ip: meta.ip }, reason)],
  });
  audit(undefined, 'contract.signature_declined', c._id, { signer: me.name, crmContactId: String(me.crmContactId), reason, ip: meta.ip });
  await tellSender(updated, `${me.name} declined to sign ${c.title}`, reason);
  return linkView(updated, me);
}
