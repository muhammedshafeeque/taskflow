/**
 * Customer portal: agreements sent to the signed-in customer user to sign (AUT-137). Only the named signers
 * see a contract here, so no portal permission is needed beyond signing in.
 */
import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler';
import { customerAuthMiddleware } from '../../customer-portal/middleware/customerAuth.middleware';
import * as signing from './contractSigning.service';

type CustomerReq = Request & { customerUser?: { id: string; orgId: string; name?: string; email?: string } };

function who(req: CustomerReq) {
  const cu = req.customerUser!;
  return { id: cu.id, orgId: cu.orgId, name: cu.name, email: cu.email, ip: req.ip, userAgent: req.get('user-agent') ?? undefined };
}

export const customerContractRoutes = Router();
customerContractRoutes.use(customerAuthMiddleware);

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

customerContractRoutes.post(
  '/:id/decline',
  asyncHandler(async (req: CustomerReq, res: Response) => {
    res.json({ success: true, data: await signing.customerDecline(req.params.id, req.body ?? {}, who(req)) });
  })
);
