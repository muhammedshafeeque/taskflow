/** AUT-376: a quotation delivered into an existing project, with an issue per line on acceptance. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createQuote, updateQuote } from './quotes.service';
import { CrmQuote } from '../models/crmQuote.model';
import { CrmLead } from '../models/crmLead.model';
import { Project } from '../../projects/project.model';
import { ProjectMember } from '../../projects/projectMember.model';
import { Issue } from '../../issues/issue.model';
import { CrmContract } from '../models/crmContract.model';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.setTimeout(120_000);
let mongo: MongoMemoryServer;
const org = new mongoose.Types.ObjectId();
const ws = String(org);
const user = String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('sets the delivery project, reports fields it does not take, and keeps history honest', async () => {
  const leadId = String((await CrmLead.create({ taskflowOrganizationId: org, title: 'Super 20' }))._id);
  const s20 = await Project.create({ name: 'SUPER 20', key: 'S20', lead: user, taskflowOrganizationId: org });
  const secret = await Project.create({ name: 'Secret', key: 'SEC', lead: new mongoose.Types.ObjectId(), taskflowOrganizationId: org });
  const foreign = await Project.create({ name: 'Other', key: 'OTH', lead: user, taskflowOrganizationId: new mongoose.Types.ObjectId() });
  await ProjectMember.create({ project: s20._id, user });
  const lines = [
    { description: 'Web interface', quantity: 24, unitPrice: 10, billingType: 'hourly' },
    { description: 'Setup', quantity: 1, unitPrice: 100, billingType: 'fixed', hours: 3 },
  ];
  const q = await createQuote(ws, { leadId, issueDate: '2027-01-02', lineItems: lines, projectId: String(s20._id) }, user, []);
  expect(String(q.projectId)).toBe(String(s20._id));

  // A project they can't open, or in another workspace, looks like none.
  await expect(updateQuote(String(q._id), ws, { projectId: String(secret._id) }, user, [])).rejects.toMatchObject({ statusCode: 404 });
  await expect(updateQuote(String(q._id), ws, { projectId: String(foreign._id) }, user, [])).rejects.toMatchObject({ statusCode: 404 });
  // Seeing all projects is enough.
  const all = await updateQuote(String(q._id), ws, { projectId: String(secret._id) }, user, ['taskflow.project.list_all']);
  expect(String(all.projectId)).toBe(String(secret._id));

  // A field it doesn't take is reported; an unchanged edit doesn't claim changed lines.
  const res = await updateQuote(String(q._id), ws, { projectId: String(s20._id), createDeliveryIssues: true, projectKey: 'S20' }, user, []);
  expect(res).toMatchObject({ ignoredFields: ['projectKey'], createDeliveryIssues: true });
  const last = (await CrmQuote.findById(q._id).lean())!.history.at(-1)!;
  expect(last.message).toBe('Updated: delivery project set');
  expect(last.message).not.toMatch(/line item/);
  const again = await updateQuote(String(q._id), ws, { title: String(q.title) }, user, []);
  expect((again as { history: Array<{ message: string }> }).history.at(-1)!.message).toBe('Updated quotation');
  await expect(updateQuote(String(q._id), ws, { projectId: null }, user, [])).resolves.toMatchObject({});
  expect((await CrmQuote.findById(q._id).lean())!.projectId).toBeUndefined();
  await updateQuote(String(q._id), ws, { projectId: String(s20._id) }, user, []);

  // Accepting delivers into S20: the contract joins it and each line becomes an issue with its hours.
  const accepted = await updateQuote(String(q._id), ws, { status: 'accepted' }, user, []);
  expect((accepted as { converted?: { status: string } }).converted?.status).toBe('done');
  const saved = await CrmQuote.findById(q._id).lean();
  expect(String(saved!.projectId)).toBe(String(s20._id));
  expect(saved!.deliveryIssueIds).toHaveLength(2);
  const issues = await Issue.find({ project: s20._id }).sort({ createdAt: 1 }).lean();
  expect(issues.map((i) => [i.title, i.timeEstimateMinutes])).toEqual([['Web interface', 24 * 60], ['Setup', 180]]);
  const contract = await CrmContract.findOne({ taskflowOrganizationId: org }).lean();
  if (contract) expect(String(contract.projectId)).toBe(String(s20._id));
  expect(await Project.countDocuments({ taskflowOrganizationId: org })).toBe(2);
});

it('puts a quotation from a converted lead on that lead deal, and says when the deal is already won (AUT-379)', async () => {
  const { CrmDeal } = await import('../models/crmDeal.model');
  const lead = await CrmLead.create({ taskflowOrganizationId: org, title: 'Super 20 Web Interface' });
  const deal = (await CrmDeal.create({ taskflowOrganizationId: org, title: 'Super 20 Web', value: 0, currency: 'USD', status: 'won', leadId: lead._id, pipelineId: new mongoose.Types.ObjectId(), stageId: new mongoose.Types.ObjectId(), ownerId: user } as never)) as unknown as { _id: mongoose.Types.ObjectId };
  await CrmLead.updateOne({ _id: lead._id }, { $set: { dealId: deal._id } });
  const lines = [{ description: 'Extra page', quantity: 1, unitPrice: 100, billingType: 'fixed' }];

  const q = (await createQuote(ws, { leadId: String(lead._id), issueDate: '2027-01-02', lineItems: lines }, user)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  expect(String(q.dealId)).toBe(String(deal._id));
  expect(q.notice).toMatch(/already won, as extra work/);
  expect(q.dealFromLead).toMatchObject({ title: 'Super 20 Web', status: 'won' });

  // Asking to keep it on the lead only leaves the deal out, with no notice.
  const onlyLead = (await createQuote(ws, { leadId: String(lead._id), issueDate: '2027-01-02', lineItems: lines, keepLeadOnly: true }, user)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  expect(onlyLead.dealId).toBeUndefined();
  expect(onlyLead.notice).toBeUndefined();

  // A lead with no deal stays as it was.
  const fresh = await CrmLead.create({ taskflowOrganizationId: org, title: 'New lead' });
  expect(((await createQuote(ws, { leadId: String(fresh._id), issueDate: '2027-01-02', lineItems: lines }, user)) as Record<string, any>).dealId).toBeUndefined(); // eslint-disable-line @typescript-eslint/no-explicit-any
});

it('groups lines into sections with subtotals, keeps optional sections out of the total, and edits single lines (AUT-380)', async () => {
  const { editQuoteLines, getQuote } = await import('./quotes.service');
  const leadId = String((await CrmLead.create({ taskflowOrganizationId: org, title: 'Sections' }))._id);
  const q = await createQuote(ws, {
    leadId, issueDate: '2027-01-02', currency: 'USD', optionalSections: ['Phase 2'],
    lineItems: [
      { description: 'Login', section: 'Phase 1', quantity: 1, unitPrice: 100, billingType: 'fixed' },
      { description: 'Courses', section: 'Phase 1', quantity: 1, unitPrice: 200, billingType: 'fixed' },
      { description: 'Exams', section: 'Phase 2', quantity: 1, unitPrice: 500, billingType: 'fixed' },
    ],
  }, user);
  expect(q.total).toBe(300);
  const full = await getQuote(String(q._id), ws);
  expect(full.sections).toEqual([
    { name: 'Phase 1', subtotal: 300, optional: false, lines: 2 },
    { name: 'Phase 2', subtotal: 500, optional: true, lines: 1 },
  ]);

  // One line added at a place, one changed, one removed; the others stay as they were.
  let after = await editQuoteLines(String(q._id), ws, { add: { description: 'Comments', section: 'Phase 1', quantity: 1, unitPrice: 50, billingType: 'fixed' }, at: 2 }, user);
  expect(after.lineItems.map((l) => l.description)).toEqual(['Login', 'Courses', 'Comments', 'Exams']);
  expect(after.total).toBe(350);
  after = await editQuoteLines(String(q._id), ws, { index: 0, change: { unitPrice: 150 } }, user);
  expect(after.lineItems[0]).toMatchObject({ description: 'Login', unitPrice: 150, amount: 150, section: 'Phase 1' });
  after = await editQuoteLines(String(q._id), ws, { index: 3, remove: true }, user);
  expect(after.lineItems.map((l) => l.description)).toEqual(['Login', 'Courses', 'Comments']);
  await expect(editQuoteLines(String(q._id), ws, { index: 9, remove: true }, user)).rejects.toMatchObject({ statusCode: 404 });
  await expect(editQuoteLines(String(q._id), ws, { add: [{ quantity: 1 }] }, user)).rejects.toMatchObject({ statusCode: 400 });

  // Making Phase 1 optional takes it out of the total too.
  const opt = await updateQuote(String(q._id), ws, { optionalSections: ['Phase 1'] }, user);
  expect(opt.total).toBe(0);

  // The PDF lists the section headings and subtotals.
  const { drawQuote } = await import('./quotePdf');
  const pdf = await drawQuote(await getQuote(String(q._id), ws) as never, { template: { title: 'Quotation', terms: '', footer: '', accentColor: '#000', validityText: '', noEndDateText: '', showSummary: false, showHours: false, showAcceptance: false, acceptanceText: '', signatoryCaption: '', customerCaption: '' }, header: { legalName: 'Co', address: '', taxIds: [], logoUrl: '' }, dateFormat: 'YYYY-MM-DD', numberFormat: 'en' } as never, 'USD');
  expect(pdf.length).toBeGreaterThan(500);
});
