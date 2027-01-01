import { Role } from '../roles/role.model';
import * as retention from './candidateRetention.service';
import * as offers from './offers.service';
import * as hiring from './hiringRequests.service';
import { Organization } from '../organizations/organization.model';
import { env } from '../../config/env';
import { Router, type Request, type Response } from 'express';
import { requireAnyPermission } from '../../middleware/requirePermission';
import { asyncHandler } from '../../utils/asyncHandler';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import * as policy from './policy.service';
import * as holidayImport from './holidayImport';
import * as jobTitles from './jobTitles';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import * as people from './people.service';
import { assertReaches, reachFor } from './dataScope';
import { aiActor, rateLimit } from '../ai/ai.guards';
import * as copilot from './recruitingCopilot/recruiting.service';
import * as reviewHelper from './reviewHelper/reviewHelper.service';
import { HrmsCandidate } from './models/hrmsPeople.model';
import { ApiError } from '../../utils/ApiError';
import * as candidateCv from './candidateCv.service';
import { cvFileField, uploadedCv } from './cvFile';
import { sendStoredFile } from '../uploads/files.service';

const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;
const S = TASK_FLOW_PERMISSIONS.TASKFLOW.SELF;

type R = Request & { activeOrganizationId?: string; user?: { id: string; permissions?: string[] } };
const ws = (req: R) => req.activeOrganizationId;
const can = (req: R, ...perms: string[]) => perms.some((p) => userHasPermission(req.user?.permissions ?? [], p));
const ok = (res: Response, data: unknown) => res.json({ success: true, data });
/** How far this user's HR permissions reach (see dataScope). */
const hr = (req: R) => reachFor(req, 'hr');

/**
 * HR configuration and people processes. Every endpoint is gated by a
 * permission so companies decide (via their own roles) who does what.
 */
export const hrPeopleRouter = Router();
const r = hrPeopleRouter;

// Job titles in use, and joining similar ones (AUT-265).
r.get('/job-titles', requireAnyPermission([H.POLICY.MANAGE, H.EMPLOYEE.UPDATE]), asyncHandler(async (req: R, res) => ok(res, await jobTitles.jobTitlesInUse(toOrgOid(requireWorkspaceId(ws(req)))))));
r.post('/job-titles/join', requireAnyPermission([H.POLICY.MANAGE, H.EMPLOYEE.UPDATE]), asyncHandler(async (req: R, res) => ok(res, await jobTitles.joinJobTitles(toOrgOid(requireWorkspaceId(ws(req))), req.body ?? {}, req.user?.id))));

// Settings, leave types, holidays
r.get(
  '/settings',
  requireAnyPermission([H.POLICY.MANAGE, H.LEAVE.MANAGE, H.RECRUITMENT.MANAGE, H.EMPLOYEE.CREATE, H.EMPLOYEE.UPDATE]),
  asyncHandler(async (req: R, res) => {
    const settings = await policy.getHrSettingsForEditing(ws(req));
    // Where the public careers page lives (AUT-37), to show and share.
    const org = await Organization.findById(ws(req)).select('slug').lean();
    ok(res, { ...settings, careersUrl: org?.slug ? `${env.frontendUrl.replace(/\/$/, '')}/careers/${org.slug}` : null });
  })
);
r.put('/settings', requireAnyPermission([H.POLICY.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await policy.updateHrSettings(ws(req), req.body ?? {}))));

const leaveTypeReaders = [H.POLICY.MANAGE, H.LEAVE.READ, H.LEAVE.MANAGE, S.LEAVE.APPLY];
r.get('/leave-types', requireAnyPermission(leaveTypeReaders), asyncHandler(async (req: R, res) => ok(res, await policy.listLeaveTypes(ws(req), req.query.active === '1'))));
r.post('/leave-types', requireAnyPermission([H.POLICY.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await policy.upsertLeaveType(ws(req), req.body ?? {}))));
r.patch('/leave-types/:id', requireAnyPermission([H.POLICY.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await policy.upsertLeaveType(ws(req), req.body ?? {}, req.params.id))));

r.get('/holidays', requireAnyPermission([...leaveTypeReaders, S.PROFILE.READ]), asyncHandler(async (req: R, res) => ok(res, await policy.listHolidays(ws(req), req.query.year ? Number(req.query.year) : undefined))));
r.post('/holidays', requireAnyPermission([H.POLICY.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await policy.createHoliday(ws(req), req.body ?? {}))));
r.patch('/holidays/:id', requireAnyPermission([H.POLICY.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await policy.updateHoliday(ws(req), req.params.id, req.body ?? {}))));
r.delete('/holidays/:id', requireAnyPermission([H.POLICY.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await policy.deleteHoliday(ws(req), req.params.id))));
// Import holidays (AUT-262): review first, then save the ticked rows.
r.get('/holiday-import/places', requireAnyPermission([H.POLICY.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await holidayImport.importPlaces(ws(req)))));
r.get('/holiday-import/preview', requireAnyPermission([H.POLICY.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await holidayImport.previewPublicHolidays(ws(req), req.query))));
r.post('/holiday-import/preview-csv', requireAnyPermission([H.POLICY.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await holidayImport.previewCsvHolidays(ws(req), req.body ?? {}))));
r.post('/holiday-import', requireAnyPermission([H.POLICY.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await holidayImport.importHolidays(ws(req), req.body ?? {}, req.user?.id))));

r.get('/employees/:id/balances', requireAnyPermission([H.LEAVE.READ, H.LEAVE.MANAGE]), asyncHandler(async (req: R, res) => {
  assertReaches(await hr(req), req.params.id);
  ok(res, await policy.getBalances(ws(req), req.params.id));
}));
r.post(
  '/employees/:id/balances/adjust',
  requireAnyPermission([H.LEAVE.MANAGE]),
  asyncHandler(async (req: R, res) => {
    assertReaches(await hr(req), req.params.id);
    ok(res, await policy.adjustBalance(ws(req), req.params.id, String(req.body?.leaveTypeId ?? ''), Number(req.body?.delta)));
  })
);
r.post(
  '/leave/carry-forward',
  requireAnyPermission([H.POLICY.MANAGE]),
  asyncHandler(async (req: R, res) => ok(res, await policy.carryForward(ws(req), Number(req.body?.fromYear) || new Date().getFullYear() - 1)))
);

// Onboarding / offboarding
r.get('/checklist-templates', requireAnyPermission([H.ONBOARDING.READ, H.ONBOARDING.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.listTemplates(ws(req), req.query.kind as string | undefined))));
r.post('/checklist-templates', requireAnyPermission([H.ONBOARDING.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.saveTemplate(ws(req), req.body ?? {}))));
r.patch('/checklist-templates/:id', requireAnyPermission([H.ONBOARDING.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.saveTemplate(ws(req), req.body ?? {}, req.params.id))));
r.post('/checklists', requireAnyPermission([H.ONBOARDING.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.startChecklist(ws(req), req.body ?? {}, req.user!.id, await hr(req)))));
// Anyone can list checklists with their own tasks (?mine=1); HR sees all.
r.get(
  '/checklists',
  asyncHandler(async (req: R, res) => {
    const manage = can(req, H.ONBOARDING.READ, H.ONBOARDING.MANAGE);
    const query = { ...(req.query as Record<string, string>), ...(manage ? {} : { mine: '1' }) };
    ok(res, await people.listChecklists(ws(req), query, req.user!.id, manage ? await hr(req) : null));
  })
);
r.patch(
  '/checklists/:id/tasks/:taskId',
  asyncHandler(async (req: R, res) =>
    ok(res, await people.setTaskDone(ws(req), req.params.id, req.params.taskId, Boolean(req.body?.done), { id: req.user!.id, canManage: can(req, H.ONBOARDING.MANAGE) }, await hr(req)))
  )
);

// Recruitment
const recRead = [H.RECRUITMENT.READ, H.RECRUITMENT.MANAGE];
/** Recruitment readers see jobs within their reach; anyone sees the jobs of candidates they interview. */
const recruitmentView = async (req: R): Promise<people.RecruitmentView> => ({ userId: req.user!.id, reach: await hr(req), canRead: can(req, ...recRead) });
r.get('/jobs', asyncHandler(async (req: R, res) => ok(res, await people.listJobs(ws(req), req.query.status as string | undefined, await recruitmentView(req)))));
r.post('/jobs', requireAnyPermission([H.RECRUITMENT.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.saveJob(ws(req), req.body ?? {}, undefined, await hr(req)))));
r.patch('/jobs/:id', requireAnyPermission([H.RECRUITMENT.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.saveJob(ws(req), req.body ?? {}, req.params.id, await hr(req)))));
r.get('/jobs/:id/candidates', asyncHandler(async (req: R, res) => ok(res, await people.listCandidates(ws(req), req.params.id, await recruitmentView(req)))));
r.post('/candidates', requireAnyPermission([H.RECRUITMENT.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.saveCandidate(ws(req), req.body ?? {}, undefined, await hr(req)))));
r.patch('/candidates/:id', requireAnyPermission([H.RECRUITMENT.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.saveCandidate(ws(req), req.body ?? {}, req.params.id, await hr(req)))));
r.delete('/candidates/:id', requireAnyPermission([H.RECRUITMENT.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await retention.deleteCandidate(ws(req), req.params.id, req.user!.id, await hr(req)))));
r.post('/candidates/:id/interviews', requireAnyPermission([H.RECRUITMENT.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.addInterview(ws(req), req.params.id, req.body ?? {}, req.user!.id, await hr(req)))));
// Offers (AUT-37): draft → approve → send → the candidate answers online.
const RM = requireAnyPermission([H.RECRUITMENT.MANAGE]);
r.get('/candidates/:id/offers', RM, asyncHandler(async (req: R, res) => ok(res, await offers.listOffers(ws(req), req.params.id))));
r.post('/candidates/:id/offers', RM, asyncHandler(async (req: R, res) => ok(res, await offers.createOffer(ws(req), req.params.id, req.body ?? {}, req.user!.id, req.user!.permissions ?? [], await hr(req)))));
r.patch('/offers/:id', RM, asyncHandler(async (req: R, res) => ok(res, await offers.updateOffer(ws(req), req.params.id, req.body ?? {}, req.user!.permissions ?? []))));
r.post('/offers/:id/submit', RM, asyncHandler(async (req: R, res) => ok(res, await offers.submitOffer(ws(req), req.params.id, req.user!.id))));
// Approving needs pay rights (checked inside), not recruitment rights.
r.post('/offers/:id/approve', asyncHandler(async (req: R, res) => ok(res, await offers.decideOffer(ws(req), req.params.id, 'approve', req.user!.id, req.user!.permissions ?? []))));
r.post('/offers/:id/reject', asyncHandler(async (req: R, res) => ok(res, await offers.decideOffer(ws(req), req.params.id, 'reject', req.user!.id, req.user!.permissions ?? [], (req.body as { note?: string } | undefined)?.note))));
r.post('/offers/:id/send', RM, asyncHandler(async (req: R, res) => ok(res, await offers.sendOffer(ws(req), req.params.id, req.user!.id))));
r.post('/offers/:id/withdraw', RM, asyncHandler(async (req: R, res) => ok(res, await offers.withdrawOffer(ws(req), req.params.id, req.user!.id))));

// Recruiting copilot (AUT-115): suggestions only. Nothing here moves, rejects or ranks a candidate.
r.post('/hiring-requests/:id/ai/job-description', RM, rateLimit, asyncHandler(async (req: R, res) => ok(res, await copilot.draftJobDescription(aiActor(req), req.params.id))));
r.get('/candidates/:id/cv', RM, asyncHandler(async (req: R, res) => {
  const c = await HrmsCandidate.findOne({ _id: req.params.id, taskflowOrganizationId: ws(req) }).select('+cvText jobId').lean();
  if (!c) throw new ApiError(404, 'Candidate not found');
  await people.assertCandidateJobInReach(await hr(req), c.jobId);
  ok(res, { cvText: c.cvText ?? '' });
}));
// The CV file (AUT-287): recruiters attach one and download it; its text fills the CV text above.
r.post('/candidates/:id/cv-file', RM, cvFileField(), asyncHandler(async (req: R, res) => ok(res, await candidateCv.attachCv(ws(req), req.params.id, uploadedCv(req), req.user!.id, await hr(req)))));
r.get('/candidates/:id/cv-file', RM, asyncHandler(async (req: R, res) => {
  const f = await candidateCv.cvFileFor(ws(req), req.params.id, await hr(req));
  await sendStoredFile(res, f.key, f.name, req.headers.range);
}));
r.post('/candidates/:id/ai/match', RM, rateLimit, asyncHandler(async (req: R, res) => ok(res, await copilot.matchCv(aiActor(req), req.params.id, await hr(req)))));
r.get('/candidates/:id/ai-use', requireAnyPermission(recRead), asyncHandler(async (req: R, res) => ok(res, await copilot.aiUseFor(ws(req), req.params.id, await hr(req)))));
r.post('/jobs/:id/ai/interview-kit', RM, rateLimit, asyncHandler(async (req: R, res) => ok(res, await copilot.draftInterviewKit(aiActor(req), req.params.id, String(req.body?.stage ?? ''), await hr(req)))));
r.put('/jobs/:id/interview-kits/:stage', RM, asyncHandler(async (req: R, res) => ok(res, await copilot.saveInterviewKit(ws(req), req.params.id, req.params.stage, req.body ?? {}, req.user!.id, await hr(req)))));
// The interviewers on an interview, or a recruiter: checked inside.
r.post('/candidates/:id/interviews/:interviewId/ai/feedback', rateLimit, asyncHandler(async (req: R, res) => {
  ok(res, await copilot.notesToFeedback(aiActor(req), req.params.id, req.params.interviewId, String(req.body?.notes ?? ''), await hr(req)));
}));
r.put('/candidates/:id/interviews/:interviewId/feedback', asyncHandler(async (req: R, res) => {
  ok(res, await copilot.confirmFeedback(ws(req), req.params.id, req.params.interviewId, req.body ?? {}, { userId: req.user!.id, permissions: req.user!.permissions ?? [] }, await hr(req)));
}));

// Hiring requests and the hiring plan (AUT-41). Reading is open to members: the service shows each
// person only their own requests unless they approve or recruit.
const actorOf = (req: R) => ({ id: req.user!.id, permissions: req.user!.permissions ?? [] });
const HR_REQ = requireAnyPermission([H.HIRING_REQUEST.CREATE, H.RECRUITMENT.MANAGE]);
r.get('/hiring-requests', asyncHandler(async (req: R, res) => ok(res, await hiring.listHiringRequests(ws(req), { status: req.query.status as string | undefined, department: req.query.department as string | undefined, mine: req.query.mine === '1' }, actorOf(req)))));
r.get('/hiring-plan', requireAnyPermission([H.HIRING_REQUEST.APPROVE, H.RECRUITMENT.READ, H.RECRUITMENT.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await hiring.hiringPlan(ws(req), { from: req.query.from as string | undefined, to: req.query.to as string | undefined }))));
r.get('/hiring-requests/:id', asyncHandler(async (req: R, res) => ok(res, await hiring.getHiringRequest(ws(req), req.params.id, actorOf(req)))));
r.post('/hiring-requests', HR_REQ, asyncHandler(async (req: R, res) => ok(res, await hiring.createHiringRequest(ws(req), req.body ?? {}, actorOf(req)))));
r.patch('/hiring-requests/:id', HR_REQ, asyncHandler(async (req: R, res) => ok(res, await hiring.updateHiringRequest(ws(req), req.params.id, req.body ?? {}, actorOf(req)))));
r.post('/hiring-requests/:id/submit', HR_REQ, asyncHandler(async (req: R, res) => ok(res, await hiring.submitHiringRequest(ws(req), req.params.id, actorOf(req)))));
r.post('/hiring-requests/:id/approve', asyncHandler(async (req: R, res) => ok(res, await hiring.decideHiringRequest(ws(req), req.params.id, 'approve', actorOf(req), (req.body as { note?: unknown } | undefined)?.note))));
r.post('/hiring-requests/:id/reject', asyncHandler(async (req: R, res) => ok(res, await hiring.decideHiringRequest(ws(req), req.params.id, 'reject', actorOf(req), (req.body as { note?: unknown } | undefined)?.note))));
r.post('/hiring-requests/:id/cancel', asyncHandler(async (req: R, res) => ok(res, await hiring.cancelHiringRequest(ws(req), req.params.id, actorOf(req)))));
r.post('/hiring-requests/:id/open-job', requireAnyPermission([H.RECRUITMENT.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await hiring.openJobFromRequest(ws(req), req.params.id, actorOf(req), req.body ?? {}))));

/** Roles a hirer can suggest for the new hire's account (AUT-35): names only. */
r.get(
  '/hire/account-roles',
  requireAnyPermission([H.RECRUITMENT.MANAGE]),
  asyncHandler(async (_req: R, res) => ok(res, (await Role.find().select('name').sort({ name: 1 }).lean()).map((x) => ({ _id: String(x._id), name: x.name }))))
);
r.post(
  '/candidates/:id/hire',
  requireAnyPermission([H.RECRUITMENT.MANAGE]),
  asyncHandler(async (req: R, res) => ok(res, await people.hireCandidate(ws(req), req.params.id, req.body ?? {}, req.user!.id, req.user!.permissions ?? [], await hr(req), req.user!.role)))
);

// Appraisals
r.get('/review-cycles', asyncHandler(async (req: R, res) => ok(res, await people.listCycles(ws(req)))));
r.post('/review-cycles', requireAnyPermission([H.APPRAISAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.saveCycle(ws(req), req.body ?? {}, undefined, await hr(req)))));
r.patch('/review-cycles/:id', requireAnyPermission([H.APPRAISAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.saveCycle(ws(req), req.body ?? {}, req.params.id, await hr(req)))));
r.post('/review-cycles/:id/launch', requireAnyPermission([H.APPRAISAL.MANAGE]), asyncHandler(async (req: R, res) => ok(res, await people.launchCycle(ws(req), req.params.id, req.user!.id, await hr(req)))));
r.get(
  '/reviews',
  asyncHandler(async (req: R, res) =>
    ok(res, await people.listReviews(ws(req), req.query as Record<string, string>, req.user!.id, can(req, H.APPRAISAL.READ, H.APPRAISAL.MANAGE), await hr(req)))
  )
);
// Review helper (AUT-119): the evidence pack and drafts for the reviewer, the wording check, and what the person sees.
r.get('/reviews/:id/evidence', asyncHandler(async (req: R, res) => ok(res, await reviewHelper.evidenceFor(aiActor(req), req.params.id, await hr(req), req.query.refresh === '1'))));
r.post('/reviews/:id/ai/draft', rateLimit, asyncHandler(async (req: R, res) => ok(res, await reviewHelper.draftReview(aiActor(req), req.params.id, await hr(req)))));
r.post('/reviews/:id/wording-check', asyncHandler(async (req: R, res) => ok(res, await reviewHelper.checkReviewText(aiActor(req), req.params.id, await hr(req), (req.body as { text?: unknown } | undefined)?.text))));
r.get('/reviews/:id/evidence-shown', asyncHandler(async (req: R, res) => ok(res, await reviewHelper.evidenceShownToMe(String(ws(req)), req.params.id, req.user!.id))));
r.patch(
  '/reviews/:id',
  asyncHandler(async (req: R, res) =>
    ok(res, await people.submitReview(ws(req), req.params.id, req.body ?? {}, req.user!.id, can(req, H.APPRAISAL.MANAGE), await hr(req)))
  )
);
