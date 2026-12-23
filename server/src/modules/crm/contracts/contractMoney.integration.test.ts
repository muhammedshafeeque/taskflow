/**
 * AUT-136: contract dashboards never add different currencies together.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../../auth/user.model';
import { Organization } from '../../organizations/organization.model';
import { CrmAccount } from '../models/crmAccount.model';
import { CrmContract } from '../models/crmContract.model';
import { getCrmDashboard } from '../dashboard/dashboard.service';
import { mainCurrencyOf, totalsByCurrency } from './contractMoney';
import { getContractsHubDashboard } from './contracts.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let org: string;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const user = String((await User.create({ email: 'carl@example.test', name: 'Carl', password: 'not-used-123' }))._id);
  org = String((await Organization.create({ name: 'Co', slug: 'aut136', createdBy: user }))._id);
  const accountId = String((await CrmAccount.create({ taskflowOrganizationId: org, name: 'Northwind' }))._id);
  const make = (title: string, value: number, currency: string, extra: Record<string, unknown> = {}) =>
    CrmContract.create({ taskflowOrganizationId: org, accountId, title, kind: 'msa', status: 'active', startDate: new Date('2027-01-01'), endDate: new Date('2099-12-31'), renewalDate: new Date(Date.now() + 10 * 86_400_000), billingCycle: 'annual', value, currency, ...extra });
  await make('US build', 50_000, 'USD');
  await make('US support', 10_000, 'USD');
  await make('India build', 1_000_000, 'INR');
  await make('Old', 999, 'EUR', { status: 'expired', renewalDate: undefined });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

describe('per-currency totals', () => {
  it('totals each currency on its own and picks the most used one as main', () => {
    const rows = [{ value: 5, currency: 'usd' }, { value: 7, currency: 'INR' }, { value: 1, currency: 'USD' }, { value: 2 }];
    expect(totalsByCurrency(rows)).toEqual([{ currency: 'USD', value: 8 }, { currency: 'INR', value: 7 }]);
    expect(mainCurrencyOf([])).toBe('USD');
  });

  it('keeps currencies apart on the contracts dashboard', async () => {
    const dash = await getContractsHubDashboard(org);
    expect(dash.currency).toBe('USD');
    expect(dash.currencies).toEqual(['EUR', 'INR', 'USD']);
    expect(dash.activeValue).toBe(60_000);
    expect(dash.activeValues).toEqual([{ currency: 'USD', value: 60_000 }, { currency: 'INR', value: 1_000_000 }]);
    const active = dash.byStatus.find((b) => b.name === 'active');
    expect(active?.value).toBe(60_000);
    expect(active?.values).toHaveLength(2);
    expect(dash.byStatus.find((b) => b.name === 'expired')?.values).toEqual([{ currency: 'EUR', value: 999 }]);
    expect(dash.renewalBuckets[0].values).toEqual([{ currency: 'USD', value: 60_000 }, { currency: 'INR', value: 1_000_000 }]);
    expect(dash.billingCycleMix.find((b) => b.name === 'annual')?.value).toBe(60_000);
  });

  it('keeps currencies apart on the CRM dashboard', async () => {
    const dash = (await getCrmDashboard(org)) as unknown as {
      activeContractValue: number;
      activeContractValues: Array<{ currency: string; value: number }>;
      contractCurrency: string;
    };
    expect(dash.contractCurrency).toBe('USD');
    expect(dash.activeContractValue).toBe(60_000);
    expect(dash.activeContractValues).toEqual([{ currency: 'USD', value: 60_000 }, { currency: 'INR', value: 1_000_000 }]);
  });
});
