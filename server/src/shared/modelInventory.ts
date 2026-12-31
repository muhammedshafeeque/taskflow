/**
 * Which Mongoose models are tied to a workspace (AUT-338). A model is scoped when its records carry
 * `taskflowOrganizationId` (or the membership's `organization`), or when a required field points to a scoped
 * parent, as an issue's project does. Anything else is listed so a person can say why it is shared.
 */
import fs from 'fs';
import path from 'path';
import mongoose from 'mongoose';

export type ModelScope = { model: string; scope: 'workspace' | 'parent' | 'none'; via?: string; path?: string; parent?: string };

/** Fields that name the workspace directly. */
const WORKSPACE_PATHS = ['taskflowOrganizationId', 'organizationId', 'organization'];

/** Load every model file under `root`, so mongoose knows each model. */
export function loadAllModels(root: string): void {
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return e.name === 'node_modules' || e.name === '__fixtures__' ? [] : walk(full);
      // .ts in development and tests, .js once built.
      return /\.(ts|js)$/.test(e.name) && !/\.(test|spec|integration\.test)\.(ts|js)$/.test(e.name) && !/\.d\.ts$/.test(e.name) ? [full] : [];
    });
  for (const file of walk(root)) {
    if (!/mongoose\.model\s*[<(]/.test(fs.readFileSync(file, 'utf8'))) continue;
    require(file); // eslint-disable-line @typescript-eslint/no-require-imports
  }
}

function refsOf(schema: mongoose.Schema): Array<{ path: string; ref: string; required: boolean }> {
  const out: Array<{ path: string; ref: string; required: boolean }> = [];
  schema.eachPath((p, type) => {
    const o = (type as unknown as { options?: { ref?: unknown; required?: unknown } }).options ?? {};
    if (typeof o.ref === 'string') out.push({ path: p, ref: o.ref, required: Boolean(o.required) });
  });
  return out;
}

/** Classify every model mongoose knows. */
export function workspaceInventory(conn: typeof mongoose = mongoose): ModelScope[] {
  const names = conn.modelNames().sort();
  // The field that names the workspace: taskflowOrganizationId, or organization(Id) when it points to the workspace.
  const workspacePath = (n: string): string | undefined =>
    WORKSPACE_PATHS.find((p) => {
      const t = conn.model(n).schema.path(p) as unknown as { options?: { ref?: unknown } } | undefined;
      return t && (p === 'taskflowOrganizationId' || t.options?.ref === 'Organization');
    });
  const scoped = new Map<string, ModelScope>();
  for (const n of names) {
    const p = workspacePath(n);
    if (p) scoped.set(n, { model: n, scope: 'workspace', path: p });
  }
  // Follow required parents until nothing changes (an issue's comment → issue → project).
  for (let changed = true; changed; ) {
    changed = false;
    for (const n of names) {
      if (scoped.has(n)) continue;
      const parent = refsOf(conn.model(n).schema).find((r) => r.required && scoped.has(r.ref));
      if (parent) {
        scoped.set(n, { model: n, scope: 'parent', via: `${parent.path} → ${parent.ref}`, path: parent.path, parent: parent.ref });
        changed = true;
      }
    }
  }
  return names.map((n) => scoped.get(n) ?? { model: n, scope: 'none' });
}
