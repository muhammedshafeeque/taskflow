/**
 * AUT-364: two indexes of one model must not end up with the same name. MongoDB refuses the second one and Mongoose
 * only logs it in the background, so a unique rule can be silently missing. A field's `index: true` and a
 * `schema.index()` on the same key both get the auto name (field_1) unless one is named.
 */
import path from 'path';
import mongoose from 'mongoose';
import { loadAllModels } from './modelInventory';

const autoName = (keys: Record<string, unknown>) => Object.entries(keys).map(([k, v]) => `${k}_${v}`).join('_');

it('no model has two indexes with the same name', () => {
  loadAllModels(path.join(__dirname, '..'));
  const clashes: string[] = [];
  for (const name of mongoose.modelNames()) {
    const seen = new Map<string, string>();
    for (const [keys, opts] of mongoose.model(name).schema.indexes() as Array<[Record<string, unknown>, { name?: string } & Record<string, unknown>]>) {
      const n = opts?.name ?? autoName(keys);
      const shape = JSON.stringify([keys, { ...opts, background: undefined }]);
      if (seen.has(n) && seen.get(n) !== shape) clashes.push(`${name}: ${n}`);
      else seen.set(n, shape);
    }
  }
  expect(clashes).toEqual([]);
});
