import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));

import { Organization } from '../../organizations/organization.model';
import { User } from '../../auth/user.model';
import { CoreCompanySettings } from '../../core/models/coreCompanySettings.model';
import { JournalEntry, LedgerAccount } from '../../ledger/ledger.models';
import { applyStarterChart } from '../../ledger/ledger.service';
import { Asset } from '../models/asset.model';
import { createAsset } from '../assets.service';
import * as life from '../lifecycle/lifecycle.service';
import * as dep from './depreciation.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let ws = '';
let ana = '';
let ben = '';
const acct: Record<string, string> = {};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  ws = String(org._id);
  await CoreCompanySettings.create({ taskflowOrganizationId: org._id, companyName: 'Co', baseCurrencyCode: 'INR' });
  ana = String((await User.create({ email: 'ana@example.com', name: 'Ana', password: 'Passw0rd!x', mustChangePassword: false }))._id);
  ben = String((await User.create({ email: 'ben@example.com', name: 'Ben', password: 'Passw0rd!x', mustChangePassword: false }))._id);
  await applyStarterChart(ws);
  for (const [code, name, type] of [['1500', 'Computer equipment', 'asset'], ['1510', 'Accumulated depreciation', 'asset'], ['5300', 'Depreciation', 'expense'], ['4200', 'Gain or loss on assets', 'income']] as const) {
    acct[code] = String((await LedgerAccount.create({ taskflowOrganizationId: org._id, code, name, type }))._id);
  }
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

async function laptopsClass() {
  return dep.saveClass(ws, { name: 'Laptops', categories: ['laptop'], method: 'straight_line', usefulLifeMonths: 36, salvagePercent: 10, assetAccountId: acct['1500'], accumulatedAccountId: acct['1510'], expenseAccountId: acct['5300'], gainLossAccountId: acct['4200'] }, ana);
}

describe('fixed-asset accounting (AUT-212)', () => {
  it('runs a month of depreciation through draft, approval and posting, and locks it', async () => {
    const cls = await laptopsClass();
    await expect(dep.saveClass(ws, { name: 'Other laptops', categories: ['laptop'], usefulLifeMonths: 12 }, ana)).rejects.toThrow('already the default');
    await expect(dep.saveClass(ws, { name: 'Bad', usefulLifeMonths: 12, expenseAccountId: acct['1500'] }, ana)).rejects.toThrow('expense');
    const a = await createAsset(ws, { name: 'MacBook', assetTag: 'LAP-1', category: 'laptop', purchaseCost: 120000, currency: 'INR', purchaseDate: '2026-11-05' });
    await dep.capitalise(ws, String(a._id), { classId: String(cls._id), capitalisedOn: '2026-11-05', cost: 120000 }, ana);

    await expect(dep.createRun(ws, '2026-13', ana)).rejects.toThrow('month');
    const run = await dep.createRun(ws, '2026-11', ana);
    expect(run.lines).toEqual([expect.objectContaining({ assetTag: 'LAP-1', amount: 3000, bookValueAfter: 117000 })]);
    await expect(dep.postRun(ws, String(run._id), ben)).rejects.toThrow('Approve');
    await expect(dep.approveRun(ws, String(run._id), ana)).rejects.toThrow('Someone other');
    await dep.approveRun(ws, String(run._id), ben);
    const posted = await dep.postRun(ws, String(run._id), ben);
    expect(posted.status).toBe('posted');
    const je = await JournalEntry.findOne({ sourceType: 'depreciation' }).lean();
    expect(je!.lines.map((l) => [String(l.accountId), l.debit, l.credit])).toEqual([[acct['5300'], 3000, 0], [acct['1510'], 0, 3000]]);
    expect(await Asset.findById(a._id).lean()).toMatchObject({ accumulatedDepreciation: 3000, depreciatedThrough: '2026-11' });
    await expect(dep.deleteRun(ws, String(run._id), ana)).rejects.toThrow('locked');
    await expect(dep.createRun(ws, '2026-11', ana)).rejects.toThrow('posted through');
    // The capitalisation and the class's method are locked once depreciation is posted.
    await expect(dep.capitalise(ws, String(a._id), { classId: String(cls._id), cost: 1 }, ana)).rejects.toThrow('posted depreciation');
    await expect(dep.saveClass(ws, { usefulLifeMonths: 48 }, ana, String(cls._id))).rejects.toThrow('new class');

    const reg = await dep.register(ws, { from: '2026-11', to: '2026-11' });
    expect(reg.rows).toEqual([expect.objectContaining({ group: 'Laptops', currency: 'INR', additions: 120000, depreciation: 3000, closingCost: 120000, bookValue: 117000 })]);
    expect(reg.ledgerCheck).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'accumulated depreciation', ledger: 3000, register: 3000, difference: 0 })]));
  });

  it('posts the gain or loss when a capitalised laptop is disposed of', async () => {
    const cls = await laptopsClass();
    const a = await createAsset(ws, { name: 'Old laptop', assetTag: 'LAP-2', category: 'laptop', purchaseCost: 60000, currency: 'INR' });
    await dep.capitalise(ws, String(a._id), { classId: String(cls._id), capitalisedOn: '2026-10-01', cost: 60000 }, ana);
    await Asset.updateOne({ _id: a._id }, { $set: { accumulatedDepreciation: 20000, depreciatedThrough: '2026-11' } });
    await life.requestDisposal(ws, String(a._id), { method: 'sold', party: 'Reseller', value: 30000, currency: 'INR', wipeCertificateUrl: '/api/uploads/w.pdf' }, ana);
    await life.decideDisposal(ws, String(a._id), 'approve', '', ben);
    const after = (await Asset.findById(a._id).lean())!;
    expect(after.disposal).toMatchObject({ gainOrLoss: -10000 });
    const je = await JournalEntry.findOne({ sourceType: 'asset_disposal' }).lean();
    const by = (id: string) => je!.lines.filter((l) => String(l.accountId) === id).map((l) => [l.debit, l.credit]);
    expect(by(acct['1510'])).toEqual([[20000, 0]]);
    expect(by(acct['1500'])).toEqual([[0, 60000]]);
    expect(by(acct['4200'])).toEqual([[10000, 0]]);
  });
});
