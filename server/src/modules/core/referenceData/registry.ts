/**
 * Standard lists (AUT-256): one way to load, update and credit the public data sets the product ships.
 *
 * Each module registers its data sets here, the way setup checks are registered (setupRegistry.ts). A data set says
 * where its data came from (source, version, licence, credit), whether it is shared by the whole server or kept
 * per workspace, who may load it, and how to load it. Most are lists of rows kept in one collection; those use
 * `syncStandardRows`, which gives every list the same rules:
 * - loading adds missing rows and updates standard fields only; it never switches a row on or off;
 * - rows people added (origin "custom") and fields people changed (`customized`) are left alone;
 * - rows the source no longer has are marked retired, never deleted, because old records may use them;
 * - loading the same file twice changes nothing the second time.
 *
 * Data is shipped as versioned files (lists/, rebuilt by reference-data/build.mjs). Nothing is fetched from a public
 * service while people work, and no customer or employee data is sent anywhere.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { isPlatformAdmin } from '../../auth/grantGuard';
import manifest from './lists/manifest.json';

export type DataSetScope = 'server' | 'workspace';

export interface DataSetSource {
  /** e.g. "Unicode CLDR" */
  name: string;
  url: string;
  version: string;
  licence: string;
  licenceUrl?: string;
}

/** What a data set's file says about itself (lists/manifest.json). */
export interface DataSetManifest {
  id: string;
  file: string;
  /** Version of the shipped file. A workspace or server that loaded an older one sees "Update". */
  version: string;
  takenOn: string;
  rows: number;
  checksum: string;
  source: DataSetSource;
  credit: string;
  notes?: string;
}

/** What loading would do, or did. */
export interface LoadResult {
  added: number;
  updated: number;
  retired: number;
  /** Rows the source has again after being retired. */
  restored: number;
  unchanged: number;
  /** Rows people added, or changed in every standard field, which loading left alone. */
  kept: number;
  total: number;
  /** A few examples of each change, for the "what will change" preview. */
  examples: { added: string[]; updated: Array<{ key: string; fields: string[] }>; retired: string[]; restored: string[] };
}

export interface LoadContext {
  actor: Actor;
  /** For workspace data sets: the workspace being loaded. */
  orgId?: string;
  dryRun: boolean;
  /** Only add missing rows (the Currencies page's first-time button). The version is not recorded as loaded. */
  addOnly?: boolean;
  onProgress?: (done: number, total: number) => void;
}

export interface Actor {
  id: string;
  role?: string;
  permissions: string[];
}

export interface DataSetDefinition {
  id: string;
  name: string;
  /** One line on what the list is used for. */
  description: string;
  scope: DataSetScope;
  /** Holding any of these lets someone load or update it. Server data sets also need a platform administrator. */
  permissions: readonly string[];
  manifest: DataSetManifest;
  /** Large lists load in the background with progress. */
  large?: boolean;
  /** Rows saved now (for the workspace, for workspace data sets). */
  count(orgId?: string): Promise<number>;
  /** Work out (dryRun) or apply the load. */
  load(ctx: LoadContext): Promise<LoadResult>;
}

// ── Registry ───────────────────────────────────────────────────────────────

const dataSets = new Map<string, DataSetDefinition>();

export function registerDataSet(def: DataSetDefinition): void {
  dataSets.set(def.id, def);
}
export function unregisterDataSet(id: string): void {
  dataSets.delete(id);
}
export function getDataSet(id: string): DataSetDefinition {
  const def = dataSets.get(id);
  if (!def) throw new ApiError(404, 'There is no standard list with that name');
  return def;
}
export function allDataSets(): DataSetDefinition[] {
  return [...dataSets.values()];
}

/** The manifest entry of a shipped file. */
export function manifestOf(id: string): DataSetManifest {
  const m = (manifest.dataSets as unknown as DataSetManifest[]).find((d) => d.id === id);
  if (!m) throw new Error(`reference data: no manifest entry for ${id}`);
  return m;
}

// ── What is loaded where ───────────────────────────────────────────────────

export interface IReferenceDataState {
  _id: string;
  dataSetId: string;
  /** Null for server data sets. */
  orgId: string | null;
  version: string;
  checksum: string;
  rows: number;
  loadedAt: Date;
  loadedBy?: string;
  lastResult?: Omit<LoadResult, 'examples'>;
}

const stateSchema = new Schema<IReferenceDataState>(
  {
    _id: { type: String },
    dataSetId: { type: String, required: true, index: true },
    orgId: { type: String, default: null },
    version: { type: String, required: true },
    checksum: { type: String },
    rows: { type: Number, default: 0 },
    loadedAt: { type: Date, required: true },
    loadedBy: { type: String },
    lastResult: { type: Schema.Types.Mixed },
  },
  { versionKey: false }
);
export const ReferenceDataState = mongoose.model<IReferenceDataState>('ReferenceDataState', stateSchema);

const stateId = (def: DataSetDefinition, orgId?: string) => `${def.id}:${def.scope === 'server' ? 'server' : orgId ?? ''}`;

export async function loadedState(def: DataSetDefinition, orgId?: string) {
  return ReferenceDataState.findById(stateId(def, orgId)).lean();
}

// ── Permissions ────────────────────────────────────────────────────────────

export function canLoad(def: DataSetDefinition, actor: Actor): boolean {
  if (!def.permissions.some((p) => userHasPermission(actor.permissions, p))) return false;
  return def.scope === 'workspace' || isPlatformAdmin({ id: actor.id, role: actor.role, permissions: actor.permissions });
}

function assertCanLoad(def: DataSetDefinition, actor: Actor, orgId?: string) {
  if (def.scope === 'workspace' && !orgId) throw new ApiError(400, 'Choose a workspace first');
  if (!def.permissions.some((p) => userHasPermission(actor.permissions, p))) throw new ApiError(403, `You can't load ${def.name.toLowerCase()}`);
  if (def.scope === 'server' && !isPlatformAdmin({ id: actor.id, role: actor.role, permissions: actor.permissions })) {
    throw new ApiError(403, `${def.name} is shared by the whole server, so only a platform administrator can load or update it`);
  }
}

// ── Listing, preview and loading ───────────────────────────────────────────

export interface Job {
  id: string;
  dataSetId: string;
  orgId: string | null;
  status: 'running' | 'done' | 'failed';
  done: number;
  total: number;
  result?: LoadResult;
  error?: string;
  startedAt: Date;
  finishedAt?: Date;
  startedBy: string;
}

const jobs = new Map<string, Job>();
const MAX_JOBS = 30;
const runningKey = (def: DataSetDefinition, orgId?: string) => stateId(def, orgId);

function describe(def: DataSetDefinition) {
  const m = def.manifest;
  return {
    id: def.id,
    name: def.name,
    description: def.description,
    scope: def.scope,
    fileVersion: m.version,
    fileRows: m.rows,
    takenOn: m.takenOn,
    source: m.source,
    credit: m.credit,
    notes: m.notes ?? null,
    large: !!def.large,
  };
}

/** Every data set with what is loaded, for the Standard lists page. */
export async function listDataSets(actor: Actor, orgId?: string) {
  return Promise.all(
    allDataSets().map(async (def) => {
      const state = await loadedState(def, orgId);
      const running = [...jobs.values()].find((j) => j.status === 'running' && `${j.dataSetId}:${def.scope === 'server' ? 'server' : j.orgId}` === runningKey(def, orgId));
      return {
        ...describe(def),
        rows: await def.count(orgId),
        loaded: state ? { version: state.version, at: state.loadedAt, by: state.loadedBy ?? null, rows: state.rows } : null,
        updateAvailable: !!state && state.version !== def.manifest.version,
        canLoad: canLoad(def, actor),
        job: running ? publicJob(running) : null,
      };
    })
  );
}

/** A shipped file the server reads directly, never loaded into a collection (phone numbering plans, AUT-261). */
type FileOnlyManifest = DataSetManifest & { fileOnly?: boolean; name?: string; description?: string };

/** Source, version, licence and credit of every data set: the "Data sources" page. Anyone signed in may read it. */
export function credits() {
  const registered = new Set(allDataSets().map((d) => d.id));
  const fileOnly = (manifest.dataSets as unknown as FileOnlyManifest[])
    .filter((m) => m.fileOnly && !registered.has(m.id))
    .map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      description: m.description ?? '',
      scope: 'server' as DataSetScope,
      fileVersion: m.version,
      fileRows: m.rows,
      takenOn: m.takenOn,
      source: m.source,
      credit: m.credit,
      notes: m.notes ?? null,
      large: false,
    }));
  return [...allDataSets().map(describe), ...fileOnly];
}

/** What loading would add, change and retire, without changing anything. */
export async function previewLoad(id: string, actor: Actor, orgId?: string): Promise<LoadResult> {
  const def = getDataSet(id);
  assertCanLoad(def, actor, orgId);
  return def.load({ actor, orgId, dryRun: true });
}

/** Load now and wait (small lists, the old currency button, start-up and tests). */
export async function loadDataSet(id: string, actor: Actor, orgId?: string, onProgress?: LoadContext['onProgress'], opts: { skipPermission?: boolean; addOnly?: boolean } = {}): Promise<LoadResult> {
  const def = getDataSet(id);
  if (!opts.skipPermission) assertCanLoad(def, actor, orgId);
  const result = await def.load({ actor, orgId, dryRun: false, addOnly: opts.addOnly, onProgress });
  if (opts.addOnly) {
    if (result.added) logAudit({ userId: actor.id || undefined, action: 'core.reference_data.add_missing', resourceType: 'reference_data', resourceId: def.id, meta: { added: result.added } });
    return result;
  }
  const at = new Date();
  await ReferenceDataState.updateOne(
    { _id: stateId(def, orgId) },
    {
      $set: {
        dataSetId: def.id,
        orgId: def.scope === 'server' ? null : orgId ?? null,
        version: def.manifest.version,
        checksum: def.manifest.checksum,
        rows: await def.count(orgId),
        loadedAt: at,
        loadedBy: actor.id || undefined,
        lastResult: { ...result, examples: undefined },
      },
    },
    { upsert: true }
  );
  logAudit({
    userId: actor.id || undefined,
    action: 'core.reference_data.load',
    resourceType: 'reference_data',
    resourceId: def.id,
    meta: { scope: def.scope, workspaceId: orgId ?? null, version: def.manifest.version, added: result.added, updated: result.updated, retired: result.retired, restored: result.restored },
  });
  return result;
}

const publicJob = (j: Job) => ({ id: j.id, dataSetId: j.dataSetId, status: j.status, done: j.done, total: j.total, result: j.result ?? null, error: j.error ?? null, startedAt: j.startedAt, finishedAt: j.finishedAt ?? null });

/**
 * Start loading in the background and return at once; the page follows the job's progress. Only one load of a data
 * set runs at a time (per workspace for workspace data sets).
 */
export function startLoad(id: string, actor: Actor, orgId?: string) {
  const def = getDataSet(id);
  assertCanLoad(def, actor, orgId);
  const busy = [...jobs.values()].find((j) => j.status === 'running' && j.dataSetId === id && (def.scope === 'server' || j.orgId === (orgId ?? null)));
  if (busy) return publicJob(busy);
  const job: Job = { id: new mongoose.Types.ObjectId().toString(), dataSetId: id, orgId: orgId ?? null, status: 'running', done: 0, total: def.manifest.rows, startedAt: new Date(), startedBy: actor.id };
  jobs.set(job.id, job);
  for (const old of [...jobs.values()].filter((j) => j.status !== 'running').slice(0, Math.max(0, jobs.size - MAX_JOBS))) jobs.delete(old.id);
  void loadDataSet(id, actor, orgId, (done, total) => {
    job.done = done;
    job.total = total;
  })
    .then((result) => {
      job.result = result;
      job.status = 'done';
      job.done = job.total;
    })
    .catch((err: unknown) => {
      console.error(`[reference-data] loading ${id} failed:`, err);
      job.status = 'failed';
      job.error = err instanceof ApiError ? err.message : 'Loading failed. Try again later.';
    })
    .finally(() => {
      job.finishedAt = new Date();
    });
  return publicJob(job);
}

/** A load started by this person (or, for platform administrators, anyone's). */
export function jobStatus(jobId: string, actor: Actor) {
  const job = jobs.get(jobId);
  if (!job || (job.startedBy !== actor.id && !isPlatformAdmin({ id: actor.id, role: actor.role, permissions: actor.permissions }))) throw new ApiError(404, 'That load is not running');
  return publicJob(job);
}

/** Wait for every background load (tests). */
export async function settleJobs(timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs;
  while ([...jobs.values()].some((j) => j.status === 'running') && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
}

// ── Lists of rows in one collection ────────────────────────────────────────

const hasValue = (v: unknown) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length);
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const emptyResult = (): LoadResult => ({ added: 0, updated: 0, retired: 0, restored: 0, unchanged: 0, kept: 0, total: 0, examples: { added: [], updated: [], retired: [], restored: [] } });
const EXAMPLES = 15;
const BATCH = 500;

export interface StandardRowsOptions<Row extends Record<string, unknown>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  model: mongoose.Model<any>;
  /** Field that identifies a row, e.g. "code". */
  key: keyof Row & string;
  rows: readonly Row[];
  /** Fields the source owns. Everything else (whether a row is on, its own notes) belongs to people. */
  standardFields: readonly (keyof Row & string)[];
  version: string;
  /** Extra fields for a new row, e.g. whether it starts switched on. */
  insertDefaults?: (row: Row) => Record<string, unknown>;
  /**
   * Rows saved before standard lists knew their origin. Returns whether the row came from an earlier shipped list,
   * and which of its fields still hold that list's value (those are updated; any other difference is treated as a
   * change people made and kept). Without it, such rows count as people's own.
   */
  legacy?: (doc: Record<string, unknown>) => { standard: boolean; standardFields?: (field: string, value: unknown) => boolean } | null;
  /** Last word on an update: e.g. keep an old name as another name. */
  onUpdate?: (doc: Record<string, unknown>, set: Record<string, unknown>, row: Row) => void;
}

/** Add, update and retire one collection's standard rows (the rules are in this file's header). */
export async function syncStandardRows<Row extends Record<string, unknown>>(opts: StandardRowsOptions<Row>, ctx: LoadContext): Promise<LoadResult> {
  const { model, key, rows, standardFields, version } = opts;
  const out = emptyResult();
  out.total = rows.length;
  const docs = (await model.find({}).lean()) as Record<string, unknown>[];
  const byKey = new Map(docs.map((d) => [String(d[key]), d]));
  const seen = new Set<string>();
  // A source can mark rows retired itself (withdrawn currencies); then it, not this loader, decides.
  const sourceOwnsRetired = standardFields.includes('retired' as keyof Row & string);
  const ops: mongoose.AnyBulkWriteOperation[] = [];
  let done = 0;
  const flush = async (force = false) => {
    if (ctx.dryRun || (!force && ops.length < BATCH) || !ops.length) return;
    await model.bulkWrite(ops.splice(0) as never, { ordered: false });
  };

  for (const row of rows) {
    const k = String(row[key]);
    seen.add(k);
    const doc = byKey.get(k);
    if (!doc) {
      out.added++;
      if (out.examples.added.length < EXAMPLES) out.examples.added.push(k);
      const fields = Object.fromEntries(standardFields.map((f) => [f, row[f]]).filter(([, v]) => v !== undefined));
      ops.push({ insertOne: { document: { ...fields, ...(opts.insertDefaults?.(row) ?? {}), [key]: row[key], origin: 'standard', dataVersion: version } } });
    } else if (doc.origin === 'custom') {
      out.kept++;
    } else if (ctx.addOnly) {
      out.unchanged++;
    } else {
      let customized = (doc.customized as string[] | undefined) ?? [];
      const set: Record<string, unknown> = {};
      if (!doc.origin) {
        // Saved before this list knew where rows came from: work out once which fields people changed.
        const old = opts.legacy?.(doc) ?? null;
        if (!old?.standard) {
          out.kept++;
          if (!ctx.dryRun) ops.push({ updateOne: { filter: { _id: doc._id }, update: { $set: { origin: 'custom' } } } });
          continue;
        }
        customized = standardFields.filter((f) => hasValue(doc[f]) && !same(doc[f], row[f]) && !(old.standardFields?.(f, doc[f]) ?? true));
        set.origin = 'standard';
        if (customized.length) set.customized = customized;
      }
      const changed = standardFields.filter((f) => !customized.includes(f) && row[f] !== undefined && !same(doc[f], row[f]));
      for (const f of changed) set[f] = row[f];
      if (doc.retired && !sourceOwnsRetired) {
        set.retired = false;
        out.restored++;
        if (out.examples.restored.length < EXAMPLES) out.examples.restored.push(k);
      }
      if (changed.length) {
        opts.onUpdate?.(doc, set, row);
        out.updated++;
        if (out.examples.updated.length < EXAMPLES) out.examples.updated.push({ key: k, fields: changed });
      } else if (!doc.retired || sourceOwnsRetired) {
        if (customized.some((f) => !same(doc[f], row[f]))) out.kept++;
        else out.unchanged++;
      }
      if (doc.dataVersion !== version) set.dataVersion = version;
      if (Object.keys(set).length) ops.push({ updateOne: { filter: { _id: doc._id }, update: { $set: set } } });
    }
    done++;
    if (done % 100 === 0) ctx.onProgress?.(done, rows.length);
    await flush();
  }

  // Standard rows the source no longer has are kept and marked retired.
  for (const doc of ctx.addOnly ? [] : docs) {
    const k = String(doc[key]);
    if (seen.has(k) || doc.retired) continue;
    const old = doc.origin ? null : opts.legacy?.(doc) ?? null;
    if (doc.origin === 'standard' || old?.standard) {
      out.retired++;
      if (out.examples.retired.length < EXAMPLES) out.examples.retired.push(k);
      ops.push({ updateOne: { filter: { _id: doc._id }, update: { $set: { retired: true, origin: 'standard' } } } });
    } else {
      // Rows people added, which the source doesn't have: left alone.
      out.kept++;
      if (!doc.origin && !ctx.dryRun) ops.push({ updateOne: { filter: { _id: doc._id }, update: { $set: { origin: 'custom' } } } });
    }
  }
  await flush(true);
  ctx.onProgress?.(rows.length, rows.length);
  return out;
}
