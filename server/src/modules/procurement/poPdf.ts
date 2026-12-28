/**
 * Purchase order PDFs and sending them to the vendor (AUT-201). The PDF is made from the PO's legal entity (AUT-195:
 * its legal name, address and tax registrations), the workspace's document look (logo, colour and footer from the
 * invoice template) and the PO terms in procurement settings. Sending emails the PDF to the vendor, records when and
 * to whom, and marks an approved PO as ordered.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { LegalEntity } from '../core/models/legalEntity.model';
import { defaultEntityFor } from '../core/legalEntity.plugin';
import { escapeHtml, emailSendingEnabled, sendCustomerEmail } from '../../services/email.service';
import { logAudit } from '../auditLogs/logAudit';
import { fmtDate, getInvoiceTemplate, pdfMoney, readLogo } from '../billing/pdf/invoicePdf';
import { loadImage, SimplePdf, wrapText, type Rgb } from '../billing/pdf/simplePdf';
import { PurchaseOrder } from './models/purchaseOrder.model';
import { ProcurementSettings } from './models/procurementSettings.model';
import { VendorProfile } from './models/vendorProfile.model';
import { assertVendorUsable } from './vendorProfile.service';
import { transitionPurchaseOrder, type PoTransitionActor } from './procurement.service';
import { brandOf } from '../core/brand';

type Oid = mongoose.Types.ObjectId;
const MUTED: Rgb = [110, 110, 110];
const SENDABLE = ['approved', 'ordered', 'partially_received', 'received'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function hexRgb(hex: string): Rgb {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

async function issuer(orgOid: Oid, po: { legalEntityId?: unknown; projectId?: unknown }) {
  const id = po.legalEntityId ?? (await defaultEntityFor(orgOid, { projectId: po.projectId as never }));
  const e = id ? await LegalEntity.findOne({ _id: id, taskflowOrganizationId: orgOid }).lean() : null;
  return e;
}

/** The PO's PDF. */
export async function buildPurchaseOrderPdf(orgOid: Oid, poId: string): Promise<{ filename: string; pdf: Buffer; poNumber: string }> {
  if (!mongoose.isValidObjectId(poId)) throw new ApiError(404, 'Purchase order not found');
  const po = await PurchaseOrder.findOne({ _id: poId, taskflowOrganizationId: orgOid }).lean();
  if (!po) throw new ApiError(404, 'Purchase order not found');
  const [t, entity, vendor, profile, settings] = await Promise.all([
    getInvoiceTemplate(orgOid),
    issuer(orgOid, po),
    CrmAccount.findOne({ _id: po.vendorAccountId, taskflowOrganizationId: orgOid }).lean(),
    VendorProfile.findOne({ taskflowOrganizationId: orgOid, accountId: po.vendorAccountId }).lean(),
    ProcurementSettings.findOne({ taskflowOrganizationId: orgOid }).select('poTerms').lean(),
  ]);
  const currency = po.currency || 'USD';
  const pdf = new SimplePdf();
  const M = 42;
  const right = pdf.width - M;
  const accent = hexRgb(t.accentColor);
  let y = M;

  // Who it is from: the legal entity, else the workspace template.
  const logo = loadImage(await readLogo(entity?.logoUrl || t.logoUrl));
  if (logo) {
    const { h } = pdf.image(logo, M, y, 150, 50);
    y += h + 14;
  } else y += 14;
  const fromName = entity?.legalName || entity?.name || t.legalName;
  if (fromName) {
    pdf.text(M, y, fromName, { size: logo ? 11 : 16, font: 'bold' });
    y += logo ? 13 : 18;
  }
  const a = entity?.address ?? {};
  const address = entity ? [a.line1, a.line2, [a.city, a.state, a.postalCode].filter(Boolean).join(' '), a.country].filter(Boolean) : t.address.split(/\r?\n/).filter(Boolean);
  for (const l of address) {
    pdf.text(M, y, String(l), { size: 9, color: MUTED });
    y += 11;
  }
  const taxIds = entity ? (entity.taxRegistrations ?? []).map((r) => `${r.label || r.type}: ${r.number}`) : t.taxIds.map((x) => `${x.label ? `${x.label}: ` : ''}${x.value}`);
  for (const l of taxIds) {
    pdf.text(M, y, l, { size: 9, color: MUTED });
    y += 11;
  }
  pdf.text(right, M + 16, 'PURCHASE ORDER', { size: 20, font: 'bold', color: accent, align: 'right' });
  let my = M + 34;
  for (const [k, v] of [
    ['Number', po.poNumber],
    ['Date', fmtDate(po.approvedAt ?? po.createdAt)],
    ['Deliver by', fmtDate(po.expectedDate)],
    ['Currency', currency],
  ] as [string, string][]) {
    if (!v) continue;
    pdf.text(right - 110, my, k, { size: 9, color: MUTED, align: 'right' });
    pdf.text(right, my, v, { size: 9, font: k === 'Number' ? 'bold' : 'regular', align: 'right' });
    my += 12;
  }
  y = Math.max(y, my) + 16;

  // To the vendor.
  pdf.text(M, y, 'Vendor', { size: 9, font: 'bold', color: MUTED });
  y += 13;
  const primary = profile?.contacts?.find((c) => c.primary) ?? profile?.contacts?.[0];
  const vendorLines = [vendor?.name ?? 'Vendor', primary ? `Attn: ${primary.name}${primary.email ? ` (${primary.email})` : ''}` : '', ...(profile?.taxRegistrations ?? []).map((r) => `${String(r.kind).toUpperCase()}: ${r.number}`)].filter(Boolean);
  vendorLines.forEach((l, i) => {
    pdf.text(M, y, l, { size: 10, font: i === 0 ? 'bold' : 'regular' });
    y += 12;
  });
  y += 14;

  // Lines.
  const qtyW = 50;
  const rateW = 90;
  const amountW = 95;
  const descW = right - M - qtyW - rateW - amountW;
  const head = () => {
    pdf.rect(M, y - 11, right - M, 17, [245, 245, 248]);
    pdf.text(M + 4, y, 'Description', { size: 9, font: 'bold' });
    pdf.text(M + descW + qtyW - 4, y, 'Qty', { size: 9, font: 'bold', align: 'right' });
    pdf.text(M + descW + qtyW + rateW - 4, y, 'Rate', { size: 9, font: 'bold', align: 'right' });
    pdf.text(right - 4, y, 'Amount', { size: 9, font: 'bold', align: 'right' });
    y += 18;
  };
  head();
  const bottom = pdf.height - 90;
  for (const line of po.lines ?? []) {
    const wrapped = wrapText(line.description || '-', descW - 10, 9.5);
    const h = wrapped.length * 11.5 + 6;
    if (y + h > bottom) {
      pdf.addPage();
      y = M + 10;
      head();
    }
    wrapped.forEach((w, i) => pdf.text(M + 4, y + i * 11.5, w, { size: 9.5 }));
    pdf.text(M + descW + qtyW - 4, y, String(Math.round(Number(line.quantity ?? 0) * 100) / 100), { size: 9.5, align: 'right' });
    pdf.text(M + descW + qtyW + rateW - 4, y, pdfMoney(line.unitPrice ?? 0, currency), { size: 9.5, align: 'right' });
    pdf.text(right - 4, y, pdfMoney(line.amount ?? 0, currency), { size: 9.5, align: 'right' });
    y += h;
    pdf.line(M, y - 8, right, y - 8, [230, 230, 235]);
  }
  if (y + 60 > bottom) {
    pdf.addPage();
    y = M + 10;
  }
  y += 6;
  const totals: [string, string, boolean][] = [['Subtotal', pdfMoney(po.subtotal ?? 0, currency), false]];
  if (po.taxTotal) totals.push([`Tax${po.taxRate ? ` ${po.taxRate}%` : ''}`, pdfMoney(po.taxTotal, currency), false]);
  totals.push(['Total', pdfMoney(po.total ?? 0, currency), true]);
  for (const [label, value, strong] of totals) {
    pdf.text(right - 110, y, label, { size: strong ? 11 : 9.5, font: strong ? 'bold' : 'regular', color: strong ? undefined : MUTED, align: 'right' });
    pdf.text(right - 4, y, value, { size: strong ? 11 : 9.5, font: strong ? 'bold' : 'regular', align: 'right' });
    y += strong ? 17 : 14;
  }
  y += 12;
  const block = (heading: string, body?: string) => {
    if (!body?.trim()) return;
    const wrapped = wrapText(body, right - M, 9);
    if (y + 14 + wrapped.length * 11 > bottom) {
      pdf.addPage();
      y = M + 10;
    }
    pdf.text(M, y, heading, { size: 9, font: 'bold', color: MUTED });
    y += 13;
    for (const w of wrapped) {
      pdf.text(M, y, w, { size: 9 });
      y += 11;
    }
    y += 10;
  };
  block('Notes', po.notes);
  block('Terms', settings?.poTerms || t.terms);
  const count = pdf.pageCount;
  pdf.forEachPage((page) => {
    if (t.footer) pdf.text(pdf.width / 2, pdf.height - 30, t.footer, { size: 8, color: MUTED, align: 'center' });
    if (count > 1) pdf.text(right, pdf.height - 30, `Page ${page + 1} of ${count}`, { size: 8, color: MUTED, align: 'right' });
  });
  return { filename: `purchase-order-${po.poNumber}.pdf`, pdf: pdf.toBuffer({ title: `Purchase order ${po.poNumber}` }), poNumber: po.poNumber };
}

/** Where a PO goes by default: the vendor's main contact. */
export async function vendorEmailFor(orgOid: Oid, vendorAccountId: unknown): Promise<string | null> {
  const profile = await VendorProfile.findOne({ taskflowOrganizationId: orgOid, accountId: vendorAccountId }).select('contacts').lean();
  const contacts = (profile?.contacts ?? []).filter((c) => c.email);
  return (contacts.find((c) => c.primary) ?? contacts[0])?.email ?? null;
}

/**
 * Send an approved PO to the vendor as a PDF, or record that it was sent another way. An approved PO becomes ordered;
 * one already ordered can be sent again (each time is counted).
 */
export async function sendPurchaseOrder(
  workspaceId: string | null | undefined,
  id: string,
  input: { to?: unknown; message?: unknown; manual?: unknown },
  userId: string,
  actor?: Omit<PoTransitionActor, 'userId'>
) {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Purchase order not found');
  const po = await PurchaseOrder.findOne({ _id: id, taskflowOrganizationId: orgOid });
  if (!po) throw new ApiError(404, 'Purchase order not found');
  if (!SENDABLE.includes(po.status)) throw new ApiError(400, `${po.poNumber} must be approved before it is sent to the vendor`);
  await assertVendorUsable(orgOid, po.vendorAccountId, 'po');
  const manual = input.manual === true;
  const to = String(input.to ?? '').trim().toLowerCase() || (await vendorEmailFor(orgOid, po.vendorAccountId)) || '';
  if (!manual) {
    if (!to) throw new ApiError(400, "The vendor has no email address: add a contact with an email on the vendor, or type one");
    if (!EMAIL_RE.test(to) || to.length > 320) throw new ApiError(400, 'That email address does not look right');
    if (!emailSendingEnabled()) throw new ApiError(400, "Email isn't set up on this server. Download the PDF, send it yourself, then record it as sent");
    const file = await buildPurchaseOrderPdf(orgOid, id);
    const vendor = await CrmAccount.findById(po.vendorAccountId).select('name').lean();
    const message = String(input.message ?? '').slice(0, 3000);
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px">
${message ? `<p style="white-space:pre-wrap">${escapeHtml(message)}</p>` : `<p>Hello${vendor?.name ? ` ${escapeHtml(vendor.name)}` : ''},</p><p>Please find our purchase order attached.</p>`}
<p><strong>Purchase order ${escapeHtml(po.poNumber)}</strong><br>Total: ${escapeHtml(po.currency)} ${Number(po.total ?? 0).toFixed(2)}${po.expectedDate ? `<br>Deliver by: ${escapeHtml(fmtDate(po.expectedDate))}` : ''}</p>
</div>`;
    await sendCustomerEmail(to, `Purchase order ${po.poNumber}`, html, [{ filename: file.filename, content: file.pdf.toString('base64'), contentType: 'application/pdf', encoding: 'base64' }], await brandOf(po.taskflowOrganizationId));
  }
  const wasApproved = po.status === 'approved';
  await PurchaseOrder.updateOne(
    { _id: po._id },
    { $set: { sentToVendorAt: new Date(), sentToVendorBy: new mongoose.Types.ObjectId(userId), ...(to ? { sentToVendorEmail: to } : {}) }, $inc: { sentToVendorCount: 1 } }
  );
  logAudit({ userId, action: 'procurement.po.sent_to_vendor', resourceType: 'purchase_order', resourceId: String(po._id), meta: { poNumber: po.poNumber, to: to || undefined, manual } });
  // Sending the order is what orders it.
  if (wasApproved) return transitionPurchaseOrder(id, workspaceId, 'ordered', userId, actor);
  return PurchaseOrder.findById(po._id).lean();
}
