import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { CrmDeal } from '../crm/models/crmDeal.model';
import { getReminderSettings, saveReminderSettings } from './reminderSettings';
import { remindStaleDeals } from './reminders.service';

const notifyUser = jest.fn().mockResolvedValue(undefined);
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: (...a: unknown[]) => notifyUser(...a) }));
jest.mock('../auditLogs/logAudit', () => ({ logAudit: jest.fn() }));
jest.setTimeout(120_000);

const DAY = 86_400_000;
const ADMIN = ['taskflow.core.company.update'];
const ALL_ON = {};
let mongo: MongoMemoryServer;
const short = new mongoose.Types.ObjectId();
const long = new mongoose.Types.ObjectId();
const userId = String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  notifyUser.mockClear();
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function staleDeal(org: mongoose.Types.ObjectId, idleDays: number) {
  const at = new Date(Date.now() - idleDays * DAY);
  await CrmDeal.collection.insertOne({ taskflowOrganizationId: org, title: `Idle ${idleDays}`, status: 'open', ownerId: new mongoose.Types.ObjectId(), value: 1, currency: 'USD', createdAt: at, updatedAt: at });
}

describe('reminder settings per workspace (AUT-242)', () => {
  it('stores only what changed and audits it', async () => {
    await saveReminderSettings(String(long), userId, ADMIN, { reminders: [{ key: 'crm_stale_deal', params: { staleDays: 45 } }, { key: 'issue_due', params: { dueSoonDays: 1 } }] }, ALL_ON);
    const row = await mongoose.connection.collection('remindersettings').findOne({ taskflowOrganizationId: long });
    expect(row?.reminders).toEqual({ crm_stale_deal: { params: { staleDays: 45 } } });
    const page = await getReminderSettings(String(long), ADMIN, ALL_ON);
    expect(page.find((r) => r.key === 'crm_stale_deal')?.params[0].value).toBe(45);
  });

  it('refuses a value out of range and a reminder the person may not change', async () => {
    await expect(saveReminderSettings(String(long), userId, ADMIN, { reminders: [{ key: 'crm_stale_deal', params: { staleDays: 0 } }] }, ALL_ON)).rejects.toMatchObject({ statusCode: 400 });
    await expect(saveReminderSettings(String(long), userId, ['taskflow.crm.settings.manage'], { reminders: [{ key: 'sla_warning', enabled: false }] }, ALL_ON)).rejects.toMatchObject({ statusCode: 403 });
  });

  it('hides reminders of modules that are turned off', async () => {
    const page = await getReminderSettings(String(long), ADMIN, { crm: false });
    expect(page.some((r) => r.module === 'crm')).toBe(false);
  });

  it('two workspaces get stale deal reminders by their own settings', async () => {
    await saveReminderSettings(String(long), userId, ADMIN, { reminders: [{ key: 'crm_stale_deal', params: { staleDays: 45 } }] }, ALL_ON);
    await saveReminderSettings(String(short), userId, ADMIN, { reminders: [{ key: 'crm_stale_deal', params: { staleDays: 7 } }] }, ALL_ON);
    await staleDeal(short, 10);
    await staleDeal(long, 20);
    await staleDeal(long, 50);
    expect(await remindStaleDeals()).toBe(2);
    const titles = notifyUser.mock.calls.map((c) => (c[0] as { title: string }).title).sort();
    expect(titles).toEqual(['Stale deal: Idle 10', 'Stale deal: Idle 50']);
    // Run again: nothing is sent twice for the same idle period.
    expect(await remindStaleDeals()).toBe(0);
  });

  it('a reminder turned off sends nothing', async () => {
    await saveReminderSettings(String(short), userId, ADMIN, { reminders: [{ key: 'crm_stale_deal', enabled: false }] }, ALL_ON);
    await staleDeal(short, 30);
    expect(await remindStaleDeals()).toBe(0);
  });
});
