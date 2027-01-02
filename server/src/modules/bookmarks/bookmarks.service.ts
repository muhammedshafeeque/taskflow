/**
 * Quick Access pins (AUT-383) with permission filtering (AUT-384). Every call works on the caller's own pins in
 * the active workspace only; another user's or workspace's pin is "not found".
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { GraphAccess, resolveSavedRefs, visibleSummaries, type RecordSummary } from '../links/links.service';
import { RECORD_TYPE_DEFS, isRecordType, type RecordType } from '../links/recordTypes';
import { getPlatformEnabledModules } from '../core/core.service';
import { canAccessModule, type ModuleId } from '../../shared/constants/moduleAccess';
import { parseScreenPath } from '../../shared/screenModules';
import { Bookmark, BOOKMARK_LABEL_MAX, BOOKMARK_LIMIT, type IBookmark } from './bookmark.model';
import { EXTRA_PIN_LABELS, EXTRA_PIN_MODULES, EXTRA_PIN_TYPES, isExtraPinType, isPinType, resolveExtra, type ExtraPinType, type PinType } from './pinTypes';

export type BookmarkViewer = { orgId: string; userId: string; role?: string; permissions: string[] };

export type BookmarkItem = {
  id: string;
  kind: 'record' | 'screen';
  /** The custom name, or the record's title / the screen's saved name. */
  label: string;
  title: string;
  subtitle?: string;
  status?: string;
  link: string;
  recordType?: PinType;
  recordId?: string;
  moduleId?: string | null;
  position: number;
  customLabel: boolean;
};

function oid(id: string, what = 'Pinned item') {
  if (!mongoose.Types.ObjectId.isValid(id)) throw new ApiError(404, `${what} not found`);
  return new mongoose.Types.ObjectId(id);
}

function scope(v: BookmarkViewer) {
  return { user: oid(v.userId, 'User'), taskflowOrganizationId: oid(v.orgId, 'Workspace') };
}

function accessOf(v: BookmarkViewer) {
  return GraphAccess.for(v.orgId, { userId: v.userId, permissions: v.permissions });
}

export function cleanLabel(raw: unknown): string | undefined {
  if (raw == null) return undefined;
  if (typeof raw !== 'string') throw new ApiError(400, 'Name must be text');
  const label = raw.trim();
  if (label.length > BOOKMARK_LABEL_MAX) throw new ApiError(400, `Name can be at most ${BOOKMARK_LABEL_MAX} characters`);
  return label || undefined;
}

/** Module access for a screen pin, the same rule as the app's module tiles (canAccessModule). */
export async function screenAllowed(v: BookmarkViewer, moduleId: string | null | undefined, modules?: Awaited<ReturnType<typeof getPlatformEnabledModules>>) {
  if (!moduleId) return true;
  const enabled = modules ?? (await getPlatformEnabledModules(v.orgId));
  return canAccessModule({ role: v.role, permissions: v.permissions }, moduleId as ModuleId, enabled);
}

/** Sorts the caller's pins into shown items, hidden ones (lost access) and ones to delete (record gone). */
export async function resolvePins(v: BookmarkViewer, rows: IBookmark[]) {
  const access = accessOf(v);
  const refs = rows.filter((r) => r.kind === 'record' && r.recordType && r.recordId && isRecordType(r.recordType)).map((r) => ({ type: r.recordType as RecordType, id: String(r.recordId) }));
  const { visible, gone } = refs.length ? await resolveSavedRefs(access, refs) : { visible: new Map<string, RecordSummary>(), gone: new Set<string>() };
  // Doc pages and spaces, boards, sprints, saved filters and campaigns (AUT-393).
  const extra = new Map<string, { title: string; subtitle?: string; status?: string; link: string }>();
  for (const type of EXTRA_PIN_TYPES) {
    const ids = rows.filter((r) => r.kind === 'record' && r.recordType === type && r.recordId).map((r) => String(r.recordId));
    if (!ids.length) continue;
    const res = await resolveExtra(access, type, ids);
    for (const id of ids) {
      const v = res.visible.get(id);
      if (v) extra.set(`${type}:${id}`, v);
      else if (!res.existing.has(id)) gone.add(`${type}:${id}`);
    }
  }
  const modules = await getPlatformEnabledModules(v.orgId);
  const items: BookmarkItem[] = [];
  const hidden: IBookmark[] = [];
  const deleted: IBookmark[] = [];
  for (const row of rows) {
    if (row.kind === 'record') {
      if (!row.recordType || !isPinType(row.recordType) || !row.recordId) {
        deleted.push(row);
        continue;
      }
      const key = `${row.recordType}:${row.recordId}`;
      const summary = visible.get(key) ?? extra.get(key);
      if (summary) {
        items.push({
          id: String(row._id),
          kind: 'record',
          label: row.label || summary.title,
          title: summary.title,
          subtitle: summary.subtitle,
          status: summary.status,
          link: summary.link,
          recordType: row.recordType,
          recordId: String(row.recordId),
          moduleId: isExtraPinType(row.recordType) ? EXTRA_PIN_MODULES[row.recordType] : RECORD_TYPE_DEFS[row.recordType].module,
          position: row.position,
          customLabel: Boolean(row.label),
        });
      } else if (gone.has(key)) deleted.push(row);
      else hidden.push(row);
      continue;
    }
    const parsed = parseScreenPath(row.path);
    if (!parsed) {
      deleted.push(row);
      continue;
    }
    if (!(await screenAllowed(v, parsed.moduleId, modules))) {
      hidden.push(row);
      continue;
    }
    items.push({
      id: String(row._id),
      kind: 'screen',
      label: row.label || parsed.path,
      title: row.label || parsed.path,
      link: parsed.path,
      moduleId: parsed.moduleId,
      position: row.position,
      customLabel: Boolean(row.label),
    });
  }
  return { items, hidden, deleted };
}

async function ownRows(v: BookmarkViewer) {
  return (await Bookmark.find(scope(v)).sort({ position: 1, _id: 1 }).lean()) as IBookmark[];
}

/** The caller's Quick Access list: only what they may open now, fresh, with a count of the rest (AUT-384). */
export async function listBookmarks(v: BookmarkViewer) {
  const { items, hidden, deleted } = await resolvePins(v, await ownRows(v));
  // Records that no longer exist are dropped; lost access is kept, since it can come back.
  if (deleted.length) await Bookmark.deleteMany({ ...scope(v), _id: { $in: deleted.map((d) => d._id) } });
  return { items, hiddenCount: hidden.length, limit: BOOKMARK_LIMIT };
}

/** Whether a record or screen is pinned, for the pin button. Never confirms a record the caller can't see. */
export async function bookmarkState(v: BookmarkViewer, query: { type?: unknown; id?: unknown; path?: unknown }) {
  if (query.path != null) {
    const parsed = parseScreenPath(query.path);
    if (!parsed) return { pinned: false, id: null };
    const row = await Bookmark.findOne({ ...scope(v), kind: 'screen', path: parsed.path }).select('_id').lean();
    return { pinned: Boolean(row), id: row ? String(row._id) : null };
  }
  if (!isPinType(query.type) || typeof query.id !== 'string' || !mongoose.Types.ObjectId.isValid(query.id)) {
    throw new ApiError(400, 'Give a record type and id, or a path');
  }
  if (!(await canOpen(v, query.type, query.id))) return { pinned: false, id: null };
  const row = await Bookmark.findOne({ ...scope(v), kind: 'record', recordType: query.type, recordId: new mongoose.Types.ObjectId(query.id) })
    .select('_id')
    .lean();
  return { pinned: Boolean(row), id: row ? String(row._id) : null };
}

/** Pin a record (only one the caller can open now) or an in-app screen. Pinning again returns the same pin. */
export async function pinBookmark(v: BookmarkViewer, body: Record<string, unknown>) {
  const label = cleanLabel(body.label);
  const base = scope(v);
  let match: Record<string, unknown>;
  let doc: Partial<IBookmark>;
  if (body.kind === 'record') {
    if (!isPinType(body.recordType)) throw new ApiError(400, 'Unknown record type');
    const recordId = String(body.recordId ?? '');
    const name = isExtraPinType(body.recordType) ? EXTRA_PIN_LABELS[body.recordType] : RECORD_TYPE_DEFS[body.recordType].label;
    // Same answer for "doesn't exist" and "can't see it" (AUT-384).
    if (!mongoose.Types.ObjectId.isValid(recordId) || !(await canOpen(v, body.recordType, recordId))) throw new ApiError(404, `${name} not found`);
    match = { kind: 'record', recordType: body.recordType, recordId: new mongoose.Types.ObjectId(recordId) };
    doc = { ...match };
  } else if (body.kind === 'screen') {
    const parsed = parseScreenPath(body.path);
    if (!parsed) throw new ApiError(400, 'Only a page inside the app can be pinned');
    if (!(await screenAllowed(v, parsed.moduleId))) throw new ApiError(403, 'You can’t open this page');
    match = { kind: 'screen', path: parsed.path };
    doc = { ...match, moduleId: parsed.moduleId };
  } else {
    throw new ApiError(400, 'Pin a record or a screen');
  }
  const existing = await Bookmark.findOne({ ...base, ...match }).lean();
  if (existing) return { item: await one(v, existing._id), created: false };
  const count = await Bookmark.countDocuments(base);
  if (count >= BOOKMARK_LIMIT) {
    throw new ApiError(409, `You can pin up to ${BOOKMARK_LIMIT} items in this workspace. Unpin something first.`);
  }
  const last = await Bookmark.findOne(base).sort({ position: -1 }).select('position').lean();
  try {
    const created = await Bookmark.create({ ...base, ...doc, label, position: (last?.position ?? -1) + 1 });
    // Pins made at the same moment could all pass the count above: whoever lands past the limit backs out.
    const ahead = await Bookmark.countDocuments({ ...base, $or: [{ createdAt: { $lt: created.createdAt } }, { createdAt: created.createdAt, _id: { $lt: created._id } }] });
    if (ahead >= BOOKMARK_LIMIT) {
      await Bookmark.deleteOne({ _id: created._id });
      throw new ApiError(409, `You can pin up to ${BOOKMARK_LIMIT} items in this workspace. Unpin something first.`);
    }
    return { item: await one(v, created._id), created: true };
  } catch (err) {
    // Two pins of the same thing at once: the other one won.
    if ((err as { code?: number }).code === 11000) {
      const again = await Bookmark.findOne({ ...base, ...match }).lean();
      if (again) return { item: await one(v, again._id), created: false };
    }
    throw err;
  }
}

/** Whether the viewer may open this record or item now. */
export async function canOpen(v: BookmarkViewer, type: PinType, id: string): Promise<boolean> {
  if (isExtraPinType(type)) return (await resolveExtra(accessOf(v), type as ExtraPinType, [id])).visible.has(id);
  if (!isRecordType(type)) return false;
  return (await visibleSummaries(accessOf(v), [{ type, id }])).size > 0;
}

async function one(v: BookmarkViewer, id: mongoose.Types.ObjectId) {
  const row = (await Bookmark.findOne({ ...scope(v), _id: id }).lean()) as IBookmark | null;
  if (!row) throw new ApiError(404, 'Pinned item not found');
  const { items } = await resolvePins(v, [row]);
  if (!items.length) throw new ApiError(404, 'Pinned item not found');
  return items[0];
}

async function ownRow(v: BookmarkViewer, id: string) {
  const row = await Bookmark.findOne({ ...scope(v), _id: oid(id) });
  if (!row) throw new ApiError(404, 'Pinned item not found');
  return row;
}

/** Rename a pin; an empty name goes back to the record's own title. */
export async function renameBookmark(v: BookmarkViewer, id: string, body: Record<string, unknown>) {
  const row = await ownRow(v, id);
  if (!('label' in body)) throw new ApiError(400, 'Give a name');
  const label = cleanLabel(body.label);
  row.label = label;
  if (!label) row.set('label', undefined);
  await row.save();
  return one(v, row._id);
}

export async function unpinBookmark(v: BookmarkViewer, id: string) {
  const row = await ownRow(v, id);
  await row.deleteOne();
}

/**
 * Put the caller's pins in a new order (AUT-389): the ids of exactly the pins they can see, each once. Pins hidden
 * for lost access keep their place, so the order never reveals them; pins of deleted records are dropped.
 */
export async function reorderBookmarks(v: BookmarkViewer, body: Record<string, unknown>) {
  const ids = body.ids;
  if (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string')) throw new ApiError(400, 'Give the list of pinned item ids');
  const rows = await ownRows(v);
  const { items, deleted } = await resolvePins(v, rows);
  const visible = items.map((i) => i.id);
  const given = ids as string[];
  const same = given.length === visible.length && new Set(given).size === given.length && given.every((x) => visible.includes(x));
  if (!same) throw new ApiError(400, 'The order must list each of your pinned items once');
  const gone = new Set(deleted.map((d) => String(d._id)));
  const shown = new Set(visible);
  let next = 0;
  // Visible slots take the new order; hidden pins stay where they were.
  const order = rows.filter((r) => !gone.has(String(r._id))).map((r) => (shown.has(String(r._id)) ? given[next++] : String(r._id)));
  if (gone.size) await Bookmark.deleteMany({ ...scope(v), _id: { $in: [...gone].map((x) => new mongoose.Types.ObjectId(x)) } });
  await Bookmark.bulkWrite(order.map((id, position) => ({ updateOne: { filter: { ...scope(v), _id: new mongoose.Types.ObjectId(id) }, update: { $set: { position } } } })));
  return listBookmarks(v);
}

/** Remove the caller's pins they can no longer open (and any whose record is gone). */
export async function removeUnavailableBookmarks(v: BookmarkViewer) {
  const { hidden, deleted } = await resolvePins(v, await ownRows(v));
  const drop = [...hidden, ...deleted].map((r) => r._id);
  if (drop.length) await Bookmark.deleteMany({ ...scope(v), _id: { $in: drop } });
  return { removed: hidden.length };
}
