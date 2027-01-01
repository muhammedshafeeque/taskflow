/** AUT-364: an old database where the unique index took the name assetId_1 gets both indexes after the migration. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AssetHandover, AssetRepair } from '../modules/assets/lifecycle/lifecycle.models';
import { migrateLifecycleIndexesIfNeeded } from './migrateLifecycleIndexes';

jest.setTimeout(120_000);
let mongo: MongoMemoryServer;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { autoIndex: false });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

it('drops an old unique assetId_1, builds the plain and the named unique index, and then does nothing', async () => {
  await AssetHandover.collection.createIndex({ assetId: 1 }, { name: 'assetId_1', unique: true, partialFilterExpression: { returnedAt: null } });
  await AssetRepair.collection.createIndex({ assetId: 1 }, { name: 'assetId_1' });
  expect(await migrateLifecycleIndexesIfNeeded()).toEqual({ dropped: ['assethandovers.assetId_1'] });
  for (const m of [AssetHandover, AssetRepair]) {
    const idx = await m.collection.indexes();
    expect(idx.find((i) => i.name === 'assetId_1')?.unique).toBeFalsy();
    expect(idx.find((i) => i.name === 'assetId_open_unique')).toMatchObject({ unique: true });
  }
  expect(await migrateLifecycleIndexesIfNeeded()).toEqual({ dropped: [] });
});
