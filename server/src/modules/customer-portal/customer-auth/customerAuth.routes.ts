import { authLimiter } from '../../../middleware/rateLimit';
import { Router } from 'express';
import { customerAuthMiddleware } from '../middleware/customerAuth.middleware';
import * as customerAuthController from './customerAuth.controller';
import * as portalTwoFactor from './portalTwoFactor';

const router = Router();

// Public routes
router.post('/forgot-password', authLimiter, ...customerAuthController.forgotPassword);
router.post('/reset-password', authLimiter, ...customerAuthController.resetPassword);
// The code step of a portal sign-in with two-factor on (AUT-176).
router.post('/2fa/verify', authLimiter, portalTwoFactor.verify);

// Protected routes
router.get('/me', customerAuthMiddleware, ...customerAuthController.getMe);
// The company brand the portal shows: the name, logo and colour of the company serving this customer (AUT-247).
router.get('/brand', customerAuthMiddleware, ...customerAuthController.getBrand);
router.patch('/me', customerAuthMiddleware, ...customerAuthController.updateMe);
router.patch('/change-password', customerAuthMiddleware, ...customerAuthController.changePassword);
// Two-factor for portal users (AUT-176).
router.get('/2fa', customerAuthMiddleware, portalTwoFactor.status);
router.post('/2fa/setup', customerAuthMiddleware, portalTwoFactor.setup);
router.post('/2fa/confirm', authLimiter, customerAuthMiddleware, portalTwoFactor.confirm);
router.post('/2fa/disable', authLimiter, customerAuthMiddleware, portalTwoFactor.disable);
router.post('/2fa/recovery-codes', authLimiter, customerAuthMiddleware, portalTwoFactor.recoveryCodes);
// Passkeys for portal users (AUT-323). Signing in with one uses the staff sign-in routes, which tell the two apart.
router.get('/passkeys', customerAuthMiddleware, portalTwoFactor.passkeyList);
router.post('/passkeys/options', customerAuthMiddleware, portalTwoFactor.passkeyOptions);
router.post('/passkeys', authLimiter, customerAuthMiddleware, portalTwoFactor.passkeyRegister);
router.patch('/passkeys/:id', customerAuthMiddleware, portalTwoFactor.passkeyRename);
router.delete('/passkeys/:id', customerAuthMiddleware, portalTwoFactor.passkeyRemove);
router.patch('/organisation/two-factor', customerAuthMiddleware, portalTwoFactor.setOrganisationRequirement);

export const customerAuthRoutes = router;
