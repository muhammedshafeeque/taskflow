import { Router } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/ApiError';
import { getSigningView, submitSignature } from './documentSigning.service';

/** Unauthenticated: the signer's personal link token is the credential. */
const router = Router();

router.get(
  '/:token',
  asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: await getSigningView(req.params.token) });
  })
);

router.post(
  '/:token',
  asyncHandler(async (req, res) => {
    const body = (req.body ?? {}) as { action?: unknown; signatureName?: string; reason?: string };
    // Only an explicit sign or decline counts; anything else records nothing (AUT-216).
    if (body.action !== 'sign' && body.action !== 'decline') throw new ApiError(400, 'Choose sign or decline');
    const data = await submitSignature(
      req.params.token,
      { action: body.action, signatureName: body.signatureName, reason: body.reason },
      { ip: req.ip, userAgent: req.get('user-agent') ?? undefined }
    );
    res.json({ success: true, data });
  })
);

export const publicSigningRoutes = router;
