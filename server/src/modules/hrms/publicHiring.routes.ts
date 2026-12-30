import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import * as offers from './offers.service';
import { cvFileField, uploadedCv } from './cvFile';

/** No sign-in (AUT-37): a candidate's offer link, and a company's careers page. */
export const publicOfferRoutes = Router();
publicOfferRoutes.get('/:token', asyncHandler(async (req, res) => res.json({ success: true, data: await offers.publicOffer(req.params.token) })));
publicOfferRoutes.post('/:token/respond', asyncHandler(async (req, res) => res.json({ success: true, data: await offers.respondToOffer(req.params.token, req.body ?? {}) })));

export const publicCareersRoutes = Router();
// Anyone can check an HR letter's code (AUT-185); only the company, letter type, name, number and date come back.
publicCareersRoutes.get('/:slug/verify/:code', asyncHandler(async (req, res) => res.json({ success: true, data: await (await import('./letters.service')).verifyLetter(req.params.slug, req.params.code) })));
publicCareersRoutes.get('/:slug', asyncHandler(async (req, res) => res.json({ success: true, data: await offers.careersPage(req.params.slug) })));
publicCareersRoutes.get('/:slug/jobs/:jobId', asyncHandler(async (req, res) => res.json({ success: true, data: await offers.careersJob(req.params.slug, req.params.jobId) })));
// The form is JSON, or multipart with an optional `cv` file (PDF or Word, AUT-287).
publicCareersRoutes.post('/:slug/jobs/:jobId/apply', cvFileField(), asyncHandler(async (req, res) => res.json({ success: true, data: await offers.applyToJob(req.params.slug, req.params.jobId, req.body ?? {}, uploadedCv(req)) })));

/** A payslip link for someone who has left (AUT-189): the PDF, still locked with their password. */
export const publicPayslipRoutes = Router();
publicPayslipRoutes.get('/:token', asyncHandler(async (req, res) => {
  const { filename, pdf } = await (await import('./payslipDelivery.service')).payslipByLink(req.params.token);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(pdf);
}));
