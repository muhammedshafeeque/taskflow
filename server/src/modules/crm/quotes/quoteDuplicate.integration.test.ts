/** AUT-371: duplicate any quotation, accepted ones included, into a new draft, optionally at a new hourly rate. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createQuote, duplicateQuote } from './quotes.service';
import { CrmQuote } from '../models/crmQuote.model';
import { CrmLead } from '../models/crmLead.model';

jest.setTimeout(120_000);
let mongo: MongoMemoryServer;
const ws = new mongoose.Types.ObjectId().toString();
const user = new mongoose.Types.ObjectId().toString();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('copies the lines into a new draft with new dates and a new hourly rate, leaving the original as it was', async () => {
  const leadId = String((await CrmLead.create({ taskflowOrganizationId: ws, title: 'Website' }))._id);
  const q = await createQuote(ws, {
    title: 'Website build', leadId, currency: 'USD', issueDate: '2026-11-02', validUntil: '2026-12-02', discountPercent: 10, notes: 'Net 30',
    lineItems: [
      { description: 'Design', quantity: 40, unit: 'hours', unitPrice: 25, billingType: 'hourly', taxRate: 5, skill: 'UI' },
      { description: 'Hosting', quantity: 1, unitPrice: 200, billingType: 'fixed' },
    ],
  }, user);
  await CrmQuote.updateOne({ _id: q._id }, { $set: { status: 'accepted', version: 3 } });

  await expect(duplicateQuote(String(q._id), ws, {}, user)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/issue date/i) });
  await expect(duplicateQuote(String(q._id), ws, { issueDate: '2027-01-05', hourlyRate: -1 }, user)).rejects.toMatchObject({ statusCode: 400 });

  const copy = await duplicateQuote(String(q._id), ws, { issueDate: '2027-01-05', validUntil: '2027-02-04', hourlyRate: 30 }, user);
  expect(copy).toMatchObject({ status: 'draft', version: 1, title: 'Website build', currency: 'USD', discountPercent: 10, notes: 'Net 30' });
  expect(String(copy.leadId)).toBe(leadId);
  expect(copy.lineItems.map((l) => [l.description, l.unitPrice, l.amount, l.unit, l.skill])).toEqual([
    ['Design', 30, 1200, 'hours', 'UI'],
    ['Hosting', 200, 200, undefined, undefined],
  ]);
  // (1200 + 200) less 10% = 1260, and 5% tax on Design's share (1080) = 54.
  expect(copy).toMatchObject({ subtotal: 1400, discountAmount: 140, taxTotal: 54, total: 1314 });
  expect(new Date(copy.issueDate as Date).toISOString().slice(0, 10)).toBe('2027-01-05');
  const saved = await CrmQuote.findById(copy._id).lean();
  expect(saved?.history[0]).toMatchObject({ action: 'created', message: 'Copied from Website build, hourly lines at 30', meta: { duplicatedFrom: String(q._id) } });

  const original = await CrmQuote.findById(q._id).lean();
  expect(original).toMatchObject({ status: 'accepted', version: 3, total: q.total });
  expect(original?.lineItems[0].unitPrice).toBe(25);

  // Without a rate the lines keep their prices.
  const same = await duplicateQuote(String(q._id), ws, { issueDate: '2027-01-05', title: 'Website build 2027' }, user);
  expect(same.title).toBe('Website build 2027');
  expect(same.lineItems[0].unitPrice).toBe(25);
  await expect(duplicateQuote(String(new mongoose.Types.ObjectId()), ws, { issueDate: '2027-01-05' }, user)).rejects.toMatchObject({ statusCode: 404 });
});
