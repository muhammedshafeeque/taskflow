import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { autoIssue, issueLetter, listTemplates, myLetters, previewLetter, requestLetter, revokeLetter, saveLetterSettings, verifyLetter } from './letters.service';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsEmployeeDocument } from './models/hrmsEmployeeDocument.model';
import { HrmsLetter } from './models/hrmsLetter.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../uploads/files.service', () => ({ saveUpload: jest.fn().mockImplementation(async (f: { originalName: string; mimeType: string; buffer: Buffer }) => ({ key: `k/${f.originalName}`, originalName: f.originalName, mimeType: f.mimeType, size: f.buffer.length })) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let ws = '';
let org: mongoose.Types.ObjectId;
let jo: InstanceType<typeof HrmsEmployee>;
let sam: InstanceType<typeof HrmsEmployee>;
let hana = '';
const pay = () => ({ id: hana, canSeePay: true });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const owner = await User.create({ name: 'owner', email: 'o@x.test' });
  const o = await Organization.create({ name: 'Acme', slug: 'acme', createdBy: owner._id });
  org = o._id as mongoose.Types.ObjectId;
  ws = String(org);
  hana = String((await User.create({ name: 'hana', email: 'h@x.test' }))._id);
  const joUser = await User.create({ name: 'jo', email: 'j@x.test' });
  jo = await HrmsEmployee.create({ taskflowOrganizationId: org, userId: joUser._id, employeeCode: 'E1', name: 'Jo', designation: 'Engineer', joinedDate: new Date('2024-01-01'), annualCtc: 1200000, currency: 'INR' });
  sam = await HrmsEmployee.create({ taskflowOrganizationId: org, employeeCode: 'E2', name: 'Sam', designation: 'Designer', joinedDate: new Date('2023-01-01'), exitDate: new Date('2026-12-20'), status: 'terminated' });
});

describe('HR letters (AUT-185)', () => {
  it('Jo asks for a salary certificate, Hana issues it, it is in documents and checks out', async () => {
    const req = await requestLetter(ws, jo, { kind: 'salary_certificate', purpose: 'a home loan' }, String(jo.userId));
    await expect(previewLetter(ws, { letterId: req._id }, { canSeePay: false }, null)).rejects.toThrow('pay');
    const pre = await previewLetter(ws, { letterId: req._id }, { canSeePay: true }, null);
    expect(pre.body).toContain('INR 12,00,000');
    expect(pre.body).toContain('a home loan');
    const issued = await issueLetter(ws, { letterId: req._id }, pay(), null);
    expect(issued).toMatchObject({ status: 'issued', number: 'LTR-0001' });
    expect(await HrmsEmployeeDocument.countDocuments({ employeeId: jo._id, number: 'LTR-0001' })).toBe(1);
    const mine = await myLetters(ws, jo);
    expect(mine.letters[0].status).toBe('issued');
    const check = await verifyLetter('acme', issued!.verificationCode!);
    expect(check).toMatchObject({ valid: true, letter: 'Salary certificate', name: 'Jo', number: 'LTR-0001' });
    expect(check).not.toHaveProperty('body');
    await revokeLetter(ws, String(issued!._id), 'Issued by mistake', hana, null);
    expect(await verifyLetter('acme', issued!.verificationCode!)).toMatchObject({ valid: false, withdrawn: true });
    expect(await verifyLetter('acme', 'NOTACODE1')).toEqual({ valid: false });
  });

  it("issues Sam's relieving and experience letters on exit once a signatory is set, and only once", async () => {
    expect(await autoIssue(org, sam._id, 'exit')).toEqual([]);
    await saveLetterSettings(ws, { signatoryName: 'Hana Rao', signatoryTitle: 'HR Manager' }, undefined, hana);
    const first = await autoIssue(org, sam._id, 'exit');
    expect(first).toHaveLength(2);
    expect(await autoIssue(org, sam._id, 'exit')).toEqual([]);
    const titles = (await HrmsLetter.find({ employeeId: sam._id }).lean()).map((l) => l.title).sort();
    expect(titles).toEqual(['Experience letter', 'Relieving letter']);
  });

  it('only shows requestable templates in Me', async () => {
    await listTemplates(ws);
    const mine = await myLetters(ws, jo);
    expect(mine.kinds.map((k) => k.kind)).not.toContain('relieving');
    await expect(requestLetter(ws, jo, { kind: 'relieving', purpose: 'x' }, String(jo.userId))).rejects.toThrow('Choose a letter');
  });
});
