/**
 * The unified calendar shows CRM follow-ups, ticket SLA deadlines and subscription dates only to people who may
 * see them in their own modules (AUT-397).
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { User } from '../auth/user.model';
import { CrmLead } from '../crm/models/crmLead.model';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { CrmActivity } from '../crm/models/crmActivity.model';
import { ServiceTicket } from '../service-desk/models/serviceTicket.model';
import { BillingSubscription } from '../billing/models/billingSubscription.model';
import { updatePlatformEnabledModules } from '../core/core.service';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { getUnifiedFeed } from './calendar.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
const id: Record<string, string> = {};
const CAL = ['taskflow.calendar.dashboard.read'];
const ACT = ['taskflow.crm.activity.list'];
const range = { from: '2031-05-01', to: '2031-05-31' };
const day = (d: string) => new Date(`2031-05-${d}T10:00:00Z`);

const titles = async (userId: string, permissions: string[]) =>
  (await getUnifiedFeed(id.org, range, { userId, permissions })).filter((e) => e.source !== 'calendar').map((e) => e.title).sort();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const [ana, ben] = await User.create([
    { email: 'ana@example.com', name: 'Ana', mustChangePassword: false },
    { email: 'ben@example.com', name: 'Ben', mustChangePassword: false },
  ]);
  const org = await Organization.create({ name: 'Studio', slug: 'studio', createdBy: ana._id });
  const own = { taskflowOrganizationId: org._id };
  const [anaLead, benLead] = await CrmLead.create([
    { ...own, title: 'Ana lead', currency: 'INR', assigneeId: ana._id },
    { ...own, title: 'Ben lead', currency: 'INR', assigneeId: ben._id },
  ]);
  const account = await CrmAccount.create({ ...own, name: 'Sweet Crumbs' });
  await CrmActivity.create([
    { ...own, type: 'call', subject: 'Call Ana lead', relatedType: 'lead', relatedId: anaLead._id, assigneeId: ana._id, createdBy: ana._id, dueAt: day('10') },
    { ...own, type: 'call', subject: 'Call Ben lead', relatedType: 'lead', relatedId: benLead._id, assigneeId: ben._id, createdBy: ben._id, dueAt: day('11') },
  ]);
  await ServiceTicket.create({ ...own, subject: 'Printer broken', priority: 'high', status: 'open', resolutionDueAt: day('12') });
  await BillingSubscription.create({ ...own, accountId: account._id, name: 'Hosting', currency: 'INR', startDate: day('01'), nextBillingDate: day('15'), status: 'active' });
  Object.assign(id, { ana: String(ana._id), ben: String(ben._id), org: String(org._id) });
});

afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo.stop();
});

describe('calendar feed access (AUT-397)', () => {
  it('shows none of them with calendar access alone', async () => {
    expect(await titles(id.ana, CAL)).toEqual([]);
  });

  it('shows CRM follow-ups only with an activity permission, within the CRM scope', async () => {
    // Own scope (the default): only follow-ups on leads in reach, or assigned to them.
    expect(await titles(id.ana, [...CAL, ...ACT])).toEqual(['Follow-up: Call Ana lead']);
    expect(await titles(id.ana, [...CAL, ...ACT, 'taskflow.crm.scope.all'])).toEqual(['Follow-up: Call Ana lead', 'Follow-up: Call Ben lead']);
  });

  it('shows ticket SLA deadlines only with a ticket permission, and subscriptions only with a subscription permission', async () => {
    expect(await titles(id.ana, [...CAL, 'taskflow.service.ticket.list'])).toEqual(['SLA due: Printer broken']);
    const subs = await titles(id.ana, [...CAL, 'taskflow.billing.subscription.list']);
    expect(subs).toHaveLength(1);
    expect(subs[0]).toContain('Hosting');
  });

  it('leaves out a module that is turned off in the workspace', async () => {
    await updatePlatformEnabledModules({ service: false }, id.ana, { orgId: id.org });
    try {
      expect(await titles(id.ana, [...CAL, 'taskflow.service.ticket.list'])).toEqual([]);
    } finally {
      await updatePlatformEnabledModules({ service: true }, id.ana, { orgId: id.org });
    }
  });

  it('still shows everything to internal callers with no viewer', async () => {
    const all = (await getUnifiedFeed(id.org, range)).filter((e) => e.source !== 'calendar');
    expect(all).toHaveLength(4);
  });
});
