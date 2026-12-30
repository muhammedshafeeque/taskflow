/**
 * Customer portal: agreements sent to the signed-in customer user to sign (AUT-137). Only the named signers
 * see a contract there, so no portal permission is needed beyond signing in. The organisation's own
 * agreements (/agreements, AUT-141) need contracts:view.
 */
import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler';
import { customerAuthMiddleware } from '../../customer-portal/middleware/customerAuth.middleware';
import { customerRequirePermission } from '../../customer-portal/middleware/customerRequirePermission';
import { CUSTOMER_PERMISSIONS } from '../../../shared/constants/permissions';
import * as signing from './contractSigning.service';
import * as amendmentSigning from './amendmentSigning.service';
import * as agreements from './customerAgreements.service';

type CustomerReq = Request & { customerUser?: { id: string; orgId: string; name?: string; email?: string } };

function who(req: CustomerReq) {
  const cu = req.customerUser!;
  return { id: cu.id, orgId: cu.orgId, name: cu.name, email: cu.email, ip: req.ip, userAgent: req.get('user-agent') ?? undefined };
}

export const customerContractRoutes = Router();
customerContractRoutes.use(customerAuthMiddleware);

// "My agreements" (AUT-141): every non-draft contract of the customer's own organisation.
const VIEW = customerRequirePermission(CUSTOMER_PERMISSIONS.CONTRACT.CONTRACT.VIEW);
const REQUEST = customerRequirePermission(CUSTOMER_PERMISSIONS.CONTRACT.CONTRACT.REQUEST);

customerContractRoutes.get(
  '/agreements',
  VIEW,
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await agreements.listAgreements(who(req)) });
  })
);

customerContractRoutes.get(
  '/agreements/:id',
  VIEW,
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await agreements.getAgreement(req.params.id, who(req)) });
  })
);

customerContractRoutes.post(
  '/agreements/:id/request',
  VIEW,
  REQUEST,
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.status(201).json({ success: true, data: await agreements.requestFromPortal(req.params.id, req.body ?? {}, who(req)) });
  })
);

customerContractRoutes.get(
  '/',
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await signing.listForCustomer(who(req)) });
  })
);

customerContractRoutes.get(
  '/:id',
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await signing.getForCustomer(req.params.id, who(req)) });
  })
);

customerContractRoutes.post(
  '/:id/sign',
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await signing.customerSign(req.params.id, req.body ?? {}, who(req)) });
  })
);

// Amendments sent to this signer (AUT-296).
customerContractRoutes.post(
  '/:id/amendments/:amendmentId/sign',
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await amendmentSigning.customerSignAmendment(req.params.id, req.params.amendmentId, req.body ?? {}, who(req)) });
  })
);

customerContractRoutes.post(
  '/:id/amendments/:amendmentId/decline',
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await amendmentSigning.customerDeclineAmendment(req.params.id, req.params.amendmentId, req.body ?? {}, who(req)) });
  })
);

customerContractRoutes.post(
  '/:id/decline',
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await signing.customerDecline(req.params.id, req.body ?? {}, who(req)) });
  })
);
