import { Router } from 'express';
import { asyncHandler } from '../../../utils/asyncHandler';
import { ApiError } from '../../../utils/ApiError';
import { declineByLink, getForLink, signByLink } from './contractSigning.service';

/**
 * Unauthenticated: a customer signer with no portal account signs a contract through their personal emailed
 * link (AUT-295). The link's token is the credential; only its hash is stored.
 */
const router = Router();

router.get(
  '/:token',
  asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ success: true, data: await getForLink(req.params.token) });
  })
);

router.post(
  '/:token',
  asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const meta = { ip: req.ip, userAgent: req.get('user-agent') ?? undefined };
    // Only an explicit sign or decline counts.
    if (body.action === 'sign') return void res.json({ success: true, data: await signByLink(req.params.token, body, meta) });
    if (body.action === 'decline') return void res.json({ success: true, data: await declineByLink(req.params.token, body, meta) });
    throw new ApiError(400, 'Choose sign or decline');
  })
);

export const contractLinkSigningRoutes = router;
