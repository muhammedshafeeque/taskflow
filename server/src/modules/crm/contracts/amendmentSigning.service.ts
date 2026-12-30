/**
 * Signing an amendment (AUT-296).
 *
 * An amendment that carries its document (a PDF) can go to the contract's signers in the same way as the
 * agreement: customer signers first, in order, in the portal or on a personal emailed link, then the company
 * counter-signs in Atrium; each with a typed name, consent, time and IP, and the file must still be what was
 * sent. When the last one signs, a certificate is made and appended to the amendment's PDF. A workspace option
 * applies an amendment only once it is signed.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { sendCustomerEmail } from '../../../services/email.service';
import { readStoredObject } from '../../../services/storage';
import { saveUpload } from '../../uploads/files.service';
import { env } from '../../../config/env';
import { appLink } from '../../../config/links';
import { notifyUser } from '../../notifications/notificationDispatch.service';
import { CustomerOrg } from '../../customer-portal/customer-org/customerOrg.model';
import { CustomerUser } from '../../customer-portal/customer-user/customerUser.model';
import { brandOf } from '../../core/brand';
import { requireWorkspaceId, toOrgOid } from '../crmWorkspace';
import { CrmContact } from '../models/crmContact.model';
import {
  CrmContract,
  type ICrmAmendmentSigning,
  type ICrmContract,
  type ICrmContractAmendment,
  type ICrmContractSignatory,
} from '../models/crmContract.model';
import { CrmContractSettings } from '../models/crmContractSettings.model';
import { renderSigningCertificate } from './signingCertificate';
import { appendCertificate, readAll } from './signedCopy';
import { companyName, customerOrgOf, esc, event, sha256Of, signingOrder, tokenHash, typedSignature } from './contractSigning.service';

type Contract = ICrmContract & { _id: mongoose.Types.ObjectId };
type Amendment = ICrmContractAmendment;
type Actor = { id?: string; name: string; ip?: string; userAgent?: string };

const IN_PROGRESS = ['sent', 'partially_signed'];
const UPLOAD_PATH = /^\/api\/uploads\/([A-Za-z0-9._~%-]+)$/;
const LINK_DAYS = 30;
const oid = (v: unknown) => new mongoose.Types.ObjectId(String(v));
const validUser = (id?: string) => (id && mongoose.isValidObjectId(id) ? oid(id) : undefined);

function audit(userId: string | undefined, action: string, id: unknown, meta: Record<string, unknown>): void {
  logAudit({ userId, action, resourceType: 'crm_contract', resourceId: String(id), meta });
}

async function load(id: string, workspaceId: string | null | undefined): Promise<Contract> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Contract not found');
  const c = await CrmContract.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean();
  if (!c) throw new ApiError(404, 'Contract not found');
  return c as unknown as Contract;
}

function amendmentOf(c: Contract, amendmentId: string): Amendment {
  const a = (c.amendments ?? []).find((x) => String(x._id) === String(amendmentId));
  if (!a) throw new ApiError(404, 'Amendment not found');
  return a;
}

const label = (c: Contract, a: Amendment) => `${c.title}: amendment ${a.number}`;

/** Whose turn it is in the amendment's open round, or null. */
export function nextAmendmentSigner(c: Contract, a: Amendment): ICrmContractSignatory | null {
  if (!a.signing || !IN_PROGRESS.includes(a.signing.status)) return null;
  const done = new Set((a.signing.signatures ?? []).map((s) => String(s.signatoryId)));
  return signingOrder(c).find((s) => !done.has(String(s._id))) ?? null;
}

/** Saves the amendment's round only if nobody changed the contract since it was read. */
async function saveRound(c: Contract, a: Amendment, signing: ICrmAmendmentSigning): Promise<Contract> {
  const updated = await CrmContract.findOneAndUpdate(
    { _id: c._id, updatedAt: c.updatedAt, 'amendments._id': a._id },
    { $set: { 'amendments.$.signing': signing } },
    { new: true }
  ).lean();
  if (!updated) throw new ApiError(409, 'The contract changed in the meantime. Reload and try again');
  return updated as unknown as Contract;
}

/** True when the workspace applies amendments only once signed. */
export async function signedAmendmentsRequired(orgOid: unknown): Promise<boolean> {
  const s = await CrmContractSettings.findOne({ taskflowOrganizationId: orgOid }).select('requireSignedAmendments').lean();
  return Boolean(s?.requireSignedAmendments);
}

/** Refuses to apply an amendment while its round is open, or before it is signed when the workspace says so. */
export async function assertAmendmentCanApply(c: Contract, a: Amendment): Promise<void> {
  if (a.signing && IN_PROGRESS.includes(a.signing.status)) throw new ApiError(409, `Amendment ${a.number} is out for signature. Wait for it to be signed or cancel the signature request`);
  if (a.signing?.status === 'signed') return;
  if (await signedAmendmentsRequired(c.taskflowOrganizationId)) {
    throw new ApiError(409, `This workspace applies an amendment only once it is signed. Attach the amendment's document and send amendment ${a.number} for signature first`);
  }
}

// ── Telling signers ────────────────────────────────────────────────────────

async function tellNext(c: Contract, a: Amendment, message?: string): Promise<void> {
  const next = nextAmendmentSigner(c, a);
  if (!next) return;
  const company = await companyName(c.taskflowOrganizationId);
  if (next.side === 'company') {
    if (next.userId) {
      await notifyUser({
        userId: String(next.userId),
        eventKey: 'document_shared',
        title: `Amendment ${a.number} to ${c.title} is ready for your counter-signature`,
        body: 'The customer has signed. Open the contract to counter-sign the amendment.',
        link: `/contracts/${String(c._id)}`,
      }).catch(() => undefined);
    }
    return;
  }
  let link = `${env.frontendUrl.replace(/\/$/, '')}/portal/agreements/${String(c._id)}`;
  let footer = 'Sign in to the customer portal with this email address to sign.';
  if (next.crmContactId) {
    // A personal link for a signer without a portal account; the one before it stops working.
    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + LINK_DAYS * 86_400_000);
    const links = [...(a.signing?.links ?? []).filter((l) => String(l.signatoryId) !== String(next._id)), { signatoryId: next._id, tokenHash: tokenHash(token), expiresAt }];
    await CrmContract.updateOne({ _id: c._id, 'amendments._id': a._id }, { $set: { 'amendments.$.signing.links': links } }, { timestamps: false });
    link = `${appLink()}/contract-sign/${token}`;
    footer = `This link is personal to you and works until ${expiresAt.toDateString()}. Please don't forward it.`;
  }
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px">
<p>Hi ${esc(next.name)},</p>
<p>${esc(company || 'We')} sent you <strong>amendment ${a.number}</strong> to <strong>${esc(c.title)}</strong> to review and sign.</p>
<p style="white-space:pre-wrap">${esc(a.reason)}</p>
${message ? `<p style="white-space:pre-wrap">${esc(message)}</p>` : ''}
<p><a href="${esc(link)}" style="display:inline-block;padding:10px 16px;background:#4f46e5;color:#fff;border-radius:6px;text-decoration:none">Review and sign</a></p>
<p style="color:#666;font-size:12px">${esc(footer)}</p></div>`;
  await sendCustomerEmail(next.email, `Please sign: amendment ${a.number} to ${c.title}`, html, undefined, await brandOf(c.taskflowOrganizationId)).catch((err) =>
    console.error('[amendment-sign] email failed', err)
  );
}

async function tellSender(c: Contract, a: Amendment, title: string, body = ''): Promise<void> {
  const to = a.signing?.sentBy;
  if (!to) return;
  await notifyUser({ userId: String(to), eventKey: 'document_shared', title, body, link: `/contracts/${String(c._id)}` }).catch(() => undefined);
}

// ── Staff ──────────────────────────────────────────────────────────────────

export async function sendAmendmentForSignature(id: string, amendmentId: string, workspaceId: string | null | undefined, input: Record<string, unknown>, actor: Actor) {
  const c = await load(id, workspaceId);
  const a = amendmentOf(c, amendmentId);
  if (a.status !== 'draft') throw new ApiError(409, `Amendment ${a.number} is already ${a.status}`);
  if (a.signing && IN_PROGRESS.includes(a.signing.status)) throw new ApiError(409, `Amendment ${a.number} is already out for signature`);
  if (a.signing?.status === 'signed') throw new ApiError(409, `Amendment ${a.number} is already signed`);
  if (!a.document) throw new ApiError(400, "Attach the amendment's document before sending it for signature");
  if (!/\.pdf$/i.test(a.document.originalName)) throw new ApiError(400, "Attach the amendment's document as a PDF to send it for signature");
  const signers = c.signatories ?? [];
  if (!signers.some((s) => s.side === 'customer')) throw new ApiError(400, "Choose the contract's signers first: at least one for the customer");
  if (!signers.some((s) => s.side === 'company')) throw new ApiError(400, "Choose the contract's signers first: at least one for the company to counter-sign");
  const portalIds = signers.filter((s) => s.side === 'customer' && s.customerUserId).map((s) => s.customerUserId);
  if ((await CustomerUser.countDocuments({ _id: { $in: portalIds }, status: 'active' })) !== portalIds.length) {
    throw new ApiError(400, 'A customer signer is no longer an active portal user. Update the signers');
  }
  for (const s of signers.filter((x) => x.side === 'customer' && x.crmContactId)) {
    const k = await CrmContact.findOne({ _id: s.crmContactId, taskflowOrganizationId: c.taskflowOrganizationId }).select('email').lean();
    if (!k || String(k.email ?? '').toLowerCase() !== s.email.toLowerCase()) throw new ApiError(400, `${s.name}'s contact details changed. Update the signers`);
  }
  if ((await sha256Of(a.document.url)) !== a.document.sha256) throw new ApiError(409, "The amendment's stored file has changed since it was attached. Attach it again");
  const message = input.message != null ? String(input.message).trim().slice(0, 1000) || undefined : undefined;
  const signing: ICrmAmendmentSigning = {
    status: 'sent',
    sha256: a.document.sha256,
    message,
    sentAt: new Date(),
    sentBy: validUser(actor.id),
    signatures: [],
    events: [event(`Amendment ${a.number} sent for signature`, actor)],
    links: [],
  };
  const updated = await saveRound(c, a, signing);
  audit(actor.id, 'contract.amendment_sent_for_signature', c._id, { number: a.number, sha256: a.document.sha256, signers: signers.map((s) => `${s.side}: ${s.name}`) });
  await tellNext(updated, amendmentOf(updated, amendmentId), message);
  return updated;
}

export async function remindAmendmentSigner(id: string, amendmentId: string, workspaceId: string | null | undefined, actor: Actor) {
  const c = await load(id, workspaceId);
  const a = amendmentOf(c, amendmentId);
  const next = nextAmendmentSigner(c, a);
  if (!next) throw new ApiError(409, 'Nobody is waiting to sign this amendment');
  const updated = await saveRound(c, a, { ...a.signing!, events: [...(a.signing!.events ?? []), event('Reminder sent', actor, `to ${next.name}`)] });
  audit(actor.id, 'contract.amendment_signature_reminder', c._id, { number: a.number, to: next.name });
  await tellNext(updated, amendmentOf(updated, amendmentId), a.signing!.message);
  return updated;
}

export async function cancelAmendmentSignature(id: string, amendmentId: string, workspaceId: string | null | undefined, input: Record<string, unknown>, actor: Actor) {
  const c = await load(id, workspaceId);
  const a = amendmentOf(c, amendmentId);
  if (!a.signing || !IN_PROGRESS.includes(a.signing.status)) throw new ApiError(409, 'There is no open signature request on this amendment');
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Give a reason for cancelling the signature request');
  const updated = await saveRound(c, a, {
    ...a.signing,
    status: 'cancelled',
    cancelReason: reason.slice(0, 1000),
    links: [],
    events: [...(a.signing.events ?? []), event('Signature request cancelled', actor, reason)],
  });
  audit(actor.id, 'contract.amendment_signing_cancelled', c._id, { number: a.number, reason });
  return updated;
}

export async function countersignAmendment(id: string, amendmentId: string, workspaceId: string | null | undefined, input: Record<string, unknown>, actor: Actor & { id: string }) {
  const c = await load(id, workspaceId);
  const a = amendmentOf(c, amendmentId);
  const typed = typedSignature(input);
  const next = nextAmendmentSigner(c, a);
  if (!next) throw new ApiError(409, 'Nobody is waiting to sign this amendment');
  if (next.side !== 'company') throw new ApiError(409, `Waiting for ${next.name} to sign for the customer first`);
  if (String(next.userId) !== String(actor.id)) throw new ApiError(403, `It's ${next.name}'s turn to counter-sign`);
  return signAmendment(c, a, next, typed, actor);
}

// ── Signing ────────────────────────────────────────────────────────────────

async function signAmendment(c: Contract, a: Amendment, signer: ICrmContractSignatory, typedName: string, actor: Actor): Promise<Contract> {
  if (!a.document || (await sha256Of(a.document.url)) !== a.signing!.sha256) {
    throw new ApiError(409, "The amendment's file changed after it was sent. Ask for it to be sent again");
  }
  const signatures = [
    ...(a.signing!.signatures ?? []),
    {
      signatoryId: signer._id,
      side: signer.side,
      name: signer.name,
      email: signer.email,
      typedName,
      consent: true as const,
      signedAt: new Date(),
      ip: actor.ip,
      userAgent: actor.userAgent?.slice(0, 300),
    },
  ];
  const all = signingOrder(c).every((s) => signatures.some((x) => String(x.signatoryId) === String(s._id)));
  const events = [
    ...(a.signing!.events ?? []),
    event(signer.side === 'customer' ? `Signed for the customer as "${typedName}"` : `Counter-signed for the company as "${typedName}"`, actor),
  ];
  let signing: ICrmAmendmentSigning = {
    ...a.signing!,
    signatures,
    events,
    status: all ? 'signed' : 'partially_signed',
    links: (a.signing!.links ?? []).filter((l) => String(l.signatoryId) !== String(signer._id)),
  };
  if (all) signing = await complete(c, a, signing);
  const updated = await saveRound(c, a, signing);
  audit(actor.id, signer.side === 'customer' ? 'contract.amendment_signed_by_customer' : 'contract.amendment_countersigned', c._id, {
    number: a.number,
    signer: signer.name,
    typedName,
    ip: actor.ip,
    ...(signer.customerUserId ? { customerUserId: String(signer.customerUserId) } : {}),
    ...(signer.crmContactId ? { crmContactId: String(signer.crmContactId), via: 'email link' } : {}),
  });
  const ua = amendmentOf(updated, String(a._id));
  if (!all) {
    await tellNext(updated, ua, a.signing!.message);
    if (signer.side === 'customer') await tellSender(updated, ua, `${signer.name} signed amendment ${a.number} to ${c.title}`);
  } else {
    audit(actor.id, 'contract.amendment_fully_signed', c._id, { number: a.number, certificate: signing.signedCopySha256 ?? null });
    await tellSender(updated, ua, `Amendment ${a.number} to ${c.title} is fully signed`, 'Approve it to apply its changes to the contract.');
  }
  return updated;
}

/** The certificate, appended to the amendment's PDF when it can be read. */
async function complete(c: Contract, a: Amendment, signing: ICrmAmendmentSigning): Promise<ICrmAmendmentSigning> {
  const orgOfCustomer = await customerOrgOf(c);
  const [company, customer] = await Promise.all([
    companyName(c.taskflowOrganizationId),
    orgOfCustomer ? CustomerOrg.findById(orgOfCustomer).select('name').lean() : null,
  ]);
  const events = [...signing.events, event('Fully signed', null)];
  const pdf = renderSigningCertificate({
    title: label(c, a),
    company,
    customer: (customer as { name?: string } | null)?.name ?? '',
    document: { originalName: a.document!.originalName, version: a.number, sha256: a.document!.sha256 },
    signatures: signing.signatures,
    events,
    generatedAt: new Date(),
  });
  const cert = await saveUpload({ buffer: pdf, originalName: `amendment-${a.number}-signature-certificate.pdf`, mimeType: 'application/pdf' });
  const out: ICrmAmendmentSigning = { ...signing, events, completedAt: new Date(), certificateUrl: cert.url, links: [] };
  const m = UPLOAD_PATH.exec(a.document!.url.replace(/\?.*$/, ''));
  const obj = m ? await readStoredObject(decodeURIComponent(m[1])) : null;
  const merged = obj ? await appendCertificate(await readAll(obj.stream as AsyncIterable<unknown>), pdf) : null;
  if (merged) {
    const saved = await saveUpload({ buffer: merged, originalName: `amendment-${a.number}-signed.pdf`, mimeType: 'application/pdf' });
    out.signedCopyUrl = saved.url;
    out.signedCopySha256 = crypto.createHash('sha256').update(merged).digest('hex');
  }
  return out;
}

// ── Customer portal and personal links ─────────────────────────────────────

type CustomerActor = { id: string; orgId: string; name?: string; ip?: string; userAgent?: string };

/** An amendment's round as one of its customer signers sees it. */
export function amendmentView(c: Contract, a: Amendment, me: ICrmContractSignatory | undefined) {
  const s = a.signing!;
  const next = nextAmendmentSigner(c, a);
  const signed = new Map((s.signatures ?? []).map((x) => [String(x.signatoryId), x.signedAt]));
  return {
    _id: String(a._id),
    number: a.number,
    reason: a.reason,
    effectiveDate: a.effectiveDate,
    status: s.status,
    message: s.message,
    document: a.document ? { url: a.document.url, originalName: a.document.originalName, sha256: a.document.sha256 } : null,
    yourTurn: Boolean(me && next && String(next._id) === String(me._id)),
    youSigned: me ? signed.get(String(me._id)) ?? null : null,
    signers: signingOrder(c).map((x) => ({ name: x.name, side: x.side, signedAt: signed.get(String(x._id)) ?? null })),
    signedCopyUrl: s.status === 'signed' ? s.signedCopyUrl ?? s.certificateUrl ?? null : null,
    declineReason: s.status === 'declined' ? s.declineReason : undefined,
  };
}

/** Amendment rounds a customer portal user signs on this contract. */
export function amendmentsForCustomer(c: Contract, customerUserId: string) {
  const me = (c.signatories ?? []).find((s) => String(s.customerUserId) === customerUserId);
  if (!me) return [];
  return (c.amendments ?? [])
    .filter((a) => a.signing && a.signing.status !== 'cancelled')
    .map((a) => amendmentView(c, a, me));
}

async function portalContract(id: string, cu: CustomerActor): Promise<{ c: Contract; me: ICrmContractSignatory }> {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Agreement not found');
  const c = (await CrmContract.findOne({ _id: id, 'signatories.customerUserId': oid(cu.id) }).lean()) as unknown as Contract | null;
  const me = c?.signatories?.find((s) => String(s.customerUserId) === cu.id);
  if (!c || !me) throw new ApiError(404, 'Agreement not found');
  return { c, me };
}

export async function customerSignAmendment(id: string, amendmentId: string, input: Record<string, unknown>, cu: CustomerActor) {
  const { c, me } = await portalContract(id, cu);
  const a = amendmentOf(c, amendmentId);
  const typed = typedSignature(input);
  const next = nextAmendmentSigner(c, a);
  if (!next || String(next._id) !== String(me._id)) throw new ApiError(409, next ? `Waiting for ${next.name} to sign first` : 'This amendment is not waiting for your signature');
  const updated = await signAmendment(c, a, me, typed, { name: me.name, ip: cu.ip, userAgent: cu.userAgent });
  return amendmentView(updated, amendmentOf(updated, amendmentId), me);
}

async function decline(c: Contract, a: Amendment, me: ICrmContractSignatory, input: Record<string, unknown>, meta: { ip?: string }) {
  const next = nextAmendmentSigner(c, a);
  if (!next || String(next._id) !== String(me._id)) throw new ApiError(409, 'This amendment is not waiting for your signature');
  const reason = String(input.reason ?? '').trim();
  if (!reason) throw new ApiError(400, 'Tell us why, so we can change the amendment');
  const updated = await saveRound(c, a, {
    ...a.signing!,
    status: 'declined',
    declinedBy: me.name,
    declineReason: reason.slice(0, 1000),
    links: [],
    events: [...(a.signing!.events ?? []), event('Declined to sign', { name: me.name, ip: meta.ip }, reason)],
  });
  audit(undefined, 'contract.amendment_signature_declined', c._id, { number: a.number, signer: me.name, reason, ip: meta.ip });
  const ua = amendmentOf(updated, String(a._id));
  await tellSender(updated, ua, `${me.name} declined to sign amendment ${a.number} to ${c.title}`, reason);
  return { updated, ua };
}

export async function customerDeclineAmendment(id: string, amendmentId: string, input: Record<string, unknown>, cu: CustomerActor) {
  const { c, me } = await portalContract(id, cu);
  const { updated, ua } = await decline(c, amendmentOf(c, amendmentId), me, input, cu);
  return amendmentView(updated, ua, me);
}

/** The contract, amendment and signer behind a personal amendment link, or null when the token isn't one. */
export async function byAmendmentLink(token: string): Promise<{ c: Contract; a: Amendment; me: ICrmContractSignatory } | null> {
  const h = tokenHash(token);
  const c = (await CrmContract.findOne({ 'amendments.signing.links.tokenHash': h }).lean()) as unknown as Contract | null;
  if (!c) return null;
  const a = (c.amendments ?? []).find((x) => (x.signing?.links ?? []).some((l) => l.tokenHash === h));
  const link = a?.signing?.links?.find((l) => l.tokenHash === h);
  const me = link ? c.signatories?.find((s) => String(s._id) === String(link.signatoryId)) : undefined;
  if (!a || !link || !me) return null;
  if (new Date(link.expiresAt) < new Date()) throw new ApiError(410, 'This signing link has expired. Ask for it to be sent again');
  return { c, a, me };
}

export async function linkViewOfAmendment(c: Contract, a: Amendment, me: ICrmContractSignatory) {
  const v = amendmentView(c, a, me);
  return {
    title: label(c, a),
    company: await companyName(c.taskflowOrganizationId),
    signerName: me.name,
    status: v.status,
    message: [a.reason, v.message].filter(Boolean).join('\n\n'),
    document: v.document ? { ...v.document, version: a.number } : null,
    yourTurn: v.yourTurn,
    youSigned: v.youSigned,
    signers: v.signers,
    signedCopyUrl: v.signedCopyUrl,
    amendment: { number: a.number, reason: a.reason },
  };
}

export async function signAmendmentByLink(found: { c: Contract; a: Amendment; me: ICrmContractSignatory }, input: Record<string, unknown>, meta: { ip?: string; userAgent?: string }) {
  const { c, a, me } = found;
  const typed = typedSignature(input);
  const next = nextAmendmentSigner(c, a);
  if (!next || String(next._id) !== String(me._id)) throw new ApiError(409, next ? `Waiting for ${next.name} to sign first` : 'This amendment is not waiting for your signature');
  const updated = await signAmendment(c, a, me, typed, { name: me.name, ip: meta.ip, userAgent: meta.userAgent });
  return linkViewOfAmendment(updated, amendmentOf(updated, String(a._id)), me);
}

export async function declineAmendmentByLink(found: { c: Contract; a: Amendment; me: ICrmContractSignatory }, input: Record<string, unknown>, meta: { ip?: string }) {
  const { updated, ua } = await decline(found.c, found.a, found.me, input, meta);
  return linkViewOfAmendment(updated, ua, found.me);
}
