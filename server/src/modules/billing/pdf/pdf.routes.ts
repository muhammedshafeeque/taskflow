/**
 * Invoice and credit note PDFs (AUT-155). The signed routes here need no sign-in: the link itself, made by a signed-in
 * user or sent in an email, says which document it opens and until when.
 */
import { Router, type Response } from 'express';
import mongoose from 'mongoose';
import { asyncHandler } from '../../../utils/asyncHandler';
import { ApiError } from '../../../utils/ApiError';
import { buildCreditNotePdf, buildInvoicePdf, verifyPdfLink } from './invoicePdf';

export function sendPdf(res: Response, file: { filename: string; pdf: Buffer }, disposition: 'inline' | 'attachment' = 'inline') {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${disposition}; filename="${file.filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(file.pdf);
}

export const billingPdfPublicRoutes = Router();

billingPdfPublicRoutes.get(
  '/:kind/:orgId/:id',
  asyncHandler(async (req, res) => {
    const kind = req.params.kind === 'invoice' ? 'invoice' : req.params.kind === 'credit-note' ? 'credit_note' : null;
    const { orgId, id } = req.params;
    if (!kind || !mongoose.isValidObjectId(orgId) || !verifyPdfLink(kind, orgId, id, req.query.e, req.query.s)) {
      throw new ApiError(403, 'This link has expired. Ask for a new one');
    }
    const orgOid = new mongoose.Types.ObjectId(orgId);
    sendPdf(res, kind === 'invoice' ? await buildInvoicePdf(orgOid, id) : await buildCreditNotePdf(orgOid, id));
  })
);
