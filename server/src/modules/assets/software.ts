/**
 * Installed software and its end of support (AUT-272): each asset can list the operating system, database or other
 * software it runs, chosen from the list or typed. A label says whether that version still gets security updates,
 * ends within the workspace's warning window (90 days by default), or has ended; the asset's owner team gets one
 * reminder as the date comes near; the list can be filtered and the dashboard counts them.
 *
 * Dates come from endoflife.date (MIT), shipped as a standard list (reference-data/software.mjs) and loaded through
 * the shared loader (Core → Standard lists → Update). No asset detail is ever sent anywhere.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { standardRowFields, type StandardRowFields } from '../core/referenceData/standardRow';
import { manifestOf, registerDataSet, syncStandardRows } from '../core/referenceData/registry';
import file from '../core/referenceData/lists/software.json';

const DAY = 86_400_000;
export const DEFAULT_SOON_DAYS = 90;
export const MAX_SOON_DAYS = 730;

export type SoftwareCycle = { cycle: string; label?: string; released?: string; eol: string | boolean; extendedEol?: string | boolean; lts?: boolean };
export type SoftwareProduct = { id: string; name: string; category: string; cycles: SoftwareCycle[] };

export interface IStandardSoftware extends StandardRowFields {
  id: string;
  name: string;
  category: string;
  cycles: SoftwareCycle[];
}
const softwareSchema = new Schema<IStandardSoftware>(
  {
    id: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    category: { type: String },
    cycles: { type: Schema.Types.Mixed, default: [] },
    ...standardRowFields,
  },
  { timestamps: true, minimize: false }
);
export const StandardSoftware = mongoose.model<IStandardSoftware>('StandardSoftware', softwareSchema);

const SHIPPED = (file as unknown as { products: SoftwareProduct[] }).products;
let index = new Map<string, SoftwareProduct>(SHIPPED.map((p) => [p.id, p]));

/** Read the list from the database (start-up, and after it is loaded). Until it is loaded, the shipped file is used. */
export async function refreshSoftwareIndex(): Promise<void> {
  const rows = (await StandardSoftware.find({ retired: { $ne: true } }).lean()) as unknown as SoftwareProduct[];
  index = new Map((rows.length ? rows : SHIPPED).map((p) => [p.id, { id: p.id, name: p.name, category: p.category, cycles: p.cycles }]));
}

export const softwareProducts = () => [...index.values()];
export const softwareProduct = (id: string) => index.get(id);

/** The release line a version belongs to: the version itself, or the longest cycle it starts with ("22.04.3" → "22.04"). */
export function cycleFor(product: SoftwareProduct, version: string): SoftwareCycle | undefined {
  const v = String(version ?? '').trim().toLowerCase().replace(/^v/, '');
  if (!v) return undefined;
  let best: SoftwareCycle | undefined;
  for (const c of product.cycles) {
    const k = c.cycle.toLowerCase();
    if ((v === k || v.startsWith(`${k}.`) || v.startsWith(`${k}-`)) && (!best || k.length > best.cycle.length)) best = c;
  }
  return best;
}

export type SupportState = 'supported' | 'ending' | 'ended' | 'unknown';

export interface SoftwareEntry {
  _id?: mongoose.Types.ObjectId;
  /** A product id from the list, or empty for software typed by hand. */
  product?: string;
  /** The name shown: the list's, or what was typed. */
  name: string;
  version?: string;
  /** End of support typed by hand, for software the list doesn't have. */
  eolOn?: Date;
}

export function supportOf(entry: SoftwareEntry, soonDays = DEFAULT_SOON_DAYS, now = new Date()): { state: SupportState; endsOn?: string; cycle?: string; label: string } {
  const product = entry.product ? index.get(entry.product) : undefined;
  const cycle = product && entry.version ? cycleFor(product, entry.version) : undefined;
  let end: string | boolean | undefined = cycle?.eol;
  if (entry.eolOn) end = new Date(entry.eolOn).toISOString().slice(0, 10);
  if (end === undefined) return { state: 'unknown', label: product ? 'Version not in the list' : 'No end date' };
  if (end === false) return { state: 'supported', cycle: cycle?.cycle, label: 'Supported' };
  if (end === true) return { state: 'ended', cycle: cycle?.cycle, label: 'Support ended' };
  const left = (new Date(`${end}T00:00:00Z`).getTime() - now.getTime()) / DAY;
  if (left < 0) return { state: 'ended', endsOn: end, cycle: cycle?.cycle, label: `Support ended ${end}` };
  if (left <= soonDays) return { state: 'ending', endsOn: end, cycle: cycle?.cycle, label: `Support ends ${end}` };
  return { state: 'supported', endsOn: end, cycle: cycle?.cycle, label: `Supported until ${end}` };
}

/** The worst state of an asset's software: ended, then ending, then supported. */
export function worstState(states: SupportState[]): SupportState | null {
  for (const s of ['ended', 'ending', 'supported', 'unknown'] as const) if (states.includes(s)) return s;
  return null;
}

/**
 * What the asset keeps for filters and reminders: the earliest dated end of support, and whether any version's
 * support has already ended with no date given. Kept up to date when the asset is saved and when the list is loaded.
 */
export function softwareSummary(entries: SoftwareEntry[]): { softwareEndsOn?: Date; softwareEnded: boolean } {
  let earliest: string | undefined;
  let ended = false;
  for (const e of entries) {
    const product = e.product ? index.get(e.product) : undefined;
    const end = e.eolOn ? new Date(e.eolOn).toISOString().slice(0, 10) : product && e.version ? cycleFor(product, e.version)?.eol : undefined;
    if (end === true) ended = true;
    else if (typeof end === 'string' && (!earliest || end < earliest)) earliest = end;
  }
  return { ...(earliest ? { softwareEndsOn: new Date(`${earliest}T00:00:00Z`) } : {}), softwareEnded: ended };
}

/** Workspace setting: how many days before the end date a version shows as ending, and the reminder goes. */
const settingsSchema = new Schema({ taskflowOrganizationId: { type: Schema.Types.ObjectId, required: true, unique: true }, soonDays: { type: Number, default: DEFAULT_SOON_DAYS, min: 1, max: 730 } }, { timestamps: true });
export const AssetSoftwareSettings = mongoose.model('AssetSoftwareSettings', settingsSchema);

export async function softwareSoonDays(orgId: unknown): Promise<number> {
  if (!orgId || !mongoose.isValidObjectId(String(orgId))) return DEFAULT_SOON_DAYS;
  const s = await AssetSoftwareSettings.findOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(String(orgId)) }).select('soonDays').lean();
  return s?.soonDays ?? DEFAULT_SOON_DAYS;
}

export async function setSoftwareSoonDays(orgId: string, value: unknown) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 730) throw new ApiError(400, 'Days of warning before support ends must be a whole number from 1 to 730');
  await AssetSoftwareSettings.updateOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(orgId) }, { $set: { soonDays: n } }, { upsert: true });
  return { soonDays: n };
}

/** Mongo filter for assets in use whose software has ended, or ends within `soonDays`. */
export function softwareFilter(which: 'ended' | 'ending', soonDays: number, now = new Date()): Record<string, unknown> {
  if (which === 'ended') return { $or: [{ softwareEnded: true }, { softwareEndsOn: { $lt: now } }] };
  return { softwareEndsOn: { $gte: now, $lte: new Date(now.getTime() + soonDays * DAY) } };
}

/** Every entry's label, for the asset screens. */
export function withSupport<T extends { installedSoftware?: SoftwareEntry[] }>(asset: T, soonDays: number, now = new Date()) {
  const list = asset.installedSoftware ?? [];
  if (!list.length) return asset;
  return { ...asset, installedSoftware: list.map((e) => ({ ...e, support: supportOf(e, soonDays, now) })) };
}

/** After the list is loaded, dates may have moved: refresh what each asset keeps. */
export async function recomputeSoftwareSummaries(): Promise<number> {
  const { Asset } = await import('./models/asset.model');
  const assets = await Asset.find({ 'installedSoftware.product': { $exists: true } }).select('installedSoftware').lean();
  let n = 0;
  for (const a of assets) {
    const sum = softwareSummary((a.installedSoftware ?? []) as SoftwareEntry[]);
    await Asset.updateOne({ _id: a._id }, sum.softwareEndsOn ? { $set: sum } : { $set: { softwareEnded: sum.softwareEnded }, $unset: { softwareEndsOn: 1 } });
    n++;
  }
  return n;
}

/** Software rows from a form: a product from the list or a typed name, a version, and an end date for typed ones. */
export function cleanSoftware(input: unknown): SoftwareEntry[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.length > 50) throw new ApiError(400, 'Send installed software as a list of up to 50');
  return input
    .map((raw) => {
      const r = (raw ?? {}) as Record<string, unknown>;
      const product = String(r.product ?? '').trim();
      const known = product ? index.get(product) : undefined;
      const name = (known?.name ?? String(r.name ?? '').trim()).slice(0, 120);
      if (!name) return null;
      const version = String(r.version ?? '').trim().slice(0, 60) || undefined;
      const eolRaw = String(r.eolOn ?? '').trim();
      let eolOn: Date | undefined;
      if (eolRaw) {
        eolOn = new Date(eolRaw);
        if (Number.isNaN(eolOn.getTime())) throw new ApiError(400, `End of support for ${name} is not a date`);
      }
      return { ...(known ? { product: known.id } : {}), name, ...(version ? { version } : {}), ...(eolOn ? { eolOn } : {}) } as SoftwareEntry;
    })
    .filter((x): x is SoftwareEntry => !!x);
}

/** The products and their release lines, for the picker. */
export function softwareCatalog(q?: unknown) {
  const t = String(q ?? '').trim().toLowerCase();
  return softwareProducts()
    .filter((p) => !t || p.name.toLowerCase().includes(t) || p.id.includes(t))
    .map((p) => ({ id: p.id, name: p.name, category: p.category, cycles: p.cycles.map((c) => ({ cycle: c.cycle, label: c.label ?? c.cycle, eol: c.eol, lts: !!c.lts })) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ── The list as a standard list (AUT-256) ─────────────────────────────────

registerDataSet({
  id: 'software',
  name: 'Software end-of-support dates',
  description: 'Release lines and end-of-support dates of common operating systems, databases, runtimes and servers, for the installed software on assets.',
  scope: 'server',
  permissions: [TASK_FLOW_PERMISSIONS.TASKFLOW.ASSETS.INVENTORY.MANAGE, TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE],
  manifest: manifestOf('software'),
  count: () => StandardSoftware.countDocuments({}),
  async load(ctx) {
    const result = await syncStandardRows(
      {
        model: StandardSoftware,
        key: 'id',
        rows: SHIPPED as unknown as Array<Record<string, unknown> & { id: string }>,
        standardFields: ['name', 'category', 'cycles'],
        version: manifestOf('software').version,
      },
      ctx
    );
    if (!ctx.dryRun) {
      await refreshSoftwareIndex();
      await recomputeSoftwareSummaries();
    }
    return result;
  },
});
