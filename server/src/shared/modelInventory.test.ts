/** AUT-338: every model is tied to a workspace, or listed with the reason it is shared. */
import path from 'path';
import { loadAllModels, workspaceInventory } from './modelInventory';
import { UNSCOPED_MODELS } from './unscopedModels';

jest.setTimeout(120_000);

describe('workspace model inventory', () => {
  const inventory = (() => {
    loadAllModels(path.resolve(__dirname, '..'));
    return workspaceInventory();
  })();

  it('finds the models', () => {
    expect(inventory.length).toBeGreaterThan(200);
  });

  it('has no model without a workspace field or parent that is not listed with a reason', () => {
    const unscoped = inventory.filter((m) => m.scope === 'none').map((m) => m.model);
    const unlisted = unscoped.filter((m) => !UNSCOPED_MODELS[m]);
    // A new model needs `taskflowOrganizationId`, a required parent that has it, or a line in unscopedModels.ts.
    expect(unlisted).toEqual([]);
  });

  it('keeps the list short: a listed model that is now scoped or gone comes off it', () => {
    const unscoped = new Set(inventory.filter((m) => m.scope === 'none').map((m) => m.model));
    expect(Object.keys(UNSCOPED_MODELS).filter((m) => !unscoped.has(m))).toEqual([]);
  });
});
