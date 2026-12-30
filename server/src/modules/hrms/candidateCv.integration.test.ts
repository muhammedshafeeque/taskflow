/**
 * AUT-287: a candidate's CV as a file. The careers page takes a PDF or Word file, recruiters can attach one, the
 * text goes into the CV text the recruiting copilot reads, and the file stays private to recruitment.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { Readable } from 'stream';
import JSZip from 'jszip';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../config/env';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { callModel } from '../../services/ai.service';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { createToken } from '../apiTokens/apiToken.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { Role } from '../roles/role.model';
import { HrmsCandidate, HrmsJobOpening } from './models/hrmsPeople.model';
import { HrmsSettings } from './models/hrmsPolicy.model';

// Files live in memory here, not in the uploads folder.
const mockFiles = new Map<string, { body: Buffer; type: string }>();
jest.mock('../../services/storage', () => {
  const driver = {
    put: async (key: string, body: Buffer, type: string) => void mockFiles.set(key, { body, type }),
    get: async (key: string) => (mockFiles.has(key) ? { stream: Readable.from([mockFiles.get(key)!.body]), ranged: false } : null),
    remove: async (key: string) => void mockFiles.delete(key),
  };
  return {
    getStorage: () => driver,
    locateStoredObject: async (key: string) => (mockFiles.has(key) ? { driver, stat: { size: mockFiles.get(key)!.body.length, contentType: mockFiles.get(key)!.type } } : null),
    readStoredObject: async (key: string) => driver.get(key),
  };
});
// pdf.js runs its worker as an ES module, which Jest can't load; the PDF reader is checked in cvFile.test.ts.
jest.mock('pdf-parse', () => ({
  PDFParse: class {
    async getText() {
      return { text: 'Frontend engineer\nSkills: React, TypeScript, GraphQL' };
    }
    async destroy() {}
  },
}));
jest.mock('../../services/ai.service', () => ({ ...jest.requireActual('../../services/ai.service'), callModel: jest.fn() }));
jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const H = T.HR;

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let orgOid: mongoose.Types.ObjectId;
let jobId = '';
const token: Record<string, string> = {};
let sent: string[] = [];

type Upload = { name: string; bytes: Buffer; type: string };

async function call(who: string | null, method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${token[who]}` } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

async function send(who: string | null, path: string, fields: Record<string, string>, file?: Upload) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  if (file) form.append('cv', new Blob([new Uint8Array(file.bytes)], { type: file.type }), file.name);
  const res = await fetch(`${base}/api${path}`, { method: 'POST', headers: who ? { Authorization: `Bearer ${token[who]}` } : {}, body: form });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

async function wordCv(...lines: string[]): Promise<Upload> {
  const zip = new JSZip();
  const body = lines.map((l) => `<w:p><w:r><w:t>${l}</w:t></w:r></w:p>`).join('');
  zip.file('word/document.xml', `<?xml version="1.0"?><w:document><w:body>${body}</w:body></w:document>`);
  return { name: 'Anna CV.docx', bytes: await zip.generateAsync({ type: 'nodebuffer' }), type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' };
}
const pdfCv: Upload = { name: 'cv.pdf', bytes: Buffer.from('%PDF-1.7\n1 0 obj << >> endobj\n%%EOF'), type: 'application/pdf' };
const apply = (fields: Record<string, string>, file?: Upload) => send(null, `/public/careers/northwind/jobs/${jobId}/apply`, fields, file);

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  Object.assign(env, { isClaudeEnabled: true, claudeApiKey: 'k' });
  (callModel as jest.Mock).mockImplementation(async (_cfg, r: { user: string }) => {
    sent.push(r.user);
    return { text: JSON.stringify({ summary: 'Shows React.', mustHave: [], niceToHave: [] }), model: 'm', refused: false, usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } };
  });
});
afterAll(async () => {
  await flushAuditLogs();
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

/** helen recruits; ivan only interviews. */
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  mockFiles.clear();
  sent = [];
  const [recruiter, interviewer] = await Role.create([
    { name: 'Recruiter', permissions: [H.RECRUITMENT.MANAGE, H.RECRUITMENT.READ, H.SCOPE.ALL, T.AI.USE] },
    { name: 'Interviewer', permissions: [T.AI.USE] },
  ]);
  const org = await Organization.create({ name: 'Northwind Studio', slug: 'northwind', createdBy: new mongoose.Types.ObjectId() });
  orgOid = org._id as mongoose.Types.ObjectId;
  for (const [name, role] of Object.entries({ helen: recruiter, ivan: interviewer })) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: role._id });
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(String(u._id), String(org._id), { name: 't' })).token;
  }
  await HrmsSettings.create({ taskflowOrganizationId: orgOid, careersPageEnabled: true });
  jobId = String((await HrmsJobOpening.create({
    taskflowOrganizationId: orgOid, title: 'Frontend engineer', openings: 1, stages: ['Applied', 'Technical'], status: 'open', published: true,
    mustHaveSkills: ['React', 'TypeScript'],
  }))._id);
});

describe('CV files (AUT-287)', () => {
  it('takes a Word CV on the careers page, reads its text for the copilot and keeps the file private', async () => {
    const r = await apply({ name: 'Anna Example', email: 'anna@x.test' }, await wordCv('Frontend engineer', '5 years of React and TypeScript'));
    expect(r.status).toBe(200);
    const id = r.body.data.candidateId as string;

    const saved = await HrmsCandidate.findById(id).select('+cvText +cvFile').lean();
    expect(saved).toMatchObject({ cvText: 'Frontend engineer\n5 years of React and TypeScript', cvFileName: 'Anna CV.docx', source: 'careers_page' });
    expect(mockFiles.get(saved!.cvFile!.key!)?.type).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document');

    // Candidate lists show that a CV is attached, never its text or where it is stored.
    const list = await call('helen', 'GET', `/hrms/jobs/${jobId}/candidates`);
    expect(list.status).toBe(200);
    const row = list.body.data.find((c: { _id: string }) => c._id === id);
    expect(row).toMatchObject({ cvFileName: 'Anna CV.docx' });
    expect(row).not.toHaveProperty('cvText');
    expect(row).not.toHaveProperty('cvFile');
    expect(JSON.stringify(list.body)).not.toContain(saved!.cvFile!.key!);

    // A recruiter downloads it; someone without recruitment rights can't.
    const file = await fetch(`${base}/api/hrms/candidates/${id}/cv-file`, { headers: { Authorization: `Bearer ${token.helen}` } });
    expect(file.status).toBe(200);
    expect(file.headers.get('content-disposition')).toContain('Anna CV.docx');
    expect((await call('ivan', 'GET', `/hrms/candidates/${id}/cv-file`)).status).toBe(403);
    expect((await call(null, 'GET', `/hrms/candidates/${id}/cv-file`)).status).toBe(401);

    // The copilot compares it without anyone pasting the CV.
    const match = await call('helen', 'POST', `/hrms/candidates/${id}/ai/match`);
    expect(match.status).toBe(200);
    expect(sent.at(-1)).toContain('5 years of React and TypeScript');
  });

  it('reads a PDF CV too, and still takes the form as JSON with only a link', async () => {
    const r = await apply({ name: 'Ben', email: 'ben@x.test' }, pdfCv);
    expect(r.status).toBe(200);
    expect(await HrmsCandidate.findById(r.body.data.candidateId).select('+cvText').lean()).toMatchObject({ cvText: 'Frontend engineer\nSkills: React, TypeScript, GraphQL', cvFileName: 'cv.pdf' });

    const json = await call(null, 'POST', `/public/careers/northwind/jobs/${jobId}/apply`, { name: 'Cy', email: 'cy@x.test', resumeUrl: 'https://cv.test/cy.pdf' });
    expect(json.status).toBe(200);
    expect(await HrmsCandidate.findOne({ email: 'cy@x.test' }).lean()).toMatchObject({ resumeUrl: 'https://cv.test/cy.pdf' });
  });

  it('refuses other files and stores nothing when the application is refused', async () => {
    const doc = await apply({ name: 'Dee', email: 'dee@x.test' }, { name: 'cv.doc', bytes: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), type: 'application/msword' });
    expect(doc.status).toBe(400);
    expect(doc.body.message).toMatch(/Save the CV as PDF or \.docx/);
    const fake = await apply({ name: 'Dee', email: 'dee@x.test' }, { name: 'cv.pdf', bytes: Buffer.from('<script>alert(1)</script>'), type: 'application/pdf' });
    expect(fake.status).toBe(400);
    expect((await apply({ name: 'Dee', email: 'dee@x.test' }, { name: 'cv.html', bytes: Buffer.from('<html></html>'), type: 'text/html' })).status).toBe(400);
    expect(await HrmsCandidate.exists({ email: 'dee@x.test' })).toBeNull();

    // A second application, and bots, leave no file behind.
    expect((await apply({ name: 'Eve', email: 'eve@x.test' }, await wordCv('First'))).status).toBe(200);
    expect(mockFiles.size).toBe(1);
    expect((await apply({ name: 'Eve', email: 'eve@x.test' }, await wordCv('Again'))).status).toBe(409);
    expect((await apply({ name: 'Bot', email: 'bot@x.test', website: 'spam.test' }, await wordCv('Spam'))).status).toBe(200);
    expect(mockFiles.size).toBe(1);
    expect(await HrmsCandidate.exists({ email: 'bot@x.test' })).toBeNull();
  });

  it('lets a recruiter attach a CV that replaces the old file and text, and keeps pasted text when none can be read', async () => {
    const cand = await HrmsCandidate.create({ taskflowOrganizationId: orgOid, jobId, name: 'Fay', email: 'fay@x.test', stage: 'Applied', status: 'active', cvText: 'Pasted by hand' });
    const path = `/hrms/candidates/${cand._id}/cv-file`;

    expect((await send('ivan', path, {}, await wordCv('React'))).status).toBe(403);
    expect((await send('helen', path, {})).status).toBe(400);

    const first = await send('helen', path, {}, await wordCv('React and TypeScript'));
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ cvFileName: 'Anna CV.docx', cvText: 'React and TypeScript', textRead: true });
    const firstKey = (await HrmsCandidate.findById(cand._id).select('+cvFile').lean())!.cvFile!.key!;

    // An image-only file gives no text: the file is kept, the text already there stays.
    const empty = await send('helen', path, {}, await wordCv(''));
    expect(empty.body.data).toEqual({ cvFileName: 'Anna CV.docx', cvText: 'React and TypeScript', textRead: false });
    const after = await HrmsCandidate.findById(cand._id).select('+cvFile +cvText').lean();
    expect(after!.cvText).toBe('React and TypeScript');
    expect(after!.cvFile!.key).not.toBe(firstKey);
    expect(mockFiles.has(firstKey)).toBe(false);
    expect(mockFiles.size).toBe(1);

    // A candidate that isn't there is not found.
    expect((await call('helen', 'GET', `/hrms/candidates/${new mongoose.Types.ObjectId()}/cv-file`)).status).toBe(404);
  });
});
