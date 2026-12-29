import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

const notifyUser = jest.fn().mockResolvedValue(undefined);
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: (...a: unknown[]) => notifyUser(...a) }));

import { assetsRoutes } from './assets.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { Asset } from './models/asset.model';
import { AssetLicense } from './models/assetLicense.model';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { CurrencyExchangeRate } from '../core/models/currencyExchangeRate.model';
import { ResourceTeam } from '../resources/models/resourceTeam.model';
import { remindAssetCoverage } from '../reminders/reminders.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let token = '';
let orgOid: mongoose.Types.ObjectId;
let adminId = '';

const DAY = 24 * 60 * 60 * 1000;
const inDays = (n: number) => new Date(Date.now() + n * DAY);

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${base}/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { success?: boolean; message?: string; data?: any } };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/assets', assetsRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  notifyUser.mockClear();
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  orgOid = org._id as mongoose.Types.ObjectId;
  const u = await User.create({ email: 'boss@example.com', name: 'Boss', password: 'Passw0rd!x', mustChangePassword: false, role: 'admin' });
  adminId = String(u._id);
  await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_admin', status: 'active' });
  token = (await createToken(adminId, String(org._id), { name: 't' })).token;
  await CoreCompanySettings.create({ taskflowOrganizationId: orgOid, companyName: 'Acme', baseCurrencyCode: 'INR' });
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('assets dashboard money, warranty lists and coverage reminders (AUT-206)', () => {
  it('keeps currencies apart and converts with exchange rates, or says which rate is missing', async () => {
    await Asset.create([
      { taskflowOrganizationId: orgOid, assetTag: 'AST-0001', name: 'Laptop A', purchaseCost: 80000, currency: 'INR' },
      { taskflowOrganizationId: orgOid, assetTag: 'AST-0002', name: 'Laptop B', purchaseCost: 1000, currency: 'USD' },
      { taskflowOrganizationId: orgOid, assetTag: 'AST-0003', name: 'Old', purchaseCost: 999, currency: 'USD', status: 'retired' },
    ]);
    await AssetLicense.create([
      { taskflowOrganizationId: orgOid, name: 'Figma', seatCost: 10, seatsTotal: 5, billingPeriod: 'monthly', currency: 'USD' },
      { taskflowOrganizationId: orgOid, name: 'Tally', seatCost: 18000, seatsTotal: 1, billingPeriod: 'yearly', currency: 'INR' },
    ]);
    let d = (await call('GET', '/assets/dashboard')).body.data;
    expect(d.assetValueByCurrency).toEqual([{ currency: 'INR', amount: 80000 }, { currency: 'USD', amount: 1000 }]);
    expect(d.licenseSpendByCurrency).toEqual([{ currency: 'INR', amount: 18000 }, { currency: 'USD', amount: 600 }]);
    expect(d.totalAssetValue).toBeNull();
    expect(d.missingRates).toEqual(['USD']);

    await CurrencyExchangeRate.create({ taskflowOrganizationId: orgOid, currencyCode: 'USD', rate: 85, baseCurrencyCode: 'INR', effectiveFrom: inDays(-10) });
    d = (await call('GET', '/assets/dashboard')).body.data;
    expect(d.baseCurrency).toBe('INR');
    expect(d.totalAssetValue).toBe(165000);
    expect(d.annualLicenseSpend).toBe(69000);
    expect(d.missingRates).toEqual([]);
    expect(typeof d.ratesAsOf).toBe('string');
  });

  it('rejects an unknown billing period and a team from elsewhere', async () => {
    expect((await call('POST', '/assets/licenses', { name: 'X', billingPeriod: 'weekly' })).status).toBe(400);
    const other = await ResourceTeam.create({ taskflowOrganizationId: new mongoose.Types.ObjectId(), name: 'Other' });
    expect((await call('POST', '/assets/assets', { name: 'X', ownerTeamId: String(other._id) })).status).toBe(400);
  });

  it('lists only in-use items expiring in the window, and already-expired ones separately', async () => {
    await Asset.create([
      { taskflowOrganizationId: orgOid, assetTag: 'A1', name: 'Soon', warrantyExpiry: inDays(10) },
      { taskflowOrganizationId: orgOid, assetTag: 'A2', name: 'Long gone', warrantyExpiry: inDays(-900) },
      { taskflowOrganizationId: orgOid, assetTag: 'A3', name: 'Retired soon', warrantyExpiry: inDays(5), status: 'retired' },
      { taskflowOrganizationId: orgOid, assetTag: 'A4', name: 'Far', warrantyExpiry: inDays(400) },
    ]);
    const soon = (await call('GET', '/assets/assets?warrantyWithinDays=60')).body.data.map((a: { name: string }) => a.name);
    expect(soon).toEqual(['Soon']);
    const expired = (await call('GET', '/assets/assets?warrantyExpired=true')).body.data.map((a: { name: string }) => a.name);
    expect(expired).toEqual(['Long gone']);
    const d = (await call('GET', '/assets/dashboard')).body.data;
    expect(d.expiringWarranty.map((a: { name: string }) => a.name)).toEqual(['Soon']);
    expect(d.expiredWarranty.map((a: { name: string }) => a.name)).toEqual(['Long gone']);
  });

  it('reminds the owner team 30 and 7 days before warranty and AMC end, once each', async () => {
    const lead = await User.create({ email: 'lead@example.com', name: 'Lead', password: 'Passw0rd!x', mustChangePassword: false });
    const member = await User.create({ email: 'm@example.com', name: 'Member', password: 'Passw0rd!x', mustChangePassword: false });
    const team = await ResourceTeam.create({ taskflowOrganizationId: orgOid, name: 'Infra', leadId: lead._id, memberIds: [member._id] });
    await Asset.create([
      { taskflowOrganizationId: orgOid, assetTag: 'S1', name: 'web-01', ownerTeamId: team._id, warrantyExpiry: inDays(20), amcExpiry: inDays(5) },
      { taskflowOrganizationId: orgOid, assetTag: 'S2', name: 'retired', ownerTeamId: team._id, warrantyExpiry: inDays(5), status: 'retired' },
      { taskflowOrganizationId: orgOid, assetTag: 'S3', name: 'no team', amcExpiry: inDays(25) },
    ]);
    expect(await remindAssetCoverage()).toBe(3);
    const to = notifyUser.mock.calls.map((c) => `${(c[0] as { title: string }).title} -> ${(c[0] as { userId: string }).userId}`);
    expect(to).toEqual(expect.arrayContaining([
      `Warranty ends soon: web-01 -> ${lead._id}`,
      `Warranty ends soon: web-01 -> ${member._id}`,
      `AMC ends soon: web-01 -> ${lead._id}`,
      `AMC ends soon: no team -> ${adminId}`,
    ]));
    expect(to.some((t) => t.includes('retired'))).toBe(false);
    notifyUser.mockClear();
    expect(await remindAssetCoverage()).toBe(0);
  });
});
