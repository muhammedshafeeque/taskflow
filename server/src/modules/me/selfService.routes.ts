import { Router, type Request, type Response, type NextFunction } from 'express';
import * as payslipDelivery from '../hrms/payslipDelivery.service';
import mongoose from 'mongoose';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/ApiError';
import { requireAnyPermission } from '../../middleware/requirePermission';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { User } from '../auth/user.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { HrmsLeaveRequest } from '../hrms/models/hrmsLeaveRequest.model';
import { HrmsAttendance } from '../hrms/models/hrmsAttendance.model';
import { HrmsPayrollRun } from '../hrms/models/hrmsPayroll.model';
import { HrmsSettings } from '../hrms/models/hrmsPolicy.model';
import { Asset } from '../assets/models/asset.model';
import { AssetLicense } from '../assets/models/assetLicense.model';
import { AccountExpense } from '../accounts/models/accountExpense.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import * as hrms from '../hrms/hrms.service';
import { ownToday } from '../hrms/attendanceDay';
import { markOwnAttendance } from '../hrms/selfAttendance';
import * as resignation from '../hrms/resignation.service';
import { directReportIds, managerUserIdOf } from '../hrms/managers';
import * as policy from '../hrms/policy.service';
import * as compOff from '../hrms/compOff.service';
import { myShifts } from '../hrms/shifts.service';
import * as overtime from '../hrms/overtime.service';
import * as punches from '../hrms/punches.service';
import { HrmsOvertime } from '../hrms/models/hrmsOvertime.model';
import { HrmsCompOff } from '../hrms/models/hrmsCompOff.model';
import { renderPayslipHtml } from '../hrms/payroll.service';
import { createExpense } from '../accounts/accounts.service';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { isApprovalChainEnabled } from '../approvals/approvals.service';
import { usersWithPermission } from '../auth/usersWithPermission';
import { getAccountsSettings } from '../ledger/ledger.service';
import * as policyAcceptance from '../documents/policyAcceptance';
import * as lifecycle from '../assets/lifecycle/lifecycle.service';
import * as probation from '../hrms/probation.service';
import * as employeeDocs from '../hrms/employeeDocuments.service';
import * as training from '../hrms/training.service';
import * as surveys from '../hrms/surveys.service';
import * as cases from '../hrms/cases.service';
import * as loans from '../hrms/loans.service';
import * as settlements from '../hrms/settlement.service';
import * as attendanceRequests from '../hrms/attendanceRequests.service';
import * as myDetails from '../hrms/myDetails.service';
import * as letters from '../hrms/letters.service';
import * as taxPlanning from '../hrms/taxPlanning.service';
import { HrmsLoan } from '../hrms/models/hrmsLoan.model';
import { HrmsAttendanceRequest } from '../hrms/models/hrmsAttendanceRequest.model';
import { singleFile, uploadedFile } from '../uploads/singleFile';
import { sendStoredFile } from '../uploads/files.service';
import { grantActorOf } from '../auth/grantGuard';
import { reachFor } from '../hrms/dataScope';
import { moveEmployeeTasks } from '../hrms/employeeTasks';
import * as assistant from './assistant/assistant.service';
import * as captureService from '../accounts/capture/capture.service';
import * as purchaseRequests from '../procurement/purchaseRequest.service';

/**
 * Self-service for any employee: everything here is scoped to the signed-in
 * user's own employee record. Access is granted per capability via the
 * taskflow.self.* permissions on whatever roles the company defines.
 */
const S = TASK_FLOW_PERMISSIONS.TASKFLOW.SELF;
type R = Request & { activeOrganizationId?: string; user?: { id: string; email?: string; name?: string; permissions?: string[] }; employee?: InstanceType<typeof HrmsEmployee> };

/** Resolve the caller's employee record (linked by user id, else by work email, then linked). */
async function loadEmployee(req: R, _res: Response, next: NextFunction) {
  try {
    const orgOid = toOrgOid(requireWorkspaceId(req.activeOrganizationId));
    let emp = await HrmsEmployee.findOne({ taskflowOrganizationId: orgOid, userId: req.user!.id });
    if (!emp) {
      const user = await User.findById(req.user!.id).select('email').lean();
      if (user?.email) {
        emp = await HrmsEmployee.findOne({ taskflowOrganizationId: orgOid, email: user.email.toLowerCase(), userId: null });
        if (emp) {
          emp.userId = new mongoose.Types.ObjectId(req.user!.id);
          await emp.save();
          await moveEmployeeTasks(emp._id, null, emp.userId);
        }
      }
    }
    if (!emp) return next(new ApiError(404, 'No employee record is linked to your account yet — ask HR to add you.'));
    req.employee = emp;
    next();
  } catch (err) {
    next(err);
  }
}

const ok = (res: Response, data: unknown) => res.json({ success: true, data });
const sendPdf = (res: Response, filename: string, pdf: Buffer) => {
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/[^A-Za-z0-9._-]/g, '_')}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(pdf);
};

export const selfServiceRouter = Router();
const r = selfServiceRouter;

// Policies to read and accept (AUT-36). Anyone with self-service sees the ones assigned to them.
const anySelf = Object.values(S).flatMap((g) => Object.values(g as Record<string, string>));
r.get('/policies', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await policyAcceptance.myPolicies(req.activeOrganizationId, req.employee!))));
r.get('/policies/:id', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await policyAcceptance.myPolicy(req.activeOrganizationId, req.employee!, req.params.id))));
r.post(
  '/policies/:id/accept',
  requireAnyPermission(anySelf),
  loadEmployee,
  asyncHandler(async (req: R, res) => ok(res, await policyAcceptance.acceptPolicy(req.activeOrganizationId, req.employee!, req.user!.id, req.params.id, (req.body as { version?: unknown } | undefined)?.version)))
);

// Your documents (AUT-63): see them all, with your offer letter and accepted policies, and send in requested ones.
r.get('/documents', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await employeeDocs.myDocuments(req.activeOrganizationId, req.employee!))));
r.post(
  '/documents/:id/submit',
  requireAnyPermission(anySelf),
  loadEmployee,
  singleFile(),
  asyncHandler(async (req: R, res) =>
    ok(res, await employeeDocs.submitMyDocument(req.activeOrganizationId, req.employee!, req.params.id, req.body ?? {}, uploadedFile(req), req.user!.id))
  )
);
r.get(
  '/documents/:id/file',
  requireAnyPermission(anySelf),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const f = await employeeDocs.myDocumentFile(req.activeOrganizationId, req.employee!, req.params.id);
    res.setHeader('Cache-Control', 'private, no-store');
    await sendStoredFile(res, f.key, f.name, req.headers.range);
  })
);

// Your trainings (AUT-64): what is assigned, where you stand, and marking one done with the certificate.
// Pulse and engagement surveys you were asked (AUT-190). Answers are saved with no name on them.
r.get('/surveys', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await surveys.mySurveys(req.employee!))));
r.post('/surveys/:roundId/answers', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await surveys.answerSurvey(req.employee!, req.params.roundId, req.body ?? {}))));
r.get('/trainings', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await training.myTrainings(req.activeOrganizationId, req.employee!))));
r.post(
  '/trainings/:id/complete',
  requireAnyPermission(anySelf),
  loadEmployee,
  singleFile(),
  asyncHandler(async (req: R, res) =>
    ok(res, await training.completeMyTraining(req.activeOrganizationId, req.employee!, req.params.id, req.body ?? {}, uploadedFile(req), req.user!.id))
  )
);
r.get(
  '/training-completions/:id/certificate',
  requireAnyPermission(anySelf),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const f = await training.myCertificateFile(req.activeOrganizationId, req.employee!, req.params.id);
    res.setHeader('Cache-Control', 'private, no-store');
    await sendStoredFile(res, f.key, f.name, req.headers.range);
  })
);

// Warnings and grievances (AUT-65): yours, ones you investigate, and your reports' (as their manager).
r.get('/cases', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) =>
  ok(res, await cases.myCases(req.activeOrganizationId, req.employee!, { id: req.user!.id, permissions: req.user!.permissions ?? [] }, await reachFor(req as never, 'hr')))));
r.post('/cases/warnings/:id/acknowledge', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) =>
  ok(res, await cases.acknowledgeWarning(req.activeOrganizationId, req.employee!, req.params.id, req.body ?? {}, req.user!.id))));
r.get('/cases/warnings/:id/letter', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => {
  const f = await cases.myWarningFile(req.activeOrganizationId, req.employee!, req.params.id, req.user!.id);
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));
r.post('/cases/grievances', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) =>
  res.status(201).json({ success: true, data: await cases.raiseGrievance(req.activeOrganizationId, req.employee!, req.body ?? {}, req.user!.id) })));
r.post('/cases/grievances/:id/withdraw', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) =>
  ok(res, await cases.withdrawMyGrievance(req.activeOrganizationId, req.employee!, req.params.id, req.user!.id))));

// Company holidays for the year ahead, company-wide and for your location (AUT-401).
r.get('/holidays', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await policy.upcomingHolidaysFor(req.activeOrganizationId, req.employee!.location))));

// Your own shifts for the days ahead (AUT-56).
r.get('/shifts', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await myShifts(req.activeOrganizationId, req.employee!, req.query as Record<string, string>))));

r.get(
  '/profile',
  requireAnyPermission([S.PROFILE.READ]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const e = await HrmsEmployee.findById(req.employee!._id).populate('managerId', 'name designation email').lean();
    const { annualCtc: _ctc, hourlyCostRate: _rate, notes: _notes, ...safe } = e as Record<string, unknown>;
    void _ctc;
    void _rate;
    void _notes;
    ok(res, safe);
  })
);

// My details (AUT-184): direct sections save at once, the rest wait for HR; a bank change needs proof.
r.get('/details', requireAnyPermission([S.PROFILE.READ]), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await myDetails.myDetails(req.activeOrganizationId, req.employee!))));
r.post(
  '/details',
  requireAnyPermission([S.PROFILE.READ]),
  loadEmployee,
  singleFile(),
  asyncHandler(async (req: R, res) => {
    res.status(201).json({ success: true, data: await myDetails.requestChange(req.activeOrganizationId, req.employee!, req.body ?? {}, uploadedFile(req), req.user!.id) });
  })
);
r.post(
  '/details/:id/cancel',
  requireAnyPermission([S.PROFILE.READ]),
  loadEmployee,
  asyncHandler(async (req: R, res) => ok(res, await myDetails.decideChange(req.activeOrganizationId, req.params.id, 'cancelled', { userId: req.user!.id }, { as: 'self', employeeId: req.employee!._id })))
);
r.get('/details/:id/proof', requireAnyPermission([S.PROFILE.READ]), loadEmployee, asyncHandler(async (req: R, res) => {
  const f = await myDetails.changeProof(req.activeOrganizationId, req.params.id, { employeeId: req.employee!._id });
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));

// HR letters (AUT-185): ask for one with a purpose; issued letters are in your documents and here.
r.get('/letters', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await letters.myLetters(req.activeOrganizationId, req.employee!))));
r.post('/letters', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => {
  res.status(201).json({ success: true, data: await letters.requestLetter(req.activeOrganizationId, req.employee!, req.body ?? {}, req.user!.id) });
}));
r.post('/letters/:id/cancel', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await letters.cancelMyLetter(req.activeOrganizationId, req.employee!, req.params.id, req.user!.id))));
r.get('/letters/:id/pdf', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => {
  const f = await letters.letterFile(req.activeOrganizationId, req.params.id, { employeeId: req.employee!._id });
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));

// Tax planning (AUT-186): declare, upload proofs, see the projection and the yearly statement.
r.get('/tax', requireAnyPermission([S.PAYSLIP.READ]), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await taxPlanning.myTax(req.activeOrganizationId, req.employee!))));
r.put('/tax/:yearId', requireAnyPermission([S.PAYSLIP.READ]), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await taxPlanning.saveDeclaration(req.activeOrganizationId, req.employee!, req.params.yearId, req.body ?? {}, req.user!.id))));
r.post(
  '/tax/:yearId/items/:itemId/proof',
  requireAnyPermission([S.PAYSLIP.READ]),
  loadEmployee,
  singleFile(),
  asyncHandler(async (req: R, res) => ok(res, await taxPlanning.addProof(req.activeOrganizationId, req.employee!, req.params.yearId, req.params.itemId, req.body ?? {}, uploadedFile(req), req.user!.id)))
);
r.get('/tax/:yearId/statement', requireAnyPermission([S.PAYSLIP.READ]), loadEmployee, asyncHandler(async (req: R, res) => ok(res, { html: await taxPlanning.yearStatementHtml(req.activeOrganizationId, req.employee!._id, req.params.yearId) })));
r.get('/tax/declarations/:id/items/:itemId/proofs/:index', requireAnyPermission([S.PAYSLIP.READ]), loadEmployee, asyncHandler(async (req: R, res) => {
  const f = await taxPlanning.proofFile(req.activeOrganizationId, req.params.id, req.params.itemId, Number(req.params.index) || 0, { employeeId: req.employee!._id });
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));

// Leave
r.get('/leave/types', requireAnyPermission([S.LEAVE.APPLY]), asyncHandler(async (req: R, res) => ok(res, await policy.listLeaveTypes(req.activeOrganizationId, true))));
r.get('/leave/balances', requireAnyPermission([S.LEAVE.APPLY]), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await policy.getBalances(req.activeOrganizationId, String(req.employee!._id)))));
r.get(
  '/leave',
  requireAnyPermission([S.LEAVE.APPLY]),
  loadEmployee,
  asyncHandler(async (req: R, res) =>
    ok(res, await HrmsLeaveRequest.find({ employeeId: req.employee!._id }).populate('leaveTypeId', 'name color paid').sort({ startDate: -1 }).limit(100).lean())
  )
);
r.post(
  '/leave',
  requireAnyPermission([S.LEAVE.APPLY]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const body = req.body ?? {};
    const leave = await hrms.createLeave(req.activeOrganizationId, {
      employeeId: String(req.employee!._id),
      leaveTypeId: body.leaveTypeId,
      startDate: body.startDate,
      endDate: body.endDate,
      halfDay: Boolean(body.halfDay),
      reason: body.reason ? String(body.reason).slice(0, 1000) : undefined,
    });
    // With a leave approval chain on, the chain has already told its approvers.
    if (await isApprovalChainEnabled(requireWorkspaceId(req.activeOrganizationId), 'leave')) return ok(res, leave);
    // Approver: the manager's account, else HR's configured approvers, else anyone who can manage leave.
    const e = req.employee!;
    const manager = await managerUserIdOf(e);
    const settings = await HrmsSettings.findOne({ taskflowOrganizationId: e.taskflowOrganizationId }).select('leaveApproverUserIds').lean();
    const approvers = manager && manager !== req.user!.id
      ? [manager]
      : settings?.leaveApproverUserIds?.length
        ? settings.leaveApproverUserIds.map(String)
        : await usersWithPermission(TASK_FLOW_PERMISSIONS.TASKFLOW.HR.LEAVE.MANAGE, req.activeOrganizationId);
    await Promise.all(
      approvers
        .filter((u) => u !== req.user!.id)
        .map((userId) =>
          notifyUser({
            userId,
            eventKey: 'approval_requested',
            title: `Leave request: ${e.name}`,
            body: `${(leave as { days?: number }).days} day(s) from ${new Date(body.startDate).toDateString()}`,
            link: userId === manager ? '/me?tab=team' : '/hrms/leave',
          }).catch(() => undefined)
        )
    );
    ok(res, leave);
  })
);
r.post(
  '/leave/:id/cancel',
  requireAnyPermission([S.LEAVE.APPLY]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const leave = await HrmsLeaveRequest.findOne({ _id: req.params.id, employeeId: req.employee!._id }).lean();
    if (!leave) throw new ApiError(404, 'Leave request not found');
    if (leave.status !== 'pending' && !(leave.status === 'approved' && new Date(leave.startDate) > new Date())) {
      throw new ApiError(400, 'Only pending or future approved leave can be cancelled');
    }
    ok(res, await hrms.decideLeave(req.params.id, req.activeOrganizationId, 'cancelled', req.user!.id));
  })
);

// Comp-off (AUT-55): claim a day off for a weekend or holiday worked.
r.get(
  '/comp-off',
  requireAnyPermission([S.LEAVE.APPLY]),
  loadEmployee,
  asyncHandler(async (req: R, res) => ok(res, await compOff.listCompOff(req.activeOrganizationId, { employeeId: String(req.employee!._id) })))
);
r.post(
  '/comp-off',
  requireAnyPermission([S.LEAVE.APPLY]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const body = req.body ?? {};
    ok(res, await compOff.claimCompOff(req.activeOrganizationId, { employeeId: String(req.employee!._id), workDate: body.workDate, halfDay: Boolean(body.halfDay), reason: body.reason }, req.user!.id));
  })
);
r.post(
  '/comp-off/:id/cancel',
  requireAnyPermission([S.LEAVE.APPLY]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const claim = mongoose.isValidObjectId(req.params.id) ? await HrmsCompOff.findOne({ _id: req.params.id, employeeId: req.employee!._id }).select('status').lean() : null;
    if (!claim) throw new ApiError(404, 'Comp-off claim not found');
    if (claim.status !== 'pending') throw new ApiError(400, 'Only a pending claim can be cancelled; ask HR to cancel an approved one');
    ok(res, await compOff.decideCompOff(req.activeOrganizationId, req.params.id, 'cancelled', { userId: req.user!.id }));
  })
);

// Overtime (AUT-57): record extra time worked against your attendance; your manager (or the chain) approves it.
r.get(
  '/overtime',
  requireAnyPermission([S.ATTENDANCE.MARK]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const orgOid = toOrgOid(requireWorkspaceId(req.activeOrganizationId));
    const [list, settings] = await Promise.all([overtime.listOvertime(req.activeOrganizationId, { employeeId: String(req.employee!._id) }), overtime.overtimeSettings(orgOid)]);
    ok(res, { claims: list, settings: { maxMinutesPerDay: settings.maxMinutesPerDay, allowCompOff: settings.allowCompOff, rate: settings.rate, offDayRate: settings.offDayRate } });
  })
);
r.post(
  '/overtime',
  requireAnyPermission([S.ATTENDANCE.MARK]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const b = req.body ?? {};
    ok(res, await overtime.claimOvertime(req.activeOrganizationId, { employeeId: String(req.employee!._id), workDate: b.workDate, minutes: b.minutes, hours: b.hours, reason: b.reason, compensation: b.compensation }, req.user!.id));
  })
);
r.post(
  '/overtime/:id/cancel',
  requireAnyPermission([S.ATTENDANCE.MARK]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const claim = mongoose.isValidObjectId(req.params.id) ? await HrmsOvertime.findOne({ _id: req.params.id, employeeId: req.employee!._id }).select('status').lean() : null;
    if (!claim) throw new ApiError(404, 'Overtime not found');
    if (claim.status !== 'pending') throw new ApiError(400, 'Only pending overtime can be cancelled; ask HR to cancel approved overtime');
    ok(res, await overtime.decideOvertime(req.activeOrganizationId, req.params.id, 'cancelled', { userId: req.user!.id }));
  })
);

// Resignation (AUT-181): resign, withdraw before HR accepts, and the exit interview.
r.get('/resignation', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await resignation.myResignation(req.employee!))));
r.post('/resignation', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await resignation.resign(req.employee!, req.body ?? {}, req.user!.id))));
r.post('/resignation/withdraw', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await resignation.withdraw(req.employee!, req.user!.id))));
r.post(
  '/resignation/exit-interview',
  requireAnyPermission(anySelf),
  loadEmployee,
  asyncHandler(async (req: R, res) => ok(res, await resignation.submitExitInterview(req.employee!, req.body?.answers, req.user!.id)))
);
// Their manager responds to a direct report's resignation.
r.get('/team/resignations', asyncHandler(async (req: R, res) => ok(res, await resignation.teamResignations(requireWorkspaceId(req.activeOrganizationId), req.user!.id))));
r.post(
  '/team/resignations/:id/respond',
  asyncHandler(async (req: R, res) => ok(res, await resignation.managerRespond(requireWorkspaceId(req.activeOrganizationId), req.user!.id, req.params.id, req.body ?? {})))
);

// My team: whoever people report to decides their leave. Being the manager is what allows it, not a permission.
r.get(
  '/team',
  asyncHandler(async (req: R, res) => {
    const reports = await directReportIds(toOrgOid(requireWorkspaceId(req.activeOrganizationId)), req.user!.id);
    const [people, leave, compOffClaims, overtimeClaims, probations] = await Promise.all([
      HrmsEmployee.find({ _id: { $in: reports }, status: { $ne: 'terminated' } }).select('name employeeCode designation department email phone status').sort({ name: 1 }).lean(),
      HrmsLeaveRequest.find({ employeeId: { $in: reports } })
        .select('employeeId leaveTypeId type status startDate endDate days halfDay reason decidedAt')
        .populate('employeeId', 'name')
        .populate('leaveTypeId', 'name color paid')
        .sort({ startDate: -1 })
        .limit(200)
        .lean(),
      HrmsCompOff.find({ employeeId: { $in: reports } })
        .select('employeeId workDate dayLabel days reason status remaining expiresOn decidedAt createdAt')
        .populate('employeeId', 'name')
        .sort({ workDate: -1 })
        .limit(200)
        .lean(),
      HrmsOvertime.find({ employeeId: { $in: reports } })
        .select('employeeId workDate dayKind dayLabel minutes reason compensation compOffDays status decidedAt createdAt')
        .populate('employeeId', 'name')
        .sort({ workDate: -1 })
        .limit(200)
        .lean(),
      probation.teamProbations(req.activeOrganizationId, reports),
    ]);
    // Reports missing a mandatory training (AUT-64).
    const trainingGaps = await training.teamTrainingGaps(req.activeOrganizationId, reports);
    // Corrections and work from home waiting for you (AUT-183).
    const attendanceRequestsWaiting = await attendanceRequests.teamRequests(toOrgOid(requireWorkspaceId(req.activeOrganizationId)), reports);
    ok(res, { people, leave, compOff: compOffClaims, overtime: overtimeClaims, probation: probations, training: trainingGaps, attendanceRequests: attendanceRequestsWaiting });
  })
);
r.patch(
  '/team/leave/:id/decision',
  asyncHandler(async (req: R, res) => {
    const status = req.body?.status as 'approved' | 'rejected';
    if (status !== 'approved' && status !== 'rejected') throw new ApiError(400, 'Choose approved or rejected');
    const orgOid = toOrgOid(requireWorkspaceId(req.activeOrganizationId));
    const reports = await directReportIds(orgOid, req.user!.id);
    const mine =
      mongoose.isValidObjectId(req.params.id) &&
      (await HrmsLeaveRequest.exists({ _id: req.params.id, taskflowOrganizationId: orgOid, employeeId: { $in: reports } }));
    if (!mine) throw new ApiError(404, 'Leave request not found');
    await hrms.decideLeave(req.params.id, req.activeOrganizationId, status, req.user!.id, true);
    ok(res, { status });
  })
);

// Probation of someone who reports to you (AUT-61): confirm, extend or end it. Being their manager allows it.
for (const [action, run] of [
  ['confirm', probation.confirmProbation],
  ['extend', probation.extendProbation],
  ['end', probation.endProbation],
] as const) {
  r.post(
    `/team/probation/:employeeId/${action}`,
    asyncHandler(async (req: R, res) =>
      ok(res, await run(req.activeOrganizationId, req.params.employeeId, (req.body ?? {}) as never, grantActorOf(req), await reachFor(req as never, 'hr')))
    )
  );
}

r.patch(
  '/team/comp-off/:id/decision',
  asyncHandler(async (req: R, res) => {
    const status = req.body?.status as 'approved' | 'rejected';
    if (status !== 'approved' && status !== 'rejected') throw new ApiError(400, 'Choose approved or rejected');
    const orgOid = toOrgOid(requireWorkspaceId(req.activeOrganizationId));
    const reports = await directReportIds(orgOid, req.user!.id);
    const mine = mongoose.isValidObjectId(req.params.id) && (await HrmsCompOff.exists({ _id: req.params.id, taskflowOrganizationId: orgOid, employeeId: { $in: reports } }));
    if (!mine) throw new ApiError(404, 'Comp-off claim not found');
    await compOff.decideCompOff(req.activeOrganizationId, req.params.id, status, { userId: req.user!.id, permissions: req.user!.permissions }, { onlyPending: true });
    ok(res, { status });
  })
);

r.patch(
  '/team/overtime/:id/decision',
  asyncHandler(async (req: R, res) => {
    const status = req.body?.status as 'approved' | 'rejected';
    if (status !== 'approved' && status !== 'rejected') throw new ApiError(400, 'Choose approved or rejected');
    const orgOid = toOrgOid(requireWorkspaceId(req.activeOrganizationId));
    const reports = await directReportIds(orgOid, req.user!.id);
    const mine = mongoose.isValidObjectId(req.params.id) && (await HrmsOvertime.exists({ _id: req.params.id, taskflowOrganizationId: orgOid, employeeId: { $in: reports } }));
    if (!mine) throw new ApiError(404, 'Overtime not found');
    await overtime.decideOvertime(req.activeOrganizationId, req.params.id, status, { userId: req.user!.id, permissions: req.user!.permissions }, { onlyPending: true });
    ok(res, { status });
  })
);

// Attendance
r.get(
  '/attendance',
  requireAnyPermission([S.ATTENDANCE.MARK]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const from = new Date(Date.now() - 31 * 86_400_000);
    ok(res, await HrmsAttendance.find({ employeeId: req.employee!._id, date: { $gte: from } }).sort({ date: -1 }).lean());
  })
);
r.post(
  '/attendance',
  requireAnyPermission([S.ATTENDANCE.MARK]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    // Never over what HR or approved leave set, and hours within the shift (AUT-180).
    const doc = await markOwnAttendance(req.employee!, ownToday(req.body?.date), req.body ?? {}, req.user!.id);
    ok(res, doc);
  })
);

// Attendance corrections for past days and work from home ahead (AUT-183), approved by your manager.
r.get('/attendance-requests', requireAnyPermission([S.ATTENDANCE.MARK]), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await attendanceRequests.myRequests(req.activeOrganizationId, req.employee!))));
r.post(
  '/attendance-requests',
  requireAnyPermission([S.ATTENDANCE.MARK]),
  loadEmployee,
  singleFile(),
  asyncHandler(async (req: R, res) =>
    res.status(201).json({ success: true, data: await attendanceRequests.createRequest(req.activeOrganizationId, req.employee!, req.body ?? {}, uploadedFile(req), req.user!.id) })
  )
);
r.post(
  '/attendance-requests/:id/cancel',
  requireAnyPermission([S.ATTENDANCE.MARK]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const own = mongoose.isValidObjectId(req.params.id) && (await HrmsAttendanceRequest.exists({ _id: req.params.id, employeeId: req.employee!._id }));
    if (!own) throw new ApiError(404, 'Request not found');
    ok(res, await attendanceRequests.decideRequest(req.activeOrganizationId, req.params.id, 'cancelled', { userId: req.user!.id }, { as: 'self' }));
  })
);
r.get('/attendance-requests/:id/file', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => {
  const f = await attendanceRequests.requestFile(req.activeOrganizationId, req.params.id, { userId: req.user!.id, employeeId: req.employee!._id });
  res.setHeader('Cache-Control', 'private, no-store');
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));
r.patch(
  '/team/attendance-requests/:id/decision',
  asyncHandler(async (req: R, res) => {
    const status = req.body?.status as 'approved' | 'rejected';
    if (status !== 'approved' && status !== 'rejected') throw new ApiError(400, 'Choose approved or rejected');
    ok(res, await attendanceRequests.decideRequest(req.activeOrganizationId, req.params.id, status, { userId: req.user!.id, permissions: req.user!.permissions }, { as: 'manager', note: req.body?.note }));
  })
);

// Clock in and out (AUT-58), optionally with where you are.
r.get('/clock', requireAnyPermission([S.ATTENDANCE.MARK]), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await punches.myClock(req.activeOrganizationId, req.employee!))));
r.post(
  '/clock',
  requireAnyPermission([S.ATTENDANCE.MARK]),
  loadEmployee,
  asyncHandler(async (req: R, res) => ok(res, await punches.clock(req.activeOrganizationId, req.employee!, req.body?.action, req.body?.location, req.user!.id)))
);

// Payslips (finalized or paid runs only)
r.get(
  '/payslips',
  requireAnyPermission([S.PAYSLIP.READ]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const runs = await HrmsPayrollRun.find({ taskflowOrganizationId: req.employee!.taskflowOrganizationId, status: { $in: ['finalized', 'paid'] }, 'payslips.employeeId': req.employee!._id })
      .select('period status payslips.$')
      .sort({ period: -1 })
      .limit(36)
      .lean();
    ok(
      res,
      runs.map((run) => {
        const p = run.payslips[0];
        return { runId: String(run._id), period: run.period, status: run.status, gross: p?.gross, net: p?.net, currency: p?.currency };
      })
    );
  })
);
// AUT-189: your pay for a financial year (April to March), as figures or a PDF.
r.get(
  '/payslips/summary',
  requireAnyPermission([S.PAYSLIP.READ]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const fy = req.query.fy ? Number(req.query.fy) : undefined;
    if (fy !== undefined && (!Number.isInteger(fy) || fy < 2000 || fy > 2100)) throw new ApiError(400, 'fy must be the year the financial year starts, like 2026');
    if (req.query.format === 'pdf') {
      const { filename, pdf } = await payslipDelivery.yearlySummaryPdf(req.activeOrganizationId, String(req.employee!._id), fy);
      return sendPdf(res, filename, pdf);
    }
    ok(res, await payslipDelivery.yearlySummary(req.activeOrganizationId, String(req.employee!._id), fy));
  })
);
r.get(
  '/payslips/:runId/pdf',
  requireAnyPermission([S.PAYSLIP.READ]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const { filename, pdf } = await payslipDelivery.myPayslipPdf(req.activeOrganizationId, req.params.runId, String(req.employee!._id));
    sendPdf(res, filename, pdf);
  })
);
r.get(
  '/payslips/:runId',
  requireAnyPermission([S.PAYSLIP.READ]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const run = await HrmsPayrollRun.findOne({ _id: req.params.runId, status: { $in: ['finalized', 'paid'] } }).select('_id').lean();
    if (!run) throw new ApiError(404, 'Payslip not found');
    const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: req.activeOrganizationId }).select('companyName').lean();
    ok(res, { html: await renderPayslipHtml(req.activeOrganizationId, req.params.runId, String(req.employee!._id), company?.companyName ?? '') });
  })
);

// Salary advances and loans (AUT-187): ask for one, see the balance, and cancel one still waiting.
r.get('/loans', requireAnyPermission([S.PAYSLIP.READ]), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await loans.myLoans(req.activeOrganizationId, req.employee!))));
r.post(
  '/loans',
  requireAnyPermission([S.PAYSLIP.READ]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const b = req.body ?? {};
    res.status(201).json({ success: true, data: await loans.requestLoan(req.activeOrganizationId, { employeeId: String(req.employee!._id), kind: b.kind, amount: b.amount, instalments: b.instalments, reason: b.reason }, req.user!.id) });
  })
);
r.post(
  '/loans/:id/cancel',
  requireAnyPermission([S.PAYSLIP.READ]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const loan = mongoose.isValidObjectId(req.params.id) ? await HrmsLoan.findOne({ _id: req.params.id, employeeId: req.employee!._id }).select('status').lean() : null;
    if (!loan) throw new ApiError(404, 'Advance or loan not found');
    if (loan.status !== 'pending') throw new ApiError(400, 'Only a request still waiting for approval can be cancelled; ask HR about an approved one');
    ok(res, await loans.decideLoan(req.activeOrganizationId, req.params.id, 'cancelled', { userId: req.user!.id }));
  })
);

// Your full and final settlement once approved (AUT-182), and its letter.
r.get('/settlement', requireAnyPermission([S.PAYSLIP.READ]), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await settlements.mySettlement(req.activeOrganizationId, req.employee!))));
r.get(
  '/settlement/letter',
  requireAnyPermission([S.PAYSLIP.READ]),
  loadEmployee,
  asyncHandler(async (req: R, res) => {
    const st = await settlements.mySettlement(req.activeOrganizationId, req.employee!);
    if (!st) throw new ApiError(404, 'Your settlement is not ready yet');
    const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: req.activeOrganizationId }).select('companyName').lean();
    ok(res, { html: settlements.settlementLetterHtml(st as never, req.employee!.toObject() as never, company?.companyName ?? '') });
  })
);

// Expense claims
r.get(
  '/expense-categories',
  requireAnyPermission([S.EXPENSE.CLAIM]),
  asyncHandler(async (req: R, res) => {
    const settings = await getAccountsSettings(req.activeOrganizationId);
    ok(res, (settings as { expenseCategories?: string[] }).expenseCategories ?? []);
  })
);
r.get(
  '/expenses',
  requireAnyPermission([S.EXPENSE.CLAIM]),
  asyncHandler(async (req: R, res) =>
    ok(res, await AccountExpense.find({ taskflowOrganizationId: toOrgOid(requireWorkspaceId(req.activeOrganizationId)), submittedBy: req.user!.id }).sort({ expenseDate: -1 }).limit(100).lean())
  )
);
r.post(
  '/expenses',
  requireAnyPermission([S.EXPENSE.CLAIM]),
  asyncHandler(async (req: R, res) => {
    const b = req.body ?? {};
    const amount = Number(b.amount);
    if (!(amount > 0)) throw new ApiError(400, 'Amount must be greater than zero');
    const doc = await createExpense(
      req.activeOrganizationId,
      {
        description: b.description,
        category: b.category,
        amount,
        currency: b.currency,
        expenseDate: b.expenseDate,
        projectId: b.projectId,
        notes: b.notes,
        receiptUrls: b.receiptUrls,
        reimbursable: true,
        status: 'submitted',
      },
      req.user!.id
    );
    // A claim made from a receipt that was read (AUT-117).
    await captureService.useCapture({ orgId: requireWorkspaceId(req.activeOrganizationId), userId: req.user!.id }, b.captureId, 'expense', (doc as { _id: unknown })._id, b);
    if (await isApprovalChainEnabled(requireWorkspaceId(req.activeOrganizationId), 'expense')) return ok(res, doc);
    const approvers = await usersWithPermission(TASK_FLOW_PERMISSIONS.TASKFLOW.ACCOUNTS.EXPENSE.APPROVE, req.activeOrganizationId);
    await Promise.all(
      approvers
        .filter((u) => u !== req.user!.id)
        .map((userId) =>
          notifyUser({ userId, eventKey: 'approval_requested', title: 'Expense claim submitted', body: `${b.description} · ${b.currency ?? ''} ${amount}`, link: '/accounts/expenses' }).catch(() => undefined)
        )
    );
    ok(res, doc);
  })
);

// Read a receipt photo into a claim to check and send (AUT-117).
r.post(
  '/expenses/read',
  requireAnyPermission([S.EXPENSE.CLAIM]),
  singleFile(),
  asyncHandler(async (req: R, res) =>
    ok(res, await captureService.readReceipt({ orgId: requireWorkspaceId(req.activeOrganizationId), userId: req.user!.id, permissions: req.user!.permissions ?? [] }, uploadedFile(req)))
  )
);

// Purchase requests I raised (AUT-201): anyone with self-service may ask procurement to buy something.
r.get('/purchase-requests', requireAnyPermission(anySelf), asyncHandler(async (req: R, res) => ok(res, await purchaseRequests.myRequests(req.activeOrganizationId, req.user!.id))));
r.post(
  '/purchase-requests',
  requireAnyPermission(anySelf),
  asyncHandler(async (req: R, res) => res.status(201).json({ success: true, data: await purchaseRequests.createRequest(req.activeOrganizationId, req.user!.id, req.body ?? {}) }))
);
r.post(
  '/purchase-requests/:id/cancel',
  requireAnyPermission(anySelf),
  asyncHandler(async (req: R, res) => ok(res, await purchaseRequests.cancelMyRequest(req.activeOrganizationId, req.user!.id, req.params.id, req.body ?? {})))
);

// Assets assigned to me
r.get(
  '/assets',
  requireAnyPermission([S.ASSET.READ]),
  asyncHandler(async (req: R, res) => {
    const orgOid = toOrgOid(requireWorkspaceId(req.activeOrganizationId));
    const me = new mongoose.Types.ObjectId(req.user!.id);
    const [assets, licenses] = await Promise.all([
      Asset.find({ taskflowOrganizationId: orgOid, assignedUserId: me }).select('assetTag name category status serialNumber manufacturer deviceModel history updatedAt').lean(),
      AssetLicense.find({ taskflowOrganizationId: orgOid, assignedUserIds: me }).select('name vendor renewalDate status seatHistory').lean(),
    ]);
    // Since when: the move that gave it to them (AUT-205), the seat given to them (AUT-204).
    const since = <T extends { at: Date }>(list: T[] | undefined, mine: (h: T) => boolean) => [...(list ?? [])].reverse().find(mine)?.at ?? null;
    ok(res, {
      assets: assets.map(({ history, ...a }) => ({ ...a, assignedAt: since(history, (h) => Boolean(h.toUserId && me.equals(h.toUserId))) })),
      licenses: licenses.map(({ seatHistory, ...l }) => ({ ...l, assignedAt: since(seatHistory, (h) => h.action === 'assigned' && me.equals(h.userId)) })),
    });
  })
);

// Devices (AUT-211): ask for one, sign for one handed to you, and follow your requests.
r.get(
  '/devices',
  requireAnyPermission([S.ASSET.READ]),
  asyncHandler(async (req: R, res) => {
    const [requests, handovers] = await Promise.all([lifecycle.myRequests(req.activeOrganizationId, req.user!.id), lifecycle.myHandovers(req.activeOrganizationId, req.user!.id)]);
    ok(res, { requests, ...handovers });
  })
);
r.post(
  '/device-requests',
  requireAnyPermission([S.ASSET.READ]),
  asyncHandler(async (req: R, res) => {
    res.status(201).json({ success: true, data: await lifecycle.requestDevice(req.activeOrganizationId, req.user!.id, (req.body ?? {}) as Record<string, unknown>) });
  })
);
r.post(
  '/device-requests/:id/cancel',
  requireAnyPermission([S.ASSET.READ]),
  asyncHandler(async (req: R, res) => ok(res, await lifecycle.cancelRequest(req.activeOrganizationId, req.params.id, req.user!.id, { ownOnly: true })))
);
r.post(
  '/handovers/:id/acknowledge',
  requireAnyPermission([S.ASSET.READ]),
  asyncHandler(async (req: R, res) => ok(res, await lifecycle.acknowledgeHandover(req.activeOrganizationId, req.params.id, req.user!.id, (req.body ?? {}) as Record<string, unknown>)))
);

// Company directory (no pay data)
r.get(
  '/directory',
  requireAnyPermission([S.DIRECTORY.READ]),
  asyncHandler(async (req: R, res) => {
    const orgOid = toOrgOid(requireWorkspaceId(req.activeOrganizationId));
    const q = String(req.query.q ?? '').trim();
    const rx = q ? new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : null;
    ok(
      res,
      await HrmsEmployee.find({
        taskflowOrganizationId: orgOid,
        status: { $ne: 'terminated' },
        ...(rx ? { $or: [{ name: rx }, { department: rx }, { designation: rx }, { email: rx }] } : {}),
      })
        .select('name email phone department designation location managerId employeeCode')
        .populate('managerId', 'name')
        .sort({ name: 1 })
        .limit(500)
        .lean()
    );
  })
);

// The HR assistant (AUT-116): questions about your own HR records, answered through the AI layer. Drafts it
// prepares are sent with the ordinary forms above, by you.
const person = (req: R) => ({ orgId: requireWorkspaceId(req.activeOrganizationId), userId: req.user!.id, name: req.user!.name, permissions: req.user!.permissions ?? [], employee: req.employee! });
r.get('/assistant', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) =>
  ok(res, { ...(await assistant.status(person(req))), turns: await assistant.history(person(req)) })));
r.post('/assistant/ask', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await assistant.ask(person(req), req.body ?? {}))));
r.delete('/assistant', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await assistant.clear(person(req)))));
r.post('/assistant/turns/:id/outcome', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) =>
  ok(res, await assistant.outcome(person(req), req.params.id, req.body?.used === true))));

// Questions to HR: from the assistant when it cannot answer, or written by you.
r.get('/questions', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) => ok(res, await assistant.myQuestions(person(req)))));
r.post('/questions', requireAnyPermission(anySelf), loadEmployee, asyncHandler(async (req: R, res) =>
  res.status(201).json({ success: true, data: await assistant.sendQuestion(person(req), req.body ?? {}) })));
