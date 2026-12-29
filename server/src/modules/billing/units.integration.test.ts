import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { BillingInvoice } from './models/billingInvoice.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { ensureDefaultPipeline } from '../crm/pipelines/pipelines.service';
import { convertLead, createLead } from '../crm/leads/leads.service';
import { createQuote, updateQuote } from '../crm/quotes/quotes.service';
import { pickListOptions, savePickList } from '../core/pickLists';
import { UNIT_LIST, unitNames, quantityWithUnit } from './units';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

jest.mock('../../services/email.service', () => new Proxy({}, { get: (_t, name) => (name === '__esModule' ? true : name === 'tfEmailWrap' ? (s: string) => s : jest.fn().mockResolvedValue(undefined)) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let ws = '';
let sara = '';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  await BillingInvoice.syncIndexes();
  const user = await User.create({ email: 'sara@example.com', name: 'Sara', password: 'Passw0rd!x', mustChangePassword: false });
  sara = String(user._id);
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: user._id });
  ws = String(org._id);
  await OrganizationMember.create({ organization: org._id, user: user._id, role: 'org_admin', status: 'active' });
  await ensureDefaultPipeline(ws);
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('units on lines (AUT-269)', () => {
  it('carries the unit from an accepted quotation to its invoice, and old lines stay without one', async () => {
    const lead = (await createLead(ws, { title: 'Northwind', companyName: 'Northwind', contactName: 'Omar', contactEmail: 'omar@northwind.test' }, sara)) as { _id: unknown };
    const converted = await convertLead(String(lead._id), ws, sara, {});
    const quote = (await createQuote(
      ws,
      {
        dealId: String(converted.deal._id),
        title: 'Seats and setup',
        issueDate: '2026-11-01',
        lineItems: [
          { description: 'Seats', quantity: 5, unit: 'licence', unitPrice: 20 },
          { description: 'Setup', quantity: 1, unitPrice: 300 },
        ],
      } as never,
      sara
    )) as { _id: unknown; lineItems: Array<{ unit?: string }> };
    expect(quote.lineItems.map((l) => l.unit)).toEqual(['licence', undefined]);
    const accepted = (await updateQuote(String(quote._id), ws, { status: 'accepted' }, sara)) as { converted?: { invoiceId?: string } };
    const invoice = await BillingInvoice.findById(accepted.converted!.invoiceId).lean();
    expect(invoice!.lines.map((l) => l.unit)).toEqual(['licence', undefined]);
  });

  it('lets a workspace switch a unit on and rename it, and documents use the new name', async () => {
    const perms = [TASK_FLOW_PERMISSIONS.TASKFLOW.BILLING.INVOICE.MANAGE];
    const before = await pickListOptions(ws, UNIT_LIST);
    expect(before.find((o) => o.key === 'dozen')?.active).toBe(false);
    expect(before.find((o) => o.key === 'hour')?.active).toBe(true);
    await savePickList(ws, UNIT_LIST, sara, perms, {
      options: before.map((o) =>
        o.key === 'dozen' ? { ...o, active: true } : o.key === 'licence' ? { ...o, label: 'Seat', props: { ...o.props, plural: 'seats' } } : o
      ),
    });
    const after = await pickListOptions(ws, UNIT_LIST);
    expect(after.find((o) => o.key === 'dozen')?.active).toBe(true);
    expect(after.find((o) => o.key === 'minute')?.active).toBe(false);
    expect(quantityWithUnit(3, 'licence', await unitNames(ws))).toBe('3 seats');
  });
});
