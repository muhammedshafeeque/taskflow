/** AUT-372: delete a candidate with their CV, and purge closed applications after the HR retention time. */
import { Readable } from 'stream';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { HrmsCandidate, HrmsJobOpening } from './models/hrmsPeople.model';
import { HrmsOffer } from './models/hrmsOffer.model';
import { HrmsSettings } from './models/hrmsPolicy.model';
import { HrmsRecruitingAiUse } from './recruitingCopilot/recruiting.service';
import { AiActivity } from '../ai/layer/ai.models';
import { ApprovalRequest } from '../approvals/approval.models';
import { AuditLog } from '../auditLogs/auditLog.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { deleteCandidate, purgeOldApplications } from './candidateRetention.service';
import { saveCandidate } from './people.service';
import { updateHrSettings } from './policy.service';

const mockFiles = new Map<string, Buffer>();
jest.mock('../../services/storage', () => {
  const driver = {
    put: async (key: string, body: Buffer) => void mockFiles.set(key, body),
    get: async (key: string) => (mockFiles.has(key) ? { stream: Readable.from([mockFiles.get(key)!]), ranged: false } : null),
    remove: async (key: string) => void mockFiles.delete(key),
  };
  return { getStorage: () => driver };
});
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const org = new mongoose.Types.ObjectId();
const ws = String(org);
const user = String(new mongoose.Types.ObjectId());
let jobId: mongoose.Types.ObjectId;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  jobId = (await HrmsJobOpening.create({ taskflowOrganizationId: org, title: 'Engineer', stages: ['Applied', 'Hired'] }))._id;
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const candidate = async (over: Record<string, unknown> = {}) => {
  const key = `cv/${new mongoose.Types.ObjectId()}.pdf`;
  mockFiles.set(key, Buffer.from('cv'));
  const c = await HrmsCandidate.create({ taskflowOrganizationId: org, jobId, name: 'Asha', email: 'asha@example.com', stage: 'Applied', cvText: 'React', cvFile: { key, name: 'cv.pdf' }, aiMatch: { summary: 'Good' }, ...over });
  return { id: String(c._id), key };
};

it('deletes a candidate with their CV file, offers, copilot records and prompts, and logs it', async () => {
  const { id, key } = await candidate();
  const offer = await HrmsOffer.create({ taskflowOrganizationId: org, candidateId: id, jobId, annualCtc: 900000, currency: 'INR', createdBy: user, status: 'pending_approval' });
  const approval = await ApprovalRequest.create({ taskflowOrganizationId: org, recordType: 'offer', recordId: offer._id, title: 'Offer: Asha', requestedBy: user });
  const ai = await AiActivity.create({ taskflowOrganizationId: org, feature: 'recruiting_copilot', provider: 'x', model: 'y', prompt: 'CV of Asha', reply: 'Match', expiresAt: new Date(Date.now() + 86_400_000) });
  await HrmsRecruitingAiUse.create({ taskflowOrganizationId: org, kind: 'cv_match', candidateId: id, jobId, userId: user, aiActivityId: String(ai._id) });

  await expect(deleteCandidate(ws, id, user, null)).resolves.toEqual({ deleted: true });
  expect(await HrmsCandidate.exists({ _id: id })).toBeNull();
  expect(mockFiles.has(key)).toBe(false);
  expect(await HrmsOffer.exists({ _id: offer._id })).toBeNull();
  expect(await ApprovalRequest.findById(approval._id).lean()).toMatchObject({ status: 'cancelled', title: 'Offer: deleted candidate' });
  expect(await HrmsRecruitingAiUse.countDocuments({ candidateId: id })).toBe(0);
  const kept = await AiActivity.findById(ai._id).select('+prompt +reply').lean();
  expect(kept).toBeTruthy();
  expect(kept?.prompt).toBeUndefined();
  expect(kept?.reply).toBeUndefined();
  await flushAuditLogs();
  const log = await AuditLog.findOne({ action: 'hrms.candidate.deleted', resourceId: id }).lean();
  expect(log).toBeTruthy();
  expect(JSON.stringify(log)).not.toContain('asha@example.com');

  await expect(deleteCandidate(ws, id, user, null)).rejects.toMatchObject({ statusCode: 404 });
  const hired = await candidate({ status: 'hired' });
  await expect(deleteCandidate(ws, hired.id, user, null)).rejects.toMatchObject({ statusCode: 400 });
  // Another workspace can't delete it.
  await expect(deleteCandidate(String(new mongoose.Types.ObjectId()), hired.id, user, null)).rejects.toMatchObject({ statusCode: 404 });
});

it('purges rejected and withdrawn applications only after the retention time, and keeps everything when none is set', async () => {
  const old = await candidate();
  await saveCandidate(ws, { status: 'rejected' }, old.id);
  const recent = await candidate();
  await saveCandidate(ws, { status: 'withdrawn' }, recent.id);
  const active = await candidate();
  await HrmsCandidate.updateOne({ _id: old.id }, { $set: { closedAt: new Date(Date.now() - 200 * 86_400_000) } });
  await HrmsCandidate.updateOne({ _id: active.id }, { $set: { updatedAt: new Date(Date.now() - 900 * 86_400_000) } }, { timestamps: false });

  expect(await purgeOldApplications()).toBe(0); // no retention time set
  await expect(updateHrSettings(ws, { candidateRetentionDays: 5 })).rejects.toMatchObject({ statusCode: 400 });
  await updateHrSettings(ws, { candidateRetentionDays: 180 });
  expect((await HrmsSettings.findOne({ taskflowOrganizationId: org }).lean())?.candidateRetentionDays).toBe(180);

  expect(await purgeOldApplications()).toBe(1);
  expect(await HrmsCandidate.exists({ _id: old.id })).toBeNull();
  expect(mockFiles.has(old.key)).toBe(false);
  expect(await HrmsCandidate.exists({ _id: recent.id })).toBeTruthy();
  expect(await HrmsCandidate.exists({ _id: active.id })).toBeTruthy();
  await flushAuditLogs();
  expect(await AuditLog.findOne({ action: 'hrms.candidate.purged', resourceId: old.id }).lean()).toMatchObject({ actorType: 'system' });

  // Reopening clears the close date, so an active candidate is never purged.
  await saveCandidate(ws, { status: 'active' }, recent.id);
  expect((await HrmsCandidate.findById(recent.id).lean())?.closedAt).toBeNull();
  await updateHrSettings(ws, { candidateRetentionDays: '' });
  expect((await HrmsSettings.findOne({ taskflowOrganizationId: org }).lean())?.candidateRetentionDays).toBeNull();
});
