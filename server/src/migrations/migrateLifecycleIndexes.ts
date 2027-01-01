/**
 * AUT-364: the "one open handover / one open repair per device" indexes now have their own name. On a database where
 * the unique one was built first under the auto name assetId_1, drop it, so the plain index and the named unique one
 * can both be built. Idempotent: does nothing once assetId_1 is the plain index.
 */
import mongoose from 'mongoose';
import { AssetHandover, AssetRepair } from '../modules/assets/lifecycle/lifecycle.models';

export async function migrateLifecycleIndexesIfNeeded(): Promise<{ dropped: string[] }> {
  const dropped: string[] = [];
  for (const model of [AssetHandover, AssetRepair] as mongoose.Model<unknown>[]) {
    const coll = model.collection;
    const list = await coll.indexes().catch(() => [] as Array<{ name?: string; unique?: boolean }>);
    const clash = list.find((i) => i.name === 'assetId_1' && i.unique);
    if (clash) {
      await coll.dropIndex('assetId_1');
      dropped.push(`${coll.collectionName}.assetId_1`);
    }
    await model.createIndexes();
  }
  if (dropped.length) console.log(`[migrate] lifecycle indexes: rebuilt ${dropped.join(', ')}`);
  return { dropped };
}
