/**
 * AUT-160: journal numbers come from an atomic per-workspace counter, so entries posted at the same moment never share
 * a number; (workspace, number) is unique; the prefix is set in Accounts settings; old duplicates are renumbered.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { JournalEntry, LedgerAccount } from './ledger.models';
import * as ledger from './ledger.service';
import { migrateJournalNumbersIfNeeded } from '../../migrations/migrateJournalNumbers';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

const org = new mongoose.Types.ObjectId();
const ws = String(org);
let mongo: MongoMemoryServer;
const acct = async (code: string) => String((await LedgerAccount.findOne({ taskflowOrganizationId: org, code }).lean())!._id);
const lines = async () => [{ accountId: await acct('5100'), debit: 10 }, { accountId: await acct('2000'), credit: 10 }];

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await JournalEntry.syncIndexes();
  await ledger.applyStarterChart(ws);
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('gives 20 entries posted at once 20 unique numbers in a row', async () => {
  const l = await lines();
  const made = await Promise.all(Array.from({ length: 20 }, (_, i) => ledger.createJournal(ws, { date: '2026-05-01', memo: `E${i}`, lines: l, sourceType: 'expense', sourceId: `x${i}` })));
  const numbers = made.map((e) => e!.number).sort();
  expect(numbers).toEqual(Array.from({ length: 20 }, (_, i) => `JE-${String(i + 1).padStart(5, '0')}`));
});

it('refuses a second entry with the same number in a workspace', async () => {
  const je = await ledger.createJournal(ws, { date: '2026-05-01', memo: 'A', lines: await lines() });
  await expect(JournalEntry.create({ taskflowOrganizationId: org, number: je!.number, date: new Date(), memo: 'Copy', lines: [] })).rejects.toMatchObject({ code: 11000 });
});

it('steps past a number that is already taken', async () => {
  await JournalEntry.create({ taskflowOrganizationId: org, number: 'JE-00001', date: new Date(), memo: 'Old', lines: [] });
  await JournalEntry.create({ taskflowOrganizationId: org, number: 'JE-00007', date: new Date(), memo: 'Old', lines: [] });
  const je = await ledger.createJournal(ws, { date: '2026-05-01', memo: 'A', lines: await lines() });
  expect(je!.number).toBe('JE-00008');
});

it('uses the prefix from Accounts settings and validates it', async () => {
  await expect(ledger.updateAccountsSettings(ws, { journalNumberPrefix: 'bad prefix!' })).rejects.toThrow(/prefix/);
  const s = await ledger.updateAccountsSettings(ws, { journalNumberPrefix: 'GJ/' });
  expect(s.journalNumberPrefix).toBe('GJ/');
  const je = await ledger.createJournal(ws, { date: '2026-05-01', memo: 'A', lines: await lines() });
  expect(je!.number).toBe('GJ/00001');
});

it('still treats a second posting from the same source as already posted', async () => {
  const l = await lines();
  await ledger.createJournal(ws, { date: '2026-05-01', memo: 'A', lines: l, sourceType: 'expense', sourceId: 'same' });
  expect(await ledger.createJournal(ws, { date: '2026-05-01', memo: 'A', lines: l, sourceType: 'expense', sourceId: 'same' })).toBeNull();
});

it('renumbers existing duplicates and keeps the oldest number', async () => {
  await JournalEntry.collection.dropIndex('taskflowOrganizationId_1_number_1');
  const docs = ['JE-00001', 'JE-00002', 'JE-00002', 'JE-00002'].map((number) => ({ taskflowOrganizationId: org, number, date: new Date(), memo: 'Old', lines: [], status: 'posted', sourceType: 'manual' }));
  for (const d of docs) await JournalEntry.collection.insertOne(d);
  const { renumbered } = await migrateJournalNumbersIfNeeded();
  expect(renumbered).toBe(2);
  const all = await JournalEntry.find({ taskflowOrganizationId: org }).sort({ _id: 1 }).lean();
  expect(all.map((e) => e.number)).toEqual(['JE-00001', 'JE-00002', 'JE-00003', 'JE-00004']);
  expect(all.filter((e) => e.previousNumber).map((e) => e.previousNumber)).toEqual(['JE-00002', 'JE-00002']);
  const indexes = await JournalEntry.collection.indexes();
  expect(indexes.some((i) => i.name === 'taskflowOrganizationId_1_number_1' && i.unique)).toBe(true);
});
