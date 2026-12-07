/**
 * The platform module settings document is created once, even when the first requests on a new database
 * arrive together (AUT-81).
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { PlatformModuleSettings } from './core.models';
import { getPlatformEnabledModules, invalidatePlatformModuleCache } from './core.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  await PlatformModuleSettings.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await PlatformModuleSettings.deleteMany({});
  invalidatePlatformModuleCache();
});

describe('platform module settings (AUT-81)', () => {
  it('concurrent first requests on an empty database all succeed and create one document', async () => {
    const results = await Promise.allSettled(Array.from({ length: 20 }, () => getPlatformEnabledModules()));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    expect(await PlatformModuleSettings.countDocuments()).toBe(1);
    const first = (results[0] as PromiseFulfilledResult<Record<string, boolean>>).value;
    for (const r of results) expect((r as PromiseFulfilledResult<Record<string, boolean>>).value).toEqual(first);
  });

  it('keeps saved settings: the upsert never overwrites an existing document', async () => {
    await PlatformModuleSettings.create({ key: 'default', enabledModules: { crm: false } });
    const map = await getPlatformEnabledModules();
    expect(map.crm).toBe(false);
    expect((await PlatformModuleSettings.findOne().lean())?.enabledModules).toEqual({ crm: false });
    expect(await PlatformModuleSettings.countDocuments()).toBe(1);
  });
});
