import { Router, type Request, type Response } from 'express';
import { describeBody } from '../../middleware/validate';
import { hrmsBodies } from '../../shared/routeBodies';
import { ApiError } from '../../utils/ApiError';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import * as payroll from './payroll.service';
import * as closedPeriod from './closedPeriod';
import * as resignation from './resignation.service';
import { toOrgOid } from '../crm/crmWorkspace';
import { hrPeopleRouter } from './hrPeople.routes';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireAnyPermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as ctrl from './hrms.controller';
import * as jobChanges from './jobChange.service';
import * as compOff from './compOff.service';
import * as shifts from './shifts.service';
import * as overtime from './overtime.service';
import * as punches from './punches.service';
import * as employeeImport from './employeeImport.service';
import * as statutoryRules from './statutoryRules.service';
import * as bank from './bankPayments.service';
import * as probation from './probation.service';
import * as employeeDocs from './employeeDocuments.service';
import * as training from './training.service';
import * as cases from './cases.service';
import * as loans from './loans.service';
import * as settlements from './settlement.service';
import * as attendanceRequests from './attendanceRequests.service';
import * as myDetails from './myDetails.service';
import * as letters from './letters.service';
import * as taxPlanning from './taxPlanning.service';
import * as orgPlanning from './orgPlanning.service';
import * as payslipDelivery from './payslipDelivery.service';
import * as surveys from './surveys.service';
import { aiActor, rateLimit } from '../ai/ai.guards';
import { minGroupSize, setMinGroupSize } from './groupSize';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { logAudit } from '../auditLogs/logAudit';
import { singleFile, uploadedFile } from '../uploads/singleFile';
import { sendStoredFile } from '../uploads/files.service';
import { payAccessFor } from './payAccess';
import { Role } from '../roles/role.model';
import { grantActorOf } from '../auth/grantGuard';
import { assertReaches, assertReachesEveryone, reachFor, scopeLevel } from './dataScope';
import { requestAccountFor } from './accountLink';
import { requireWorkspaceId } from '../crm/crmWorkspace';
import * as hrQuestions from '../me/assistant/assistant.service';

const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
const toOrgOidOf = (req: { activeOrganizationId?: string }) => toOrgOid(requireWorkspaceId(req.activeOrganizationId));

const readAny = [
  H.DASHBOARD.READ,
  H.EMPLOYEE.LIST,
  H.ATTENDANCE.READ,
  H.LEAVE.READ,
  H.PAYROLL.READ,
];
const empManage = [H.EMPLOYEE.CREATE, H.EMPLOYEE.UPDATE];
const empList = [H.EMPLOYEE.LIST, H.EMPLOYEE.READ, H.DASHBOARD.READ];
const leaveRead = [H.LEAVE.READ, H.LEAVE.MANAGE, H.DASHBOARD.READ];
const leaveManage = [H.LEAVE.MANAGE];
const attRead = [H.ATTENDANCE.READ, H.ATTENDANCE.MANAGE, H.DASHBOARD.READ];
const attManage = [H.ATTENDANCE.MANAGE];
const payrollRead = [H.PAYROLL.READ, H.PAYROLL.MANAGE, H.PAYROLL.APPROVE];

const router = Router();
router.use(authMiddleware);

router.get('/dashboard', requireAnyPermission(readAny), asyncHandler(ctrl.getDashboard));

router.get('/employees', requireAnyPermission(empList), asyncHandler(ctrl.listEmployees));
router.post('/employees', requireAnyPermission(empManage), describeBody(hrmsBodies.createEmployee), asyncHandler(ctrl.createEmployee));
// Many people at once from a CSV file (AUT-102): preview, then import.
router.get('/employees/imports', requireAnyPermission([H.EMPLOYEE.CREATE]), asyncHandler(async (req: Request, res: Response) => {
  assertReachesEveryone(await reachFor(req as never, 'hr'), 'The import history');
  res.json({ success: true, data: await employeeImport.listEmployeeImports((req as ScopedReq).activeOrganizationId) });
}));
router.post('/employees/import/preview', requireAnyPermission([H.EMPLOYEE.CREATE]), asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await employeeImport.previewEmployeeImport((req as ScopedReq).activeOrganizationId, req.body ?? {}, grantActorOf(req), await reachFor(req as never, 'hr')) });
}));
router.post('/employees/import', requireAnyPermission([H.EMPLOYEE.CREATE]), asyncHandler(async (req: Request, res: Response) => {
  res.status(201).json({ success: true, data: await employeeImport.importEmployees((req as ScopedReq).activeOrganizationId, req.body ?? {}, grantActorOf(req), await reachFor(req as never, 'hr')) });
}));
router.patch('/employees/:id', requireAnyPermission(empManage), describeBody(hrmsBodies.updateEmployee), asyncHandler(ctrl.updateEmployee));
router.delete('/employees/:id', requireAnyPermission([H.EMPLOYEE.UPDATE]), asyncHandler(ctrl.deleteEmployee));
router.post('/employees/:id/restore', requireAnyPermission([H.EMPLOYEE.UPDATE]), asyncHandler(ctrl.restoreEmployee));

router.get('/employees/:id/open-work', requireAnyPermission([H.EMPLOYEE.UPDATE]), asyncHandler(ctrl.getOpenWork));
router.post('/employees/:id/reassign', requireAnyPermission([H.EMPLOYEE.UPDATE]), asyncHandler(ctrl.reassignWork));
router.post('/employees/:id/return-items', requireAnyPermission([H.EMPLOYEE.UPDATE]), asyncHandler(ctrl.returnItems));

router.get('/leave', requireAnyPermission(leaveRead), asyncHandler(ctrl.listLeave));
router.post('/leave', requireAnyPermission(leaveManage), asyncHandler(ctrl.createLeave));
router.patch('/leave/:id/decision', requireAnyPermission(leaveManage), asyncHandler(ctrl.decideLeave));

// Comp-off claims (AUT-55): earned for weekends and holidays worked, decided like leave.
type ScopedReq = Request & { user?: { id: string; permissions?: string[] }; activeOrganizationId?: string };

// Questions people sent to HR from Me (AUT-116), within HR reach.
const answerer = async (req: ScopedReq) => ({ orgId: requireWorkspaceId(req.activeOrganizationId), userId: req.user!.id, reach: await reachFor(req as never, 'hr') });
router.get('/questions', requireAnyPermission([hrQuestions.ANSWER_PERMISSION]), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await hrQuestions.listQuestions(await answerer(req), req.query as Record<string, string>) });
}));
router.post('/questions/:id/answer', requireAnyPermission([hrQuestions.ANSWER_PERMISSION]), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await hrQuestions.answerQuestion(await answerer(req), req.params.id, req.body ?? {}) });
}));
router.get(
  '/comp-off',
  requireAnyPermission(leaveRead),
  asyncHandler(async (req: ScopedReq, res: Response) => {
    res.json({ success: true, data: await compOff.listCompOff(req.activeOrganizationId, req.query as Record<string, string>, await reachFor(req as never, 'hr')) });
  })
);
router.post(
  '/comp-off',
  requireAnyPermission(leaveManage),
  asyncHandler(async (req: ScopedReq, res: Response) => {
    res.status(201).json({ success: true, data: await compOff.claimCompOff(req.activeOrganizationId, req.body ?? {}, req.user!.id, await reachFor(req as never, 'hr')) });
  })
);
router.patch(
  '/comp-off/:id/decision',
  requireAnyPermission(leaveManage),
  asyncHandler(async (req: ScopedReq, res: Response) => {
    const actor = { userId: req.user!.id, permissions: req.user!.permissions };
    res.json({ success: true, data: await compOff.decideCompOff(req.activeOrganizationId, req.params.id, req.body?.status, actor, { reach: await reachFor(req as never, 'hr') }) });
  })
);

// Overtime (AUT-57): recorded against attendance, approved by the manager or the overtime chain, paid by payroll.
router.get('/overtime', requireAnyPermission(attRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await overtime.listOvertime(req.activeOrganizationId, req.query as Record<string, string>, await reachFor(req as never, 'hr')) });
}));
router.post('/overtime', requireAnyPermission(attManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.status(201).json({ success: true, data: await overtime.claimOvertime(req.activeOrganizationId, req.body ?? {}, req.user!.id, await reachFor(req as never, 'hr')) });
}));
router.patch('/overtime/:id/decision', requireAnyPermission(attManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  const actor = { userId: req.user!.id, permissions: req.user!.permissions };
  res.json({ success: true, data: await overtime.decideOvertime(req.activeOrganizationId, req.params.id, req.body?.status, actor, { reach: await reachFor(req as never, 'hr') }) });
}));

// Clock punches (AUT-58): device / CSV import, late-early-missing flags, and corrections with a reason.
router.get('/punches', requireAnyPermission(attRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await punches.listPunches(req.activeOrganizationId, req.query as Record<string, string>, await reachFor(req as never, 'hr')) });
}));
router.get('/punches/exceptions', requireAnyPermission(attRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await punches.punchExceptions(req.activeOrganizationId, req.query as Record<string, string>, await reachFor(req as never, 'hr')) });
}));
router.get('/punches/imports', requireAnyPermission(attManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await punches.listPunchImports(req.activeOrganizationId) });
}));
router.post('/punches/import/preview', requireAnyPermission(attManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await punches.previewPunchImport(req.activeOrganizationId, req.body ?? {}, await reachFor(req as never, 'hr')) });
}));
router.post('/punches/import', requireAnyPermission(attManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.status(201).json({ success: true, data: await punches.importPunches(req.activeOrganizationId, req.body ?? {}, req.user!.id, await reachFor(req as never, 'hr')) });
}));
router.post('/punches', requireAnyPermission(attManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.status(201).json({ success: true, data: await punches.addPunch(req.activeOrganizationId, req.body ?? {}, req.user!.id, await reachFor(req as never, 'hr')) });
}));
router.patch('/punches/:id', requireAnyPermission(attManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await punches.correctPunch(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id, await reachFor(req as never, 'hr')) });
}));
router.post('/punches/:id/void', requireAnyPermission(attManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await punches.voidPunch(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id, await reachFor(req as never, 'hr')) });
}));

// Attendance corrections and work from home asked for in Me (AUT-183): HR sees and decides them within reach.
router.get('/attendance-requests', requireAnyPermission(attRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await attendanceRequests.listRequests(req.activeOrganizationId, req.query as Record<string, string>, await reachFor(req as never, 'hr')) });
}));
router.post('/attendance-requests/:id/decision', requireAnyPermission(attManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  const actor = { userId: req.user!.id, permissions: req.user!.permissions };
  res.json({ success: true, data: await attendanceRequests.decideRequest(req.activeOrganizationId, req.params.id, req.body?.status, actor, { as: 'hr', note: req.body?.note, reach: await reachFor(req as never, 'hr') }) });
}));
router.get('/attendance-requests/:id/file', requireAnyPermission(attRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  const f = await attendanceRequests.requestFile(req.activeOrganizationId, req.params.id, { userId: req.user!.id, hrReach: await reachFor(req as never, 'hr') });
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));
// Personal details and bank account changes asked for from Me (AUT-184), and HR's own edits.
const detailRead = [H.EMPLOYEE.READ, H.EMPLOYEE.UPDATE, H.SALARY.MANAGE, H.PAYROLL.MANAGE];
const detailDecide = [H.EMPLOYEE.UPDATE, H.SALARY.MANAGE, H.PAYROLL.MANAGE];
router.get('/details/changes', requireAnyPermission(detailRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await myDetails.listChanges(req.activeOrganizationId, req.query as Record<string, string>, await reachFor(req as never, 'hr')) });
}));
router.post('/details/changes/:id/decision', requireAnyPermission(detailDecide), asyncHandler(async (req: ScopedReq, res: Response) => {
  const actor = { userId: req.user!.id, permissions: req.user!.permissions };
  res.json({ success: true, data: await myDetails.decideChange(req.activeOrganizationId, req.params.id, req.body?.status, actor, { as: 'hr', note: req.body?.note, reach: await reachFor(req as never, 'hr') }) });
}));
router.get('/details/changes/:id/proof', requireAnyPermission(detailRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  const f = await myDetails.changeProof(req.activeOrganizationId, req.params.id, { hrReach: await reachFor(req as never, 'hr') });
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));
router.get('/employees/:id/details', requireAnyPermission(detailRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  const reveal = req.query.reveal === '1';
  if (reveal && !userHasPermission(req.user!.permissions ?? [], H.EMPLOYEE.UPDATE)) throw new ApiError(403, 'Seeing ID numbers in full needs the update employee permission');
  res.json({ success: true, data: await myDetails.employeeDetails(req.activeOrganizationId, req.params.id, await reachFor(req as never, 'hr'), { reveal, actorId: req.user!.id }) });
}));
router.put('/employees/:id/details', requireAnyPermission([H.EMPLOYEE.UPDATE]), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await myDetails.hrSetDetail(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id, await reachFor(req as never, 'hr')) });
}));
// HR letters from templates (AUT-185): HR with document rights keeps templates and issues letters.
const letterRead = [H.DOCUMENT.READ, H.DOCUMENT.MANAGE];
const letterManage = [H.DOCUMENT.MANAGE];
const letterActor = (req: ScopedReq) => ({ id: req.user!.id, canSeePay: payAccessFor(req.user!.permissions ?? []).see });
router.get('/letters', requireAnyPermission(letterRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await letters.listLetters(req.activeOrganizationId, req.query as Record<string, string>, await reachFor(req as never, 'hr')) });
}));
router.get('/letters/templates', requireAnyPermission(letterRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await letters.listTemplates(req.activeOrganizationId, { includeArchived: req.query.archived === '1' }) });
}));
router.post('/letters/templates', requireAnyPermission(letterManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.status(201).json({ success: true, data: await letters.saveTemplate(req.activeOrganizationId, null, req.body ?? {}, letterActor(req)) });
}));
router.put('/letters/templates/:id', requireAnyPermission(letterManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await letters.saveTemplate(req.activeOrganizationId, req.params.id, req.body ?? {}, letterActor(req)) });
}));
router.post('/letters/templates/:id/archive', requireAnyPermission(letterManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await letters.archiveTemplate(req.activeOrganizationId, req.params.id, req.user!.id, req.body?.archived !== false) });
}));
router.get('/letters/settings', requireAnyPermission(letterRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await letters.letterSettings(req.activeOrganizationId) });
}));
router.put('/letters/settings', requireAnyPermission(letterManage), singleFile(), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await letters.saveLetterSettings(req.activeOrganizationId, req.body ?? {}, uploadedFile(req as never), req.user!.id) });
}));
router.post('/letters/preview', requireAnyPermission(letterManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await letters.previewLetter(req.activeOrganizationId, req.body ?? {}, letterActor(req), await reachFor(req as never, 'hr')) });
}));
router.post('/letters', requireAnyPermission(letterManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.status(201).json({ success: true, data: await letters.issueLetter(req.activeOrganizationId, req.body ?? {}, letterActor(req), await reachFor(req as never, 'hr')) });
}));
router.post('/letters/:id/reject', requireAnyPermission(letterManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await letters.rejectLetter(req.activeOrganizationId, req.params.id, req.body?.note, req.user!.id, await reachFor(req as never, 'hr')) });
}));
router.post('/letters/:id/revoke', requireAnyPermission(letterManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await letters.revokeLetter(req.activeOrganizationId, req.params.id, req.body?.reason, req.user!.id, await reachFor(req as never, 'hr')) });
}));
router.get('/letters/:id/pdf', requireAnyPermission(letterRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  const f = await letters.letterFile(req.activeOrganizationId, req.params.id, { hrReach: await reachFor(req as never, 'hr') });
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));
// Tax planning (AUT-186): HR with payroll rights sets up the year and checks proofs.
const taxRead = [H.PAYROLL.READ, H.PAYROLL.MANAGE, H.PAYROLL.APPROVE];
const taxManage = [H.PAYROLL.MANAGE];
router.get('/tax/years', requireAnyPermission(taxRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await taxPlanning.listYears(req.activeOrganizationId) });
}));
router.post('/tax/years', requireAnyPermission(taxManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.status(201).json({ success: true, data: await taxPlanning.saveYear(req.activeOrganizationId, null, req.body ?? {}, req.user!.id) });
}));
router.put('/tax/years/:id', requireAnyPermission(taxManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await taxPlanning.saveYear(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id) });
}));
router.get('/tax/years/:id/declarations', requireAnyPermission(taxRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await taxPlanning.listDeclarations(req.activeOrganizationId, req.params.id, req.query as Record<string, string>, await reachFor(req as never, 'hr')) });
}));
router.get('/tax/years/:id/export', requireAnyPermission(taxManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  const out = await taxPlanning.exportYear(req.activeOrganizationId, req.params.id, req.user!.id, await reachFor(req as never, 'hr'));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${out.name.replace(/[^\w.-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.send(out.csv);
}));
router.get('/tax/years/:id/statement/:employeeId', requireAnyPermission(taxRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: { html: await taxPlanning.hrStatementHtml(req.activeOrganizationId, req.params.employeeId, req.params.id, await reachFor(req as never, 'hr')) } });
}));
router.post('/tax/declarations/:id/items/:itemId/review', requireAnyPermission(taxManage), asyncHandler(async (req: ScopedReq, res: Response) => {
  res.json({ success: true, data: await taxPlanning.reviewItem(req.activeOrganizationId, req.params.id, req.params.itemId, req.body ?? {}, req.user!.id, await reachFor(req as never, 'hr')) });
}));
router.get('/tax/declarations/:id/items/:itemId/proofs/:index', requireAnyPermission(taxRead), asyncHandler(async (req: ScopedReq, res: Response) => {
  const f = await taxPlanning.proofFile(req.activeOrganizationId, req.params.id, req.params.itemId, Number(req.params.index) || 0, { hrReach: await reachFor(req as never, 'hr') });
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));
router.get('/attendance', requireAnyPermission(attRead), asyncHandler(ctrl.listAttendance));
router.post('/attendance', requireAnyPermission(attManage), asyncHandler(ctrl.markAttendance));
router.post('/attendance/bulk', requireAnyPermission(attManage), asyncHandler(ctrl.markAttendanceBulk));

// Shifts and the roster (AUT-56). HR with shift rights defines shifts and hands them out within their HR reach;
// anyone who reads attendance or leave sees the roster for the people they reach.
const shiftManage = [H.SHIFT.MANAGE];
const rosterRead = [H.SHIFT.MANAGE, ...attRead, ...leaveRead];
type SR = Request & { activeOrganizationId?: string; user?: { id: string; permissions?: string[] } };
const sok = (res: Response, data: unknown, status = 200) => res.status(status).json({ success: true, data });
router.get('/shifts', requireAnyPermission(rosterRead), asyncHandler(async (req: SR, res) => sok(res, await shifts.listShifts(req.activeOrganizationId, req.query.includeInactive === 'true'))));
router.post('/shifts', requireAnyPermission(shiftManage), asyncHandler(async (req: SR, res) => sok(res, await shifts.createShift(req.activeOrganizationId, req.body ?? {}, req.user!.id), 201)));
router.patch('/shifts/:id', requireAnyPermission(shiftManage), asyncHandler(async (req: SR, res) => sok(res, await shifts.updateShift(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id))));
router.delete('/shifts/:id', requireAnyPermission(shiftManage), asyncHandler(async (req: SR, res) => sok(res, await shifts.deleteShift(req.activeOrganizationId, req.params.id, req.user!.id))));
router.get('/shift-assignments', requireAnyPermission(rosterRead), asyncHandler(async (req: SR, res) =>
  sok(res, await shifts.listAssignments(req.activeOrganizationId, req.query as Record<string, string>, await reachFor(req as never, 'hr')))));
router.post('/shift-assignments', requireAnyPermission(shiftManage), asyncHandler(async (req: SR, res) =>
  sok(res, await shifts.createAssignment(req.activeOrganizationId, req.body ?? {}, req.user!.id, await reachFor(req as never, 'hr')), 201)));
router.patch('/shift-assignments/:id', requireAnyPermission(shiftManage), asyncHandler(async (req: SR, res) =>
  sok(res, await shifts.updateAssignment(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id, await reachFor(req as never, 'hr')))));
router.delete('/shift-assignments/:id', requireAnyPermission(shiftManage), asyncHandler(async (req: SR, res) =>
  sok(res, await shifts.deleteAssignment(req.activeOrganizationId, req.params.id, req.user!.id, await reachFor(req as never, 'hr')))));
router.get('/shift-teams', requireAnyPermission(rosterRead), asyncHandler(async (req: SR, res) => sok(res, await shifts.listShiftTeams(req.activeOrganizationId))));
router.get('/roster', requireAnyPermission(rosterRead), asyncHandler(async (req: SR, res) =>
  sok(res, await shifts.roster(req.activeOrganizationId, req.query as Record<string, string>, await reachFor(req as never, 'hr')))));

// Promotions, transfers, conversions and pay changes (AUT-24).
const J = H.JOB_CHANGE;
type JR = Request & { activeOrganizationId?: string; user?: { id: string; permissions?: string[] } };
const hrReach = (req: JR) => reachFor(req as never, 'hr');
const jok = (res: Response, data: unknown, status = 200) => res.status(status).json({ success: true, data });
router.get('/job-changes', requireAnyPermission([J.REQUEST, J.APPROVE]), asyncHandler(async (req: JR, res) =>
  jok(res, await jobChanges.listJobChanges(req.activeOrganizationId, req.query as Record<string, string>, req.user?.permissions ?? [], await hrReach(req)))));
// Roles a change may propose: names only, and only those someone else could approve (AUT-95).
router.get('/job-changes/roles', requireAnyPermission([J.REQUEST]), asyncHandler(async (req: JR, res) =>
  jok(res, await jobChanges.proposableRoles(req.activeOrganizationId, req.query.employeeId, grantActorOf(req).id, await hrReach(req)))));
router.post('/job-changes', requireAnyPermission([J.REQUEST]), asyncHandler(async (req: JR, res) =>
  jok(res, await jobChanges.requestJobChange(req.activeOrganizationId, req.body ?? {}, grantActorOf(req), await hrReach(req)), 201)));
router.post('/job-changes/:id/decision', requireAnyPermission([J.APPROVE]), asyncHandler(async (req: JR, res) =>
  jok(res, await jobChanges.decideJobChange(req.activeOrganizationId, req.params.id, req.body?.decision, req.body?.note, grantActorOf(req), await hrReach(req)))));
router.post('/job-changes/:id/cancel', requireAnyPermission([J.REQUEST, J.APPROVE]), asyncHandler(async (req: JR, res) =>
  jok(res, await jobChanges.cancelJobChange(req.activeOrganizationId, req.params.id, grantActorOf(req), await hrReach(req)))));
router.get('/employees/:id/history', requireAnyPermission([H.EMPLOYEE.READ, H.EMPLOYEE.LIST, J.REQUEST, J.APPROVE]), asyncHandler(async (req: JR, res) =>
  jok(res, await jobChanges.employeeHistory(req.activeOrganizationId, req.params.id, req.user?.permissions ?? [], await hrReach(req)))));

// Employees' bank details (AUT-60): pay rights only, within HR reach; full numbers on request, every look audited.
const payPeople = [H.SALARY.READ, H.SALARY.MANAGE, H.PAYROLL.READ, H.PAYROLL.MANAGE];
type BR = Request & { activeOrganizationId?: string; user?: { id: string; permissions?: string[] } };
const bankOk = (res: Response, data: unknown) => res.json({ success: true, data });
router.get('/bank-details', requireAnyPermission(payPeople), asyncHandler(async (req: BR, res: Response) =>
  bankOk(res, await bank.listBankDetails(req.activeOrganizationId, payAccessFor(req.user?.permissions ?? []), await reachFor(req as never, 'hr')))));
router.get('/employees/:id/bank-details', requireAnyPermission(payPeople), asyncHandler(async (req: BR, res: Response) =>
  bankOk(res, await bank.getBankDetails(req.activeOrganizationId, req.params.id, payAccessFor(req.user?.permissions ?? []), req.user!.id, await reachFor(req as never, 'hr')))));
router.put('/employees/:id/bank-details', requireAnyPermission(payPeople), asyncHandler(async (req: BR, res: Response) =>
  bankOk(res, await bank.setBankDetails(req.activeOrganizationId, req.params.id, req.body ?? {}, payAccessFor(req.user?.permissions ?? []), req.user!.id, await reachFor(req as never, 'hr')))));
/** AUT-270: bank and branch for an IFSC, from this server's lists only (no outside service is asked). */
router.get('/bank-details/ifsc/:code', requireAnyPermission(payPeople), asyncHandler(async (req: BR, res: Response) =>
  bankOk(res, await (await import('./ifsc')).lookupIfsc(req.params.code))));
router.delete('/employees/:id/bank-details', requireAnyPermission(payPeople), asyncHandler(async (req: BR, res: Response) =>
  bankOk(res, await bank.deleteBankDetails(req.activeOrganizationId, req.params.id, payAccessFor(req.user?.permissions ?? []), req.user!.id, await reachFor(req as never, 'hr')))));

// Probation (AUT-61): who is on it, and confirming (a job change), extending or ending it. The service checks the
// right for each outcome; the person's own manager decides through Me → My team.
router.get('/probation', requireAnyPermission([H.EMPLOYEE.LIST, H.EMPLOYEE.READ, H.EMPLOYEE.UPDATE, J.REQUEST, J.APPROVE]), asyncHandler(async (req: JR, res) =>
  jok(res, await probation.listProbations(req.activeOrganizationId, await hrReach(req)))));
router.post('/employees/:id/probation/confirm', requireAnyPermission([J.REQUEST]), asyncHandler(async (req: JR, res) =>
  jok(res, await probation.confirmProbation(req.activeOrganizationId, req.params.id, req.body ?? {}, grantActorOf(req), await hrReach(req)), 201)));
router.post('/employees/:id/probation/extend', requireAnyPermission([J.REQUEST]), asyncHandler(async (req: JR, res) =>
  jok(res, await probation.extendProbation(req.activeOrganizationId, req.params.id, req.body ?? {}, grantActorOf(req), await hrReach(req)))));
router.post('/employees/:id/probation/end', requireAnyPermission([H.EMPLOYEE.UPDATE]), asyncHandler(async (req: JR, res) =>
  jok(res, await probation.endProbation(req.activeOrganizationId, req.params.id, req.body ?? {}, grantActorOf(req), await hrReach(req)))));

// Employee documents (AUT-63). The service checks read / manage / sensitive and reach; files come back only here.
const DOC = H.DOCUMENT;
const docRead = [DOC.READ, DOC.MANAGE];
const viewer = (req: JR) => ({ id: req.user!.id, permissions: req.user?.permissions ?? [] });
router.get('/documents', requireAnyPermission(docRead), asyncHandler(async (req: JR, res) =>
  jok(res, await employeeDocs.listDocuments(req.activeOrganizationId, req.query as Record<string, string>, viewer(req), await hrReach(req)))));
router.get('/employees/:id/documents', requireAnyPermission(docRead), asyncHandler(async (req: JR, res) =>
  jok(res, await employeeDocs.employeeDocuments(req.activeOrganizationId, req.params.id, viewer(req), await hrReach(req)))));
router.post('/employees/:id/documents', requireAnyPermission([DOC.MANAGE]), singleFile(), asyncHandler(async (req: JR, res) =>
  jok(res, await employeeDocs.addDocument(req.activeOrganizationId, req.params.id, req.body ?? {}, uploadedFile(req), viewer(req), await hrReach(req)), 201)));
router.post('/employees/:id/documents/request', requireAnyPermission([DOC.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await employeeDocs.requestDocument(req.activeOrganizationId, req.params.id, req.body ?? {}, viewer(req), await hrReach(req)), 201)));
router.patch('/documents/:docId', requireAnyPermission([DOC.MANAGE]), singleFile(), asyncHandler(async (req: JR, res) =>
  jok(res, await employeeDocs.updateDocument(req.activeOrganizationId, req.params.docId, req.body ?? {}, uploadedFile(req), viewer(req), await hrReach(req)))));
router.post('/documents/:docId/review', requireAnyPermission([DOC.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await employeeDocs.reviewDocument(req.activeOrganizationId, req.params.docId, req.body ?? {}, viewer(req), await hrReach(req)))));
router.delete('/documents/:docId', requireAnyPermission([DOC.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await employeeDocs.deleteDocument(req.activeOrganizationId, req.params.docId, viewer(req), await hrReach(req)))));
router.get('/documents/:docId/file', requireAnyPermission(docRead), asyncHandler(async (req: JR, res) => {
  const f = await employeeDocs.documentFile(req.activeOrganizationId, req.params.docId, viewer(req), await hrReach(req));
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));

// Training records (AUT-64). The service checks read / manage and HR reach.
const TR = H.TRAINING;
const trRead = [TR.READ, TR.MANAGE];
router.post('/employees/:id/account-request', requireAnyPermission([H.EMPLOYEE.UPDATE]), asyncHandler(async (req: JR, res) => {
  assertReaches(await hrReach(req), req.params.id);
  jok(res, await requestAccountFor(requireWorkspaceId(req.activeOrganizationId), req.params.id, req.body?.roleId || undefined, req.user!.id));
}));
router.post('/trainings/:id/assign', requireAnyPermission([TR.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await training.assignTraining(req.activeOrganizationId, req.params.id, req.body ?? {}, viewer(req), await hrReach(req)))));
router.get('/trainings', requireAnyPermission(trRead), asyncHandler(async (req: JR, res) =>
  jok(res, await training.listTrainings(req.activeOrganizationId, viewer(req), await hrReach(req)))));
router.get('/trainings/audience-options', requireAnyPermission(trRead), asyncHandler(async (req: JR, res) =>
  jok(res, await training.trainingAudienceOptions(req.activeOrganizationId, req.user?.permissions ?? []))));
router.get('/trainings/mandatory-gaps', requireAnyPermission(trRead), asyncHandler(async (req: JR, res) =>
  jok(res, await training.mandatoryMatrix(req.activeOrganizationId, req.query as Record<string, string>, viewer(req), await hrReach(req)))));
router.post('/trainings', requireAnyPermission([TR.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await training.saveTraining(req.activeOrganizationId, null, req.body ?? {}, viewer(req)), 201)));
router.get('/trainings/:id', requireAnyPermission(trRead), asyncHandler(async (req: JR, res) =>
  jok(res, await training.getTraining(req.activeOrganizationId, req.params.id, viewer(req), await hrReach(req)))));
router.patch('/trainings/:id', requireAnyPermission([TR.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await training.saveTraining(req.activeOrganizationId, req.params.id, req.body ?? {}, viewer(req)))));
router.post('/trainings/:id/completions', requireAnyPermission([TR.MANAGE]), singleFile(), asyncHandler(async (req: JR, res) =>
  jok(res, await training.recordCompletion(req.activeOrganizationId, req.params.id, req.body ?? {}, uploadedFile(req), viewer(req), await hrReach(req)), 201)));
router.post('/training-completions/:id/remove', requireAnyPermission([TR.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await training.removeCompletion(req.activeOrganizationId, req.params.id, req.body ?? {}, viewer(req), await hrReach(req)))));
router.get('/training-completions/:id/certificate', requireAnyPermission(trRead), asyncHandler(async (req: JR, res) => {
  const f = await training.certificateFile(req.activeOrganizationId, req.params.id, viewer(req), await hrReach(req));
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));

// Warnings and grievances (AUT-65). Managers may record warnings for their own reports, so the service decides who
// may do what; every view and change is audited there.
router.get('/cases/warnings', asyncHandler(async (req: JR, res) =>
  jok(res, await cases.listWarnings(req.activeOrganizationId, req.query as Record<string, string>, viewer(req), await hrReach(req)))));
router.post('/cases/warnings', singleFile(), asyncHandler(async (req: JR, res) =>
  jok(res, await cases.issueWarning(req.activeOrganizationId, req.body ?? {}, uploadedFile(req), viewer(req), await hrReach(req)), 201)));
router.post('/cases/warnings/:id/withdraw', asyncHandler(async (req: JR, res) =>
  jok(res, await cases.withdrawWarning(req.activeOrganizationId, req.params.id, req.body ?? {}, viewer(req), await hrReach(req)))));
router.get('/cases/warnings/:id/letter', asyncHandler(async (req: JR, res) => {
  const f = await cases.warningFile(req.activeOrganizationId, req.params.id, viewer(req), await hrReach(req));
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));
router.get('/cases/grievances', asyncHandler(async (req: JR, res) =>
  jok(res, await cases.listGrievances(req.activeOrganizationId, req.query as Record<string, string>, viewer(req), await hrReach(req)))));
router.get('/cases/grievances/:id', asyncHandler(async (req: JR, res) =>
  jok(res, await cases.getGrievance(req.activeOrganizationId, req.params.id, viewer(req), await hrReach(req)))));
router.patch('/cases/grievances/:id', asyncHandler(async (req: JR, res) =>
  jok(res, await cases.updateGrievance(req.activeOrganizationId, req.params.id, req.body ?? {}, viewer(req), await hrReach(req)))));

// Salary advances and employee loans (AUT-187): pay rights to see them, payroll approvers to decide, payroll managers
// to pay out and change recovery. The service checks HR reach and that nobody decides their own.
const loanRead = [H.PAYROLL.READ, H.PAYROLL.MANAGE, H.PAYROLL.APPROVE, H.SALARY.READ, H.SALARY.MANAGE];
router.get('/loans', requireAnyPermission(loanRead), asyncHandler(async (req: JR, res) =>
  jok(res, await loans.listLoans(req.activeOrganizationId, req.query as Record<string, string>, await hrReach(req)))));
router.post('/loans', requireAnyPermission([H.PAYROLL.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await loans.requestLoan(req.activeOrganizationId, req.body ?? {}, req.user!.id, await hrReach(req)), 201)));
router.post('/loans/:id/decision', requireAnyPermission([H.PAYROLL.APPROVE, H.PAYROLL.MANAGE]), asyncHandler(async (req: JR, res) => {
  const b = req.body ?? {};
  // Approving or rejecting needs the approve payroll right; a payroll manager may only cancel.
  if (b.status !== 'cancelled' && !userHasPermission(req.user?.permissions ?? [], H.PAYROLL.APPROVE)) {
    throw new ApiError(403, 'Approving or rejecting advances and loans needs the approve payroll permission');
  }
  jok(res, await loans.decideLoan(req.activeOrganizationId, req.params.id, b.status, { userId: req.user!.id, permissions: req.user?.permissions }, { instalments: b.instalments, interestRate: b.interestRate, note: b.note }, await hrReach(req)));
}));
router.post('/loans/:id/payout', requireAnyPermission([H.PAYROLL.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await loans.recordPayout(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id, await hrReach(req)))));
router.post('/loans/:id/recovery', requireAnyPermission([H.PAYROLL.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await loans.changeRecovery(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id, await hrReach(req)))));

// Full and final settlements (AUT-182): payroll managers prepare, edit and pay them; someone with the approve payroll
// right who did not prepare one approves it. The service checks HR reach.
const settleRead = [H.PAYROLL.READ, H.PAYROLL.MANAGE, H.PAYROLL.APPROVE];
router.get('/settlements', requireAnyPermission(settleRead), asyncHandler(async (req: JR, res) =>
  jok(res, await settlements.listSettlements(req.activeOrganizationId, req.query as Record<string, string>, await hrReach(req)))));
router.get('/settlements/rules', requireAnyPermission(settleRead), asyncHandler(async (req: JR, res) =>
  jok(res, await settlements.settlementRules(toOrgOidOf(req)))));
router.put('/settlements/rules', requireAnyPermission([H.PAYROLL.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await settlements.updateSettlementRules(req.activeOrganizationId, req.body ?? {}))));
router.post('/employees/:id/settlement', requireAnyPermission([H.PAYROLL.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await settlements.prepareSettlement(req.activeOrganizationId, req.params.id, req.user!.id, await hrReach(req)), 201)));
router.get('/settlements/:id', requireAnyPermission(settleRead), asyncHandler(async (req: JR, res) =>
  jok(res, await settlements.getSettlement(req.activeOrganizationId, req.params.id, await hrReach(req)))));
router.patch('/settlements/:id', requireAnyPermission([H.PAYROLL.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await settlements.editSettlement(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id, await hrReach(req)))));
router.post('/settlements/:id/approve', requireAnyPermission([H.PAYROLL.APPROVE]), asyncHandler(async (req: JR, res) =>
  jok(res, await settlements.approveSettlement(req.activeOrganizationId, req.params.id, req.user!.id, await hrReach(req)))));
router.post('/settlements/:id/paid', requireAnyPermission([H.PAYROLL.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await settlements.paySettlement(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id, await hrReach(req)))));
router.post('/settlements/:id/cancel', requireAnyPermission([H.PAYROLL.MANAGE]), asyncHandler(async (req: JR, res) =>
  jok(res, await settlements.cancelSettlement(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id, await hrReach(req)))));
router.get('/settlements/:id/letter', requireAnyPermission(settleRead), asyncHandler(async (req: JR, res) => {
  const st = await settlements.getSettlement(req.activeOrganizationId, req.params.id, await hrReach(req));
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: req.activeOrganizationId }).select('companyName').lean();
  jok(res, { html: settlements.settlementLetterHtml(st as never, st.employeeId as never, company?.companyName ?? 'Company') });
}));

router.use('/', hrPeopleRouter);
// Payroll covers the whole company, so it needs HR access that reaches everyone.
router.use('/payroll', asyncHandler(async (req, _res, next) => {
  assertReachesEveryone(await reachFor(req as never, 'hr'), 'Payroll');
  next();
}));
router.get('/payroll', requireAnyPermission(payrollRead), asyncHandler(ctrl.getPayroll));

// Payroll v2: settings, monthly runs, adjustments, payslips
const payrollManage = [H.PAYROLL.MANAGE];
type WsReq = Request & { activeOrganizationId?: string; user?: { id: string; role?: string; permissions?: string[] } };
router.get('/payroll/settings', requireAnyPermission(payrollRead), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await payroll.getPayrollSettings(req.activeOrganizationId) });
}));
router.put('/payroll/settings', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await payroll.updatePayrollSettings(req.activeOrganizationId, req.body ?? {}) });
}));
// Resignations (AUT-181): HR sees them all, accepts with the last day and notice shortfall, and reads exit interviews.
router.get('/resignations/settings', requireAnyPermission(empList), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await resignation.getExitSettings(req.activeOrganizationId) });
}));
router.put('/resignations/settings', requireAnyPermission([H.EMPLOYEE.UPDATE, H.POLICY.MANAGE]), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await resignation.updateExitSettings(req.activeOrganizationId, req.body ?? {}) });
}));
router.get('/resignations/attrition', requireAnyPermission([H.DASHBOARD.READ, H.EMPLOYEE.UPDATE]), asyncHandler(async (req: WsReq, res: Response) => {
  const from = req.query.from ? new Date(String(req.query.from)) : undefined;
  if (from && Number.isNaN(from.getTime())) throw new ApiError(400, 'from must be a date');
  res.json({ success: true, data: await resignation.attritionByReason(req.activeOrganizationId, from) });
}));
router.get('/resignations', requireAnyPermission([H.EMPLOYEE.UPDATE, H.EMPLOYEE.READ]), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await resignation.listResignations(req.activeOrganizationId, req.query as Record<string, string>, await reachFor(req as never, 'hr')) });
}));
// The exit interview's answers are for HR only.
router.get('/resignations/:id', requireAnyPermission([H.EMPLOYEE.UPDATE]), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await resignation.getResignation(req.activeOrganizationId, req.params.id, await reachFor(req as never, 'hr')) });
}));
router.post('/resignations/:id/accept', requireAnyPermission([H.EMPLOYEE.UPDATE]), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await resignation.acceptResignation(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id, await reachFor(req as never, 'hr')) });
}));

// Recoveries and arrears from changes to months whose payroll was closed (AUT-179).
router.get('/payroll/adjustments', requireAnyPermission(payrollRead), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await closedPeriod.listAdjustments(toOrgOid(requireWorkspaceId(req.activeOrganizationId)), req.query as Record<string, string>) });
}));

// Statutory deductions and contributions (AUT-59): HR's rules, and each run's report to download.
router.get('/payroll/statutory-rules', requireAnyPermission(payrollRead), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await statutoryRules.listStatutoryRules(req.activeOrganizationId) });
}));
router.post('/payroll/statutory-rules', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  res.status(201).json({ success: true, data: await statutoryRules.saveStatutoryRule(req.activeOrganizationId, req.body ?? {}, req.user!.id) });
}));
router.patch('/payroll/statutory-rules/:id', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await statutoryRules.saveStatutoryRule(req.activeOrganizationId, req.body ?? {}, req.user!.id, req.params.id) });
}));
router.delete('/payroll/statutory-rules/:id', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await statutoryRules.deleteStatutoryRule(req.activeOrganizationId, req.params.id, req.user!.id) });
}));
router.get('/payroll/runs/:id/statutory', requireAnyPermission(payrollRead), asyncHandler(async (req: WsReq, res: Response) => {
  const report = await statutoryRules.statutoryReport(req.activeOrganizationId, req.params.id);
  if (req.query.format === 'csv') {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="statutory-${report.period}.csv"`);
    res.send(statutoryRules.statutoryReportCsv(report));
    return;
  }
  res.json({ success: true, data: report });
}));
// Bank payment files (AUT-60): formats, the check before a file is made, the file, and the files made for a run.
router.get('/payroll/bank-formats', requireAnyPermission(payrollRead), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await bank.listBankFormats(req.activeOrganizationId) });
}));
router.post('/payroll/bank-formats', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  res.status(201).json({ success: true, data: await bank.saveBankFormat(req.activeOrganizationId, req.body ?? {}, req.user!.id) });
}));
router.patch('/payroll/bank-formats/:id', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await bank.saveBankFormat(req.activeOrganizationId, req.body ?? {}, req.user!.id, req.params.id) });
}));
router.delete('/payroll/bank-formats/:id', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await bank.deleteBankFormat(req.activeOrganizationId, req.params.id, req.user!.id) });
}));
router.get('/payroll/runs/:id/bank-file/check', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await bank.bankFilePreview(req.activeOrganizationId, req.params.id, req.query.currency ? String(req.query.currency) : undefined) });
}));
router.post('/payroll/runs/:id/bank-file', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  res.status(201).json({ success: true, data: await bank.makeBankFile(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id) });
}));
router.get('/payroll/runs/:id/bank-files', requireAnyPermission(payrollRead), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await bank.listBankFiles(req.activeOrganizationId, req.params.id) });
}));

router.get('/payroll/runs', requireAnyPermission(payrollRead), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await payroll.listPayrollRuns(req.activeOrganizationId) });
}));
router.post('/payroll/runs', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await payroll.generatePayrollRun(req.activeOrganizationId, String(req.body?.period ?? ''), req.user!.id) });
}));
router.get('/payroll/runs/:id', requireAnyPermission(payrollRead), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await payroll.getPayrollRunById(req.activeOrganizationId, req.params.id) });
}));
router.put('/payroll/runs/:id/payslips/:employeeId/adjustments', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  const data = await payroll.setPayslipAdjustments(req.activeOrganizationId, req.params.id, req.params.employeeId, req.body?.adjustments ?? [], req.user!.id);
  res.json({ success: true, data });
}));
// Finalizing is approving: prepared by one person, approved by another (AUT-43).
router.post('/payroll/runs/:id/finalize', requireAnyPermission([H.PAYROLL.MANAGE, H.PAYROLL.APPROVE]), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await payroll.setPayrollRunStatus(req.activeOrganizationId, req.params.id, 'finalized', req.user!.id, { permissions: req.user?.permissions ?? [], role: req.user?.role }) });
}));
router.post('/payroll/runs/:id/paid', requireAnyPermission(payrollManage), asyncHandler(async (req: WsReq, res: Response) => {
  res.json({ success: true, data: await payroll.setPayrollRunStatus(req.activeOrganizationId, req.params.id, 'paid', req.user!.id, undefined, req.body ?? {}) });
}));
router.get('/payroll/runs/:id/payslips/:employeeId', requireAnyPermission(payrollRead), asyncHandler(async (req: WsReq, res: Response) => {
  const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: req.activeOrganizationId }).select('companyName').lean();
  const html = await payroll.renderPayslipHtml(req.activeOrganizationId, req.params.id, req.params.employeeId, company?.companyName ?? 'Company');
  res.json({ success: true, data: { html } });
}));

// ── Org chart, headcount plan and people analytics (AUT-188) ────────────────
type OR = Request & { activeOrganizationId?: string; user?: { id: string; permissions?: string[] } };
const permsOf = (req: OR) => req.user?.permissions ?? [];
router.get('/org-chart', requireAnyPermission(empList), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await orgPlanning.orgChart(req.activeOrganizationId, { department: req.query.department ? String(req.query.department) : undefined }, await reachFor(req as never, 'hr')) });
}));
router.post('/org-chart/move', requireAnyPermission([H.JOB_CHANGE.REQUEST]), asyncHandler(async (req: OR, res: Response) => {
  res.status(201).json({ success: true, data: await orgPlanning.moveOnChart(req.activeOrganizationId, req.body ?? {}, grantActorOf(req), await reachFor(req as never, 'hr')) });
}));
router.get('/headcount-plan', requireAnyPermission([H.DASHBOARD.READ, H.HIRING_REQUEST.APPROVE, H.HIRING_REQUEST.CREATE]), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await orgPlanning.headcountPlan(req.activeOrganizationId, { quarter: req.query.quarter ? String(req.query.quarter) : undefined }, payAccessFor(permsOf(req)).see) });
}));
router.put('/headcount-plan', requireAnyPermission([H.HIRING_REQUEST.APPROVE, H.POLICY.MANAGE]), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await orgPlanning.savePlan(req.activeOrganizationId, req.body ?? {}, req.user!.id) });
}));
router.get('/analytics', requireAnyPermission([H.DASHBOARD.READ]), asyncHandler(async (req: OR, res: Response) => {
  const perms = permsOf(req);
  res.json({
    success: true,
    data: await orgPlanning.peopleAnalytics(req.activeOrganizationId, { months: Number(req.query.months) || 12 }, {
      canSeePay: payAccessFor(perms).see,
      // Company-wide totals only for people who reach everyone in HR.
      canSeeDiversity: scopeLevel(perms, 'hr') === 'all',
    }),
  });
}));
router.get('/privacy-settings', requireAnyPermission([H.DASHBOARD.READ, H.POLICY.MANAGE]), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: { minGroupSize: await minGroupSize(toOrgOidOf(req)) } });
}));
router.put('/privacy-settings', requireAnyPermission([H.POLICY.MANAGE]), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: { minGroupSize: await setMinGroupSize(toOrgOidOf(req), req.body?.minGroupSize, req.user!.id) } });
}));
/** Optional diversity answers for one person; never sent back on their record, only counted (AUT-188). */
router.put('/employees/:id/diversity', requireAnyPermission([H.EMPLOYEE.UPDATE]), asyncHandler(async (req: OR, res: Response) => {
  assertReaches(await reachFor(req as never, 'hr'), req.params.id);
  const gender = req.body?.gender === null || req.body?.gender === '' ? undefined : String(req.body?.gender ?? '').trim().slice(0, 60) || undefined;
  const r = await HrmsEmployee.updateOne({ _id: req.params.id, taskflowOrganizationId: toOrgOidOf(req) }, gender ? { $set: { 'diversity.gender': gender } } : { $unset: { diversity: 1 } });
  if (!r.matchedCount) throw new ApiError(404, 'Employee not found');
  logAudit({ userId: req.user!.id, action: 'hr.employee.diversity', resourceType: 'employee', resourceId: req.params.id, meta: { fields: ['gender'], cleared: !gender } });
  res.json({ success: true, data: { saved: true } });
}));

// ── Pulse and engagement surveys (AUT-190): HR builds them, results only for groups big enough to stay anonymous ──
const surveyRead = [H.DASHBOARD.READ, H.POLICY.MANAGE];
const surveyManage = [H.POLICY.MANAGE];
router.get('/surveys', requireAnyPermission(surveyRead), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await surveys.listSurveys(req.activeOrganizationId) });
}));
router.post('/surveys', requireAnyPermission(surveyManage), asyncHandler(async (req: OR, res: Response) => {
  res.status(201).json({ success: true, data: await surveys.createSurvey(req.activeOrganizationId, req.body ?? {}, req.user!.id) });
}));
router.patch('/surveys/:id', requireAnyPermission(surveyManage), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await surveys.updateSurvey(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id) });
}));
router.post('/surveys/:id/activate', requireAnyPermission(surveyManage), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await surveys.activateSurvey(req.activeOrganizationId, req.params.id, req.user!.id) });
}));
router.post('/surveys/:id/close', requireAnyPermission(surveyManage), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await surveys.closeSurvey(req.activeOrganizationId, req.params.id, req.user!.id) });
}));
router.get('/surveys/:id/results', requireAnyPermission(surveyRead), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await surveys.surveyResults(req.activeOrganizationId, req.params.id, { roundId: req.query.roundId ? String(req.query.roundId) : undefined, groupBy: req.query.groupBy ? String(req.query.groupBy) : undefined }) });
}));
router.get('/surveys/:id/trend', requireAnyPermission(surveyRead), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await surveys.surveyTrend(req.activeOrganizationId, req.params.id) });
}));
router.post('/surveys/:id/themes', requireAnyPermission(surveyManage), rateLimit, asyncHandler(async (req: OR, res: Response) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  res.json({ success: true, data: await surveys.surveyThemes(aiActor(req as never), req.params.id, { roundId: b.roundId ? String(b.roundId) : undefined, groupBy: b.groupBy ? String(b.groupBy) : undefined, group: b.group ? String(b.group) : undefined, questionKey: b.questionKey ? String(b.questionKey) : undefined }) });
}));
router.post('/surveys/:id/actions', requireAnyPermission(surveyManage), asyncHandler(async (req: OR, res: Response) => {
  res.status(201).json({ success: true, data: await surveys.addSurveyAction(req.activeOrganizationId, req.params.id, req.body ?? {}, req.user!.id) });
}));
router.patch('/surveys/:id/actions/:actionId', requireAnyPermission(surveyManage), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await surveys.setSurveyActionDone(req.activeOrganizationId, req.params.id, req.params.actionId, req.body?.done === true, req.user!.id) });
}));

// ── Payslips (AUT-189): emailing, the password rule, and every payslip of a run as PDFs ──
router.get('/payroll/payslip-settings', requireAnyPermission(payrollRead), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await payslipDelivery.getPayslipSettings(req.activeOrganizationId) });
}));
router.put('/payroll/payslip-settings', requireAnyPermission([H.PAYROLL.MANAGE]), asyncHandler(async (req: OR, res: Response) => {
  res.json({ success: true, data: await payslipDelivery.updatePayslipSettings(req.activeOrganizationId, req.body ?? {}, req.user!.id) });
}));
router.get('/payroll/runs/:id/payslips.zip', requireAnyPermission(payrollRead), asyncHandler(async (req: OR, res: Response) => {
  const { filename, zip } = await payslipDelivery.runPayslipsZip(req.activeOrganizationId, req.params.id, req.user!.id);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(zip);
}));

export const hrmsRoutes = router;
