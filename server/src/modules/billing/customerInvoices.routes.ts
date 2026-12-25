/**
 * Customer portal invoices (AUT-153): /customer/invoices. Listing, opening and the statement need
 * invoices:view; paying online needs invoices:pay as well. Organisation admins have both.
 */
import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { customerAuthMiddleware } from '../customer-portal/middleware/customerAuth.middleware';
import { customerRequirePermission } from '../customer-portal/middleware/customerRequirePermission';
import { CUSTOMER_PERMISSIONS } from '../../shared/constants/permissions';
import { rateLimit } from '../../middleware/rateLimit';
import * as svc from './customerInvoices.service';
import { sendPdf } from './pdf/pdf.routes';

type CustomerReq = Request & { customerUser?: { id: string; orgId: string; name?: string; email?: string } };

const who = (req: CustomerReq): svc.PortalCustomer => {
  const cu = req.customerUser!;
  return { id: cu.id, orgId: cu.orgId, name: cu.name, email: cu.email };
};

const payLimiter = rateLimit('portal_invoice_pay', { max: 10, windowSec: 60 }, (req) => (req as CustomerReq).customerUser?.id ?? '');
const VIEW = customerRequirePermission(CUSTOMER_PERMISSIONS.INVOICE.INVOICE.VIEW);
const PAY = customerRequirePermission(CUSTOMER_PERMISSIONS.INVOICE.INVOICE.PAY);

export const customerInvoiceRoutes = Router();
customerInvoiceRoutes.use(customerAuthMiddleware);

customerInvoiceRoutes.get(
  '/',
  VIEW,
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await svc.listPortalInvoices(who(req), { status: typeof req.query.status === 'string' ? req.query.status : undefined }) });
  })
);

customerInvoiceRoutes.get(
  '/statement',
  VIEW,
  asyncHandler(async (req: CustomerReq, res: Response) => {
    const q = req.query as Record<string, unknown>;
    res.json({ success: true, data: await svc.portalStatement(who(req), { from: typeof q.from === 'string' ? q.from : undefined, to: typeof q.to === 'string' ? q.to : undefined }) });
  })
);

// The same PDF as in the app, from the workspace template (AUT-155).
customerInvoiceRoutes.get(
  '/:id/pdf',
  VIEW,
  asyncHandler(async (req: CustomerReq, res: Response) => {
    sendPdf(res, await svc.portalInvoicePdf(req.params.id, who(req)), 'attachment');
  })
);

customerInvoiceRoutes.get(
  '/:id',
  VIEW,
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await svc.getPortalInvoice(req.params.id, who(req)) });
  })
);

customerInvoiceRoutes.post(
  '/:id/pay',
  VIEW,
  PAY,
  payLimiter,
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await svc.payPortalInvoice(req.params.id, who(req)) });
  })
);
