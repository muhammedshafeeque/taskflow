import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as ctrl from './procurement.controller';
import { singleFile } from '../uploads/singleFile';

const P = TASK_FLOW_PERMISSIONS.TASKFLOW.PROCUREMENT;

const readAny = [P.DASHBOARD.READ, P.VENDOR.LIST, P.PO.LIST, P.LICENSE.LIST];
const vendorList = [P.VENDOR.LIST, P.VENDOR.MANAGE, P.DASHBOARD.READ, P.PO.LIST];
const vendorManage = [P.VENDOR.MANAGE];
const poList = [P.PO.LIST, P.PO.CREATE, P.PO.APPROVE, P.PO.MANAGE, P.DASHBOARD.READ];
const poCreate = [P.PO.CREATE, P.PO.MANAGE];
const poManage = [P.PO.MANAGE];
const poTransition = [P.PO.MANAGE, P.PO.APPROVE, P.PO.CREATE];
const settingsRead = [...poList, P.SETTINGS.READ, P.SETTINGS.MANAGE];
const settingsManage = [P.SETTINGS.MANAGE, P.PO.MANAGE];

const router = Router();
router.use(authMiddleware);

router.get('/dashboard', requireAnyPermission(readAny), asyncHandler(ctrl.getDashboard));
router.get('/settings', requireAnyPermission(settingsRead), asyncHandler(ctrl.getSettings));
router.put('/settings', requireAnyPermission(settingsManage), asyncHandler(ctrl.updateSettings));
router.get('/approvers', requireAnyPermission(settingsManage), asyncHandler(ctrl.listApprovers));

router.get('/vendors', requireAnyPermission(vendorList), asyncHandler(ctrl.listVendors));
router.post('/vendors', requireAnyPermission(vendorManage), asyncHandler(ctrl.createVendor));
// Vendor records (AUT-200): 360, edit, deactivate, bank accounts, documents, approval.
router.get('/vendors/:id', requireAnyPermission(vendorList), asyncHandler(ctrl.getVendor));
router.patch('/vendors/:id', requireAnyPermission(vendorManage), asyncHandler(ctrl.updateVendor));
router.post('/vendors/:id/deactivate', requireAnyPermission(vendorManage), asyncHandler(ctrl.deactivateVendor));
router.post('/vendors/:id/reactivate', requireAnyPermission(vendorManage), asyncHandler(ctrl.reactivateVendor));
router.post('/vendors/:id/bank-accounts', requireAnyPermission(vendorManage), asyncHandler(ctrl.addVendorBankAccount));
router.delete('/vendors/:id/bank-accounts/:bankId', requireAnyPermission(vendorManage), asyncHandler(ctrl.removeVendorBankAccount));
router.get('/vendors/:id/bank-accounts/:bankId/reveal', requireAnyPermission(vendorManage), asyncHandler(ctrl.revealVendorBankAccount));
router.post('/vendors/:id/documents', requireAnyPermission(vendorManage), singleFile(), asyncHandler(ctrl.addVendorDocument));
router.delete('/vendors/:id/documents/:docId', requireAnyPermission(vendorManage), asyncHandler(ctrl.removeVendorDocument));
router.get('/vendors/:id/documents/:docId/file', requireAnyPermission(vendorList), asyncHandler(ctrl.vendorDocumentFile));
router.post('/vendors/:id/submit', requireAnyPermission(vendorManage), asyncHandler(ctrl.submitVendor));
router.post('/vendors/:id/decision', requireAnyPermission([P.VENDOR.APPROVE, P.VENDOR.MANAGE]), asyncHandler(ctrl.decideVendor));

router.get('/pos', requireAnyPermission(poList), asyncHandler(ctrl.listPurchaseOrders));
router.post('/pos', requireAnyPermission(poCreate), asyncHandler(ctrl.createPurchaseOrder));
router.patch('/pos/:id', requireAnyPermission(poManage), asyncHandler(ctrl.updatePurchaseOrder));
router.patch('/pos/:id/status', requireAnyPermission(poTransition), asyncHandler(ctrl.transitionPurchaseOrder));
// Goods received line by line (AUT-199).
router.post('/pos/:id/receipts', requireAnyPermission(poManage), asyncHandler(ctrl.receivePurchaseOrder));
// What follows rejected items (AUT-331): close short, return to the vendor, and a vendor credit from the return.
router.post('/pos/:id/close-short', requireAnyPermission(poManage), asyncHandler(ctrl.closePurchaseOrderShort));
router.post('/pos/:id/returns', requireAnyPermission(poManage), asyncHandler(ctrl.returnToVendor));
// The credit goes into the books, so it needs the right to manage bills as well as POs.
router.post('/pos/:id/returns/:returnId/credit', requireAnyPermission(poManage), requireAnyPermission([TASK_FLOW_PERMISSIONS.TASKFLOW.ACCOUNTS.BILL.MANAGE]), asyncHandler(ctrl.creditForReturn));
// Finish making assets after a receipt that stopped part-way (AUT-203).
router.post('/pos/:id/provision', requireAnyPermission(poManage), asyncHandler(ctrl.retryProvisioning));
router.delete('/pos/:id', requireAnyPermission(poManage), asyncHandler(ctrl.deletePurchaseOrder));
// Budget left on the PO's project or department, the PO as a PDF, and sending it to the vendor (AUT-201).
router.get('/pos/:id/budget', requireAnyPermission(poList), asyncHandler(ctrl.purchaseOrderBudget));
router.get('/pos/:id/pdf', requireAnyPermission(poList), asyncHandler(ctrl.purchaseOrderPdf));
router.post('/pos/:id/send', requireAnyPermission(poManage), asyncHandler(ctrl.sendPurchaseOrder));

// Purchase requests raised from Me, with vendor quotes, turned into POs (AUT-201).
router.get('/requests', requireAnyPermission(poList), asyncHandler(ctrl.listRequests));
router.get('/requests/:id', requireAnyPermission(poList), asyncHandler(ctrl.getRequest));
router.post('/requests/:id/quotes', requireAnyPermission(poCreate), singleFile(), asyncHandler(ctrl.addQuote));
router.get('/requests/:id/quotes/:quoteId/file', requireAnyPermission(poList), asyncHandler(ctrl.quoteFile));
router.get('/pos/:id/quote-file', requireAnyPermission(poList), asyncHandler(ctrl.poQuoteFile));
router.delete('/requests/:id/quotes/:quoteId', requireAnyPermission(poCreate), asyncHandler(ctrl.removeQuote));
router.post('/requests/:id/choose', requireAnyPermission(poCreate), asyncHandler(ctrl.chooseQuote));
router.post('/requests/:id/reject', requireAnyPermission(poCreate), asyncHandler(ctrl.rejectRequest));
router.post('/requests/:id/convert', requireAnyPermission(poCreate), asyncHandler(ctrl.convertRequest));

export const procurementRoutes = router;
