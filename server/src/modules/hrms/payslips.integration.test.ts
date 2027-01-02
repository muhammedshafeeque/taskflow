/**
 * AUT-189: marking the run paid tells everyone their payslip is ready; with emailing on, each gets a PDF locked with
 * the workspace's password rule and no figures in the email; Jo downloads a PDF and the yearly summary in Me; Sam,
 * who has left, gets a link that works without signing in; HR downloads every payslip of the run as a zip.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../config/env';
import { User } from '../auth/user.model';
import { Role } from '../roles/role.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { authMiddleware } from '../../middleware/auth.middleware';
import { errorHandler } from '../../middleware/errorHandler';
import { selfServiceRouter } from '../me/selfService.routes';
import { hrmsRoutes } from './hrms.routes';
import { publicPayslipRoutes } from './publicHiring.routes';
import { HrmsEmployee } from './models/hrmsEmployee.model';
import { HrmsPayrollRun } from './models/hrmsPayroll.model';
import { generatePayrollRun, setPayrollRunStatus } from './payroll.service';
import { payslipPassword, updatePayslipSettings } from './payslipDelivery.service';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { sendCustomerEmail } from '../../services/email.service';
import { pdfText } from '../billing/pdf/pdfText.testUtil';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/email.service', () => {
  const actual = jest.requireActual('../../services/email.service');
  return { ...actual, sendCustomerEmail: jest.fn().mockResolvedValue(undefined) };
});
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org: mongoose.Types.ObjectId;
let runId = '';
const emp: Record<string, string> = {};
const uid: Record<string, string> = {};
const token: Record<string, string> = {};
const get = (who: string, path: string) => fetch(base + path, { headers: token[who] ? { Authorization: `Bearer ${token[who]}` } : {} });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/me/hr', authMiddleware, selfServiceRouter);
  app.use('/hrms', hrmsRoutes);
  app.use('/public/payslips', publicPayslipRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server?.close();
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  jest.clearAllMocks();
  await mongoose.connection.dropDatabase();
  org = (await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id as mongoose.Types.ObjectId;
  const hr = await Role.create({ name: 'Payroll', permissions: ['taskflow.hr.payroll.read', 'taskflow.hr.payroll.manage', 'taskflow.self.payslip.read', 'taskflow.hr.scope.all'] });
  const staff = await Role.create({ name: 'Staff', permissions: ['taskflow.self.payslip.read'] });
  for (const [name, code] of [['hana', 'H1'], ['jo', 'E1'], ['sam', 'E2']] as const) {
    const user = await User.create({ email: `${name}@co.test`, name, password: 'Passw0rd!x', mustChangePassword: false, roleId: name === 'hana' ? hr._id : staff._id });
    uid[name] = String(user._id);
    await OrganizationMember.create({ organization: org, user: user._id, role: 'org_member', status: 'active' });
    token[name] = (await createToken(String(user._id), String(org), { name: 't' })).token;
    emp[name] = String((await HrmsEmployee.create({ taskflowOrganizationId: org, userId: user._id, employeeCode: code, name, email: `${name}@co.test`, joinedDate: new Date('2024-04-01'), status: 'active', annualCtc: 120000, currency: 'INR' }))._id);
  }
  await updatePayslipSettings(String(org), { emailPayslips: true, passwordRule: 'code_joined', leaverLinkDays: 10 }, uid.hana);
  const run = await generatePayrollRun(String(org), '2026-11', uid.hana);
  runId = String((run as { _id: unknown })._id);
  await setPayrollRunStatus(String(org), runId, 'finalized', String(new mongoose.Types.ObjectId()), { permissions: ['taskflow.hr.payroll.approve'] });
  // Sam leaves before the run is paid.
  await HrmsEmployee.updateOne({ _id: emp.sam }, { $set: { status: 'terminated', exitDate: new Date('2026-11-30'), accessClosedAt: new Date() } });
  await setPayrollRunStatus(String(org), runId, 'paid', uid.hana);
});

describe('payslips (AUT-189)', () => {
  it('tells people on the run and emails a locked PDF with no figures in the email', async () => {
    const calls = (notifyUser as jest.Mock).mock.calls.map((c) => c[0]).filter((c) => c.eventKey === 'hr_payslip_ready');
    expect(calls.map((c) => c.userId).sort()).toEqual([uid.hana, uid.jo].sort());
    expect(calls[0].title).toBe('Your November 2026 payslip is ready');

    const mails = (sendCustomerEmail as jest.Mock).mock.calls;
    expect(mails.map((m) => m[0]).sort()).toEqual(['hana@co.test', 'jo@co.test', 'sam@co.test']);
    const net = (await HrmsPayrollRun.findById(runId).lean())!.payslips.find((p) => String(p.employeeId) === emp.jo)!.net!;
    for (const [to, subject, html, files] of mails) {
      expect(subject).toBe('Your November 2026 payslip');
      expect(html).not.toContain(net.toLocaleString('en-US'));
      expect(html).toContain('employee code in capitals');
      const pdf = Buffer.from(files[0].content, 'base64').toString('latin1');
      expect(pdf).toContain('/Encrypt');
      expect(pdf).not.toContain('Net pay');
      expect(html.includes('/payslip/')).toBe(to === 'sam@co.test');
    }
    expect(await payslipPassword(org, emp.jo, 'code_joined')).toBe('E101042024');
  });

  it('lets Jo download a PDF and the yearly summary in Me', async () => {
    const pdf = await get('jo', `/me/hr/payslips/${runId}/pdf`);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get('content-type')).toContain('application/pdf');
    const buf = Buffer.from(await pdf.arrayBuffer());
    const text = buf.toString('latin1');
    expect(text.startsWith('%PDF')).toBe(true);
    // Drawn with the Noto fonts since AUT-419, so the text is read back through the fonts' maps.
    expect(pdfText(buf).join('\n')).toContain('Net pay');
    expect(text).not.toContain('/Encrypt');

    const run = (await HrmsPayrollRun.findById(runId).lean())!;
    const mine = run.payslips.find((p) => String(p.employeeId) === emp.jo)!;
    const summary = ((await (await get('jo', '/me/hr/payslips/summary?fy=2026')).json()) as { data: unknown }).data;
    expect(summary).toMatchObject({ financialYear: '2026-27', months: [{ period: '2026-11', net: mine.net }], totals: { net: mine.net, gross: mine.gross } });
    expect((await get('jo', '/me/hr/payslips/summary?fy=2026&format=pdf')).headers.get('content-type')).toContain('application/pdf');
    // Someone else's payslip is not Jo's to download.
    expect((await get('jo', `/me/hr/payslips/${new mongoose.Types.ObjectId()}/pdf`)).status).toBe(404);
  });

  it("never shows someone else's payslip when the link is changed (AUT-408)", async () => {
    // Kim joined after the run, so the run has no payslip of theirs, only Jo's and the others'.
    const staff = await Role.findOne({ name: 'Staff' }).lean();
    const kim = await User.create({ email: 'kim@co.test', name: 'kim', password: 'Passw0rd!x', mustChangePassword: false, roleId: staff!._id });
    await OrganizationMember.create({ organization: org, user: kim._id, role: 'org_member', status: 'active' });
    token.kim = (await createToken(String(kim._id), String(org), { name: 't' })).token;
    await HrmsEmployee.create({ taskflowOrganizationId: org, userId: kim._id, employeeCode: 'E3', name: 'kim', email: 'kim@co.test', joinedDate: new Date('2026-12-01'), status: 'active', annualCtc: 120000, currency: 'INR' });
    for (const path of [`/me/hr/payslips/${runId}`, `/me/hr/payslips/${runId}/pdf`]) {
      const res = await get('kim', path);
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain('Net pay');
    }
    expect((await (await get('kim', '/me/hr/payslips')).json()) as { data: unknown[] }).toMatchObject({ data: [] });
  });

  it("gives Sam, who left, a link that works without signing in until it expires", async () => {
    const html = (sendCustomerEmail as jest.Mock).mock.calls.find((m) => m[0] === 'sam@co.test')![2] as string;
    const link = /\/payslip\/([A-Za-z0-9._-]+)/.exec(html)![1];
    const res = await get('nobody', `/public/payslips/${link}`);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).toString('latin1')).toContain('/Encrypt');
    expect((await get('nobody', '/public/payslips/not-a-token')).status).toBe(404);
    const old = jwt.sign({ sub: `${runId}:${emp.sam}`, purpose: 'payslip_download', exp: Math.floor(Date.now() / 1000) - 60 }, env.jwtSecret);
    expect((await get('nobody', `/public/payslips/${old}`)).status).toBe(410);
  });

  it('lets HR download every payslip of the run as a zip', async () => {
    const res = await get('hana', `/hrms/payroll/runs/${runId}/payslips.zip`);
    expect(res.status).toBe(200);
    const buf = Buffer.from(await res.arrayBuffer());
    expect(buf.subarray(0, 2).toString()).toBe('PK');
    expect(buf.toString('latin1')).toContain('Payslip-E1-2026-11.pdf');
    expect((await get('jo', `/hrms/payroll/runs/${runId}/payslips.zip`)).status).toBe(403);
  });
});
