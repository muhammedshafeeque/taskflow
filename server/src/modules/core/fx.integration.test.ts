/**
 * AUT-194: rates against the workspace's base currency, one conversion service, a daily sync from a chosen
 * provider with locked currencies, and out-of-date rates flagged.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { apiRoutes } from '../../routes';
import { errorHandler } from '../../middleware/errorHandler';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { createToken } from '../apiTokens/apiToken.service';
import { Currency } from './models/currency.model';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { CurrencyExchangeRate } from './models/currencyExchangeRate.model';
import { ExchangeRateSettings } from './models/exchangeRateSettings.model';
import { convert, runDueExchangeRateSyncs } from './fx.service';
import { activeCurrencyCodes, toUsd } from './core.service';
import { migrateExchangeRatesToBaseIfNeeded } from '../../migrations/migrateExchangeRatesToBase';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
let org = '';
let tok = '';
const realFetch = global.fetch;

async function call(method: string, path: string, body?: unknown) {
  const res = await realFetch(`${base}/api${path}`, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as { message?: string; data?: any } };
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api', apiRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});
beforeEach(async () => {
  global.fetch = realFetch;
  await mongoose.connection.dropDatabase();
  await Currency.create([{ code: 'INR', name: 'Rupee', symbol: '₹' }, { code: 'USD', name: 'US Dollar', symbol: '$' }, { code: 'EUR', name: 'Euro', symbol: '€' }, { code: 'GBP', name: 'Pound', symbol: '£' }]);
  org = String((await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() }))._id);
  await CoreCompanySettings.create({ taskflowOrganizationId: org, companyName: 'Co', baseCurrencyCode: 'INR', timezone: 'Asia/Kolkata' });
  const u = await User.create({ email: 'fin@co.test', name: 'Fin', password: 'Passw0rd!x', mustChangePassword: false, role: 'admin' });
  await OrganizationMember.create({ organization: org, user: u._id, role: 'org_member', status: 'active' });
  tok = (await createToken(String(u._id), org, { name: 't' })).token;
});

const day = (s: string) => new Date(`${s}T00:00:00Z`);

describe('exchange rates against the base currency (AUT-194)', () => {
  it('saves hand-set rates against the base and converts any two currencies on a day', async () => {
    expect((await call('PUT', '/core/exchange-rates/USD', { rate: 83, effectiveFrom: '2026-01-01' })).status).toBe(200);
    expect((await call('PUT', '/core/exchange-rates/EUR', { rate: 90, effectiveFrom: '2026-01-01' })).status).toBe(200);
    expect((await call('PUT', '/core/exchange-rates/INR', { rate: 2 })).status).toBe(400);
    const row = await CurrencyExchangeRate.findOne({ currencyCode: 'USD' }).lean();
    expect(row).toMatchObject({ rate: 83, baseCurrencyCode: 'INR' });

    expect(await convert(org, 100, 'USD', 'INR', day('2026-02-01'))).toBe(8300);
    expect(await convert(org, 83, 'INR', 'USD', day('2026-02-01'))).toBeCloseTo(1, 8);
    expect(await convert(org, 100, 'EUR', 'USD', day('2026-02-01'))).toBeCloseTo((100 * 90) / 83, 6);
    expect(await convert(org, 100, 'USD', 'INR', day('2025-12-01'))).toBeNull();
    expect(await toUsd(org, 830, 'INR', day('2026-02-01'))).toBe(10);
    const api = await call('GET', '/core/exchange-rates/convert?amount=100&from=USD&to=INR&on=2026-02-01');
    expect(api.body.data).toMatchObject({ result: 8300, from: 'USD', to: 'INR' });
  });

  it('syncs from the chosen provider against the base, keeps locked rates, and runs once a day after its hour', async () => {
    await call('PUT', '/core/exchange-rates/GBP', { rate: 100 });
    expect((await call('PUT', '/core/exchange-rates/settings', { autoSync: true, provider: 'exchangerate_api' })).status).toBe(400);
    const saved = await call('PUT', '/core/exchange-rates/settings', { autoSync: true, provider: 'frankfurter', syncHour: 7, lockedCodes: 'gbp, xx', staleAfterDays: 3 });
    expect(saved.body.data).toMatchObject({ autoSync: true, provider: 'frankfurter', syncHour: 7, lockedCodes: ['GBP'], staleAfterDays: 3, hasApiKey: false });

    const asked: string[] = [];
    global.fetch = jest.fn(async (url: string | URL | Request) => {
      asked.push(String(url));
      return new Response(JSON.stringify({ date: '2026-03-02', rates: { USD: 0.0125, EUR: 0.011, GBP: 0.009 } }), { status: 200 });
    }) as never;
    // 06:59 in Kolkata is before the sync hour; 07:30 is after it, and a second tick the same day does nothing.
    expect(await runDueExchangeRateSyncs(new Date('2026-03-02T01:29:00Z'), activeCurrencyCodes)).toEqual({ ran: 0, failed: 0 });
    expect(await runDueExchangeRateSyncs(new Date('2026-03-02T02:00:00Z'), activeCurrencyCodes)).toEqual({ ran: 1, failed: 0 });
    expect(await runDueExchangeRateSyncs(new Date('2026-03-02T05:00:00Z'), activeCurrencyCodes)).toEqual({ ran: 0, failed: 0 });
    expect(asked).toEqual(['https://api.frankfurter.app/latest?from=INR']);

    const usd = await CurrencyExchangeRate.findOne({ currencyCode: 'USD' }).sort({ effectiveFrom: -1 }).lean();
    expect(usd).toMatchObject({ rate: 80, baseCurrencyCode: 'INR' });
    expect(await CurrencyExchangeRate.countDocuments({ currencyCode: 'GBP' })).toBe(1);
    expect((await ExchangeRateSettings.findOne({}).lean())!.lastSyncDay).toBe('2026-03-02');

    // A provider failure is kept for the page.
    global.fetch = jest.fn(async () => new Response('down', { status: 503 })) as never;
    expect(await runDueExchangeRateSyncs(new Date('2026-03-03T03:00:00Z'), activeCurrencyCodes)).toEqual({ ran: 0, failed: 1 });
    expect((await call('GET', '/core/exchange-rates/settings')).body.data.lastSyncError).toMatch(/HTTP 503/);
  });

  it('flags rates older than the workspace allows', async () => {
    await call('PUT', '/core/exchange-rates/settings', { staleAfterDays: 3 });
    await call('PUT', '/core/exchange-rates/USD', { rate: 83, effectiveFrom: new Date(Date.now() - 10 * 86_400_000).toISOString() });
    await call('PUT', '/core/exchange-rates/EUR', { rate: 90 });
    const latest = (await call('GET', '/core/exchange-rates?mode=latest')).body.data as Array<{ currencyCode: string; stale: boolean; rate: number | null; isImplied: boolean }>;
    const by = Object.fromEntries(latest.map((r) => [r.currencyCode, r]));
    expect(by.INR).toMatchObject({ isImplied: true, rate: 1, stale: false });
    expect(by.USD).toMatchObject({ stale: true, rate: 83 });
    expect(by.EUR).toMatchObject({ stale: false, rate: 90 });
    expect(by.GBP).toMatchObject({ stale: true, rate: null });
  });

  it('rewrites old rate-to-USD rows against the base once', async () => {
    await CurrencyExchangeRate.create([
      { taskflowOrganizationId: org, currencyCode: 'INR', rateToUsd: 0.0125, effectiveFrom: day('2026-01-01') },
      { taskflowOrganizationId: org, currencyCode: 'EUR', rateToUsd: 1.1, effectiveFrom: day('2026-01-01') },
      { taskflowOrganizationId: org, currencyCode: 'GBP', rateToUsd: 1.3, effectiveFrom: day('2025-06-01') },
    ]);
    // Before the migration the old rows already convert.
    expect(await convert(org, 1, 'EUR', 'INR', day('2026-02-01'))).toBeCloseTo(88, 6);
    expect(await migrateExchangeRatesToBaseIfNeeded()).toEqual({ rows: 1, left: 1 });
    expect(await CurrencyExchangeRate.findOne({ currencyCode: 'EUR' }).lean()).toMatchObject({ rate: 88, baseCurrencyCode: 'INR' });
    expect(await convert(org, 1, 'EUR', 'INR', day('2026-02-01'))).toBeCloseTo(88, 6);
    expect(await migrateExchangeRatesToBaseIfNeeded()).toEqual({ rows: 0, left: 0 });
  });
});
