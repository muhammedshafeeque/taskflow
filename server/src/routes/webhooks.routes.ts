import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler';
import { handleAccountWebhook, handleServerKeyWebhook } from '../modules/billing/payments.service';
import { handleGithubWebhook } from '../modules/integrations/github/githubWebhook.service';
import { azureDevOpsWebhookHandler } from './webhooks.controller';

const router = Router();

type RawRequest = Request & { rawBody?: Buffer };

// Payment providers call these directly; authenticity comes from the HMAC signature of that account (AUT-249).
// Each workspace payment account has its own address; payments that can't be applied are logged and answered 200
// so the provider doesn't keep retrying them.
router.post(
  '/payments/account/:webhookId',
  asyncHandler(async (req: RawRequest, res: Response) => {
    const result = await handleAccountWebhook(String(req.params.webhookId), req.rawBody, (name) => req.header(name));
    res.json({ received: true, applied: result.applied });
  })
);
// The old shared addresses, signed with the server's own keys: only for the workspace in PAYMENTS_ENV_WORKSPACE_ID.
router.post(
  '/payments/razorpay',
  asyncHandler(async (req: RawRequest, res: Response) => {
    const result = await handleServerKeyWebhook('razorpay', req.rawBody, (name) => req.header(name));
    res.json({ received: true, applied: result.applied });
  })
);
router.post(
  '/github',
  asyncHandler(async (req: RawRequest, res: Response) => {
    const data = await handleGithubWebhook(req.rawBody, req.header('x-github-event'), req.header('x-hub-signature-256'));
    res.json({ success: true, data });
  })
);
router.post(
  '/payments/stripe',
  asyncHandler(async (req: RawRequest, res: Response) => {
    const result = await handleServerKeyWebhook('stripe', req.rawBody, (name) => req.header(name));
    res.json({ received: true, applied: result.applied });
  })
);

router.post('/azure-devops/:projectId', azureDevOpsWebhookHandler);

export const webhooksRoutes = router;
