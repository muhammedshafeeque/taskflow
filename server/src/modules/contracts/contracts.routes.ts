import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as ctrl from './contracts.controller';
import { rateLimit } from '../ai/ai.guards';

const C = TASK_FLOW_PERMISSIONS.TASKFLOW.CONTRACTS;
const CRM = TASK_FLOW_PERMISSIONS.TASKFLOW.CRM.CONTRACT;

// Route gates only say "some contract access"; contractAccess.ts decides per kind, field and record (AUT-133).
// SLA permissions reach the SLA policies, not contracts.
const readAny = [
  C.DASHBOARD.READ,
  C.MSA.LIST,
  C.MSA.READ,
  C.RETAINER.LIST,
  C.RENEWAL.READ,
  C.RENEWAL.MANAGE,
  C.MSA.MANAGE,
  C.RETAINER.MANAGE,
  CRM.LIST,
  CRM.READ,
];

const createAny = [C.MSA.MANAGE, C.RETAINER.MANAGE, CRM.CREATE];
const manageAny = [C.MSA.MANAGE, C.RETAINER.MANAGE, C.RENEWAL.MANAGE, CRM.UPDATE];

const deleteAny = [C.MSA.MANAGE, C.RETAINER.MANAGE, CRM.DELETE];

const slaReadAny = [C.SLA.READ, C.SLA.MANAGE, CRM.LIST, CRM.READ];
const slaManageAny = [C.SLA.MANAGE, CRM.UPDATE];

const router = Router();
router.use(authMiddleware);

router.get('/dashboard', requireAnyPermission(readAny), asyncHandler(ctrl.getDashboard));
// Contracted value per customer over time (AUT-297).
router.get('/reports/contracted-value', requireAnyPermission(readAny), asyncHandler(ctrl.contractedValue));

// Workspace rule: activate only once signed (AUT-137).
router.get('/settings', requireAnyPermission(readAny), asyncHandler(ctrl.getSettings));
router.put('/settings', requireAnyPermission([C.MSA.MANAGE, C.RETAINER.MANAGE, CRM.UPDATE]), asyncHandler(ctrl.updateSettings));
// The clause playbook for the AI contract review (AUT-144).
router.get('/review-playbook', requireAnyPermission(readAny), asyncHandler(ctrl.getPlaybook));
router.put('/review-playbook', requireAnyPermission([C.MSA.MANAGE, C.RETAINER.MANAGE, CRM.UPDATE]), asyncHandler(ctrl.savePlaybook));

router.get('/sla/policies', requireAnyPermission(slaReadAny), asyncHandler(ctrl.listSla));
router.post('/sla/policies', requireAnyPermission(slaManageAny), asyncHandler(ctrl.createSla));
router.patch('/sla/policies/:id', requireAnyPermission(slaManageAny), asyncHandler(ctrl.updateSla));

router.get('/', requireAnyPermission(readAny), asyncHandler(ctrl.list));
router.post('/', requireAnyPermission(createAny), asyncHandler(ctrl.create));
router.get('/:id/burn-down', requireAnyPermission(readAny), asyncHandler(ctrl.burnDown));
router.get('/:id', requireAnyPermission(readAny), asyncHandler(ctrl.getById));
router.patch('/:id', requireAnyPermission(manageAny), asyncHandler(ctrl.update));
router.post('/:id/submit-for-approval', requireAnyPermission(manageAny), asyncHandler(ctrl.submitForApproval));
router.delete('/:id', requireAnyPermission(deleteAny), asyncHandler(ctrl.remove));

// Agreement versions, signers and signing (AUT-137). The controller checks full edit rights on the contract's kind.
router.get('/:id/signatory-candidates', requireAnyPermission(manageAny), asyncHandler(ctrl.signatoryCandidates));
router.post('/:id/documents', requireAnyPermission(manageAny), asyncHandler(ctrl.addDocument));
router.put('/:id/signatories', requireAnyPermission(manageAny), asyncHandler(ctrl.setSignatories));
router.post('/:id/signing/send', requireAnyPermission(manageAny), asyncHandler(ctrl.sendForSignature));
router.post('/:id/signing/remind', requireAnyPermission(manageAny), asyncHandler(ctrl.remindSigner));
router.post('/:id/signing/cancel', requireAnyPermission(manageAny), asyncHandler(ctrl.cancelSignature));
router.post('/:id/signing/countersign', requireAnyPermission(manageAny), asyncHandler(ctrl.countersign));
router.post('/:id/signed-outside', requireAnyPermission(manageAny), asyncHandler(ctrl.signedOutside));

// Amendments and change orders (AUT-138).
router.post('/:id/amendments', requireAnyPermission(manageAny), asyncHandler(ctrl.createAmendment));
router.post('/:id/amendments/:amendmentId/approve', requireAnyPermission(manageAny), asyncHandler(ctrl.approveAmendment));
router.post('/:id/amendments/:amendmentId/cancel', requireAnyPermission(manageAny), asyncHandler(ctrl.cancelAmendment));
// An amendment's own signing round (AUT-296).
router.post('/:id/amendments/:amendmentId/signing/send', requireAnyPermission(manageAny), asyncHandler(ctrl.sendAmendmentForSignature));
router.post('/:id/amendments/:amendmentId/signing/remind', requireAnyPermission(manageAny), asyncHandler(ctrl.remindAmendmentSigner));
router.post('/:id/amendments/:amendmentId/signing/cancel', requireAnyPermission(manageAny), asyncHandler(ctrl.cancelAmendmentSignature));
router.post('/:id/amendments/:amendmentId/signing/countersign', requireAnyPermission(manageAny), asyncHandler(ctrl.countersignAmendment));

// Billing schedule from the contract (AUT-140). The controller checks full edit rights on the contract's kind.
router.post('/:id/billing-schedule/generate', requireAnyPermission(manageAny), asyncHandler(ctrl.generateBillingSchedule));
router.put('/:id/billing-schedule', requireAnyPermission(manageAny), asyncHandler(ctrl.setBillingSchedule));
router.put('/:id/overage-rate', requireAnyPermission(manageAny), asyncHandler(ctrl.setOverageRate));
router.put('/:id/hours-sources', requireAnyPermission(manageAny), asyncHandler(ctrl.setHoursSources));
// Obligations, SLA credit rules, the monthly SLA report and service credits (AUT-143).
router.get('/:id/obligations', requireAnyPermission(readAny), asyncHandler(ctrl.getObligations));
router.put('/:id/obligations', requireAnyPermission(manageAny), asyncHandler(ctrl.setObligations));
router.post('/:id/obligations/:obligationId/done', requireAnyPermission(manageAny), asyncHandler(ctrl.markObligationDone));
router.put('/:id/sla-credit-rules', requireAnyPermission(manageAny), asyncHandler(ctrl.setSlaCreditRules));
router.get('/:id/sla-report', requireAnyPermission(readAny), asyncHandler(ctrl.getSlaReport));
router.post('/:id/sla-credits', requireAnyPermission(manageAny), asyncHandler(ctrl.recordSlaCredit));
router.post('/:id/sla-credits/:creditId/apply', requireAnyPermission(manageAny), asyncHandler(ctrl.applySlaCredit));
router.post('/:id/sla-credits/:creditId/waive', requireAnyPermission(manageAny), asyncHandler(ctrl.waiveSlaCredit));
// AI contract review of an agreement version (AUT-144); terms reach the contract only when a person applies them.
router.get('/:id/reviews', requireAnyPermission(readAny), asyncHandler(ctrl.listReviews));
router.post('/:id/reviews', requireAnyPermission(manageAny), rateLimit, asyncHandler(ctrl.reviewDocument));
router.post('/:id/reviews/:reviewId/apply', requireAnyPermission(manageAny), asyncHandler(ctrl.applyReviewTerms));

export const contractsRoutes = router;
