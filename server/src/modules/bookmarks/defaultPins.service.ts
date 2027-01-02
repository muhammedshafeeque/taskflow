/**
 * Workspace default Quick Access pins (AUT-394). A workspace admin keeps a short list of screens and records; each
 * person who joins the workspace after the list first existed gets a one-time copy in their own pins, the first
 * time their pins load. From then on the list is theirs: changing the defaults later never touches it.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { parseScreenPath } from '../../shared/screenModules';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { isWorkspaceAdmin } from '../organizations/workspaceStatus';
import { Bookmark, BOOKMARK_LIMIT, type IBookmark } from './bookmark.model';
import { DefaultPin, DEFAULT_PIN_LIMIT, type IDefaultPin } from './defaultPin.model';
import { EXTRA_PIN_LABELS, isExtraPinType, isPinType, type PinType } from './pinTypes';
import { RECORD_TYPE_DEFS } from '../links/recordTypes';
import { canOpen, cleanLabel, resolvePins, screenAllowed, type BookmarkItem, type BookmarkViewer } from './bookmarks.service';

/** Saved filters are one person's own, so they can't be handed to everyone. */
const PERSONAL_TYPES = new Set<PinType>(['saved_filter']);

function orgOid(v: BookmarkViewer) {
  if (!mongoose.Types.ObjectId.isValid(v.orgId)) throw new ApiError(404, 'Workspace not found');
  return new mongoose.Types.ObjectId(v.orgId);
}

async function assertAdmin(v: BookmarkViewer) {
  if (!(await isWorkspaceAdmin(v.userId, v.orgId))) throw new ApiError(403, 'Workspace admin access required');
}

async function rowsOf(v: BookmarkViewer) {
  return (await DefaultPin.find({ taskflowOrganizationId: orgOid(v) }).sort({ position: 1, _id: 1 }).lean()) as IDefaultPin[];
}

/** The workspace's defaults as the admin sees them, fresh and checked like their own pins. */
export async function listDefaultPins(v: BookmarkViewer) {
  await assertAdmin(v);
  const rows = await rowsOf(v);
  const { items, hidden, deleted } = await resolvePins(v, rows as unknown as IBookmark[]);
  // A default whose record was deleted goes; one this admin can't open stays, counted but not named.
  if (deleted.length) await DefaultPin.deleteMany({ taskflowOrganizationId: orgOid(v), _id: { $in: deleted.map((d) => d._id) } });
  return { items, hiddenCount: hidden.length, limit: DEFAULT_PIN_LIMIT };
}

type Entry = { kind: 'record'; recordType: PinType; recordId: mongoose.Types.ObjectId; label?: string } | { kind: 'screen'; path: string; moduleId: string | null; label?: string };

/** Replace the workspace's defaults: screens and records the admin can open now, at most ten, each once. */
export async function setDefaultPins(v: BookmarkViewer, body: Record<string, unknown>) {
  await assertAdmin(v);
  const raw = body.items;
  if (!Array.isArray(raw)) throw new ApiError(400, 'Give the list of default pins');
  if (raw.length > DEFAULT_PIN_LIMIT) throw new ApiError(400, `A workspace can have at most ${DEFAULT_PIN_LIMIT} default pins`);
  const entries: Entry[] = [];
  const seen = new Set<string>();
  for (const item of raw as Array<Record<string, unknown>>) {
    if (!item || typeof item !== 'object') throw new ApiError(400, 'Each default pin must be a record or a screen');
    const label = cleanLabel(item.label);
    let entry: Entry;
    if (item.kind === 'record') {
      if (!isPinType(item.recordType)) throw new ApiError(400, 'Unknown record type');
      const type = item.recordType;
      const name = isExtraPinType(type) ? EXTRA_PIN_LABELS[type] : RECORD_TYPE_DEFS[type].label;
      if (PERSONAL_TYPES.has(type)) throw new ApiError(400, `A ${name.toLowerCase()} is personal, so it can't be a default pin`);
      const recordId = String(item.recordId ?? '');
      // Same answer for "doesn't exist" and "you can't see it", as for a person's own pins (AUT-384).
      if (!mongoose.Types.ObjectId.isValid(recordId) || !(await canOpen(v, type, recordId))) throw new ApiError(404, `${name} not found`);
      entry = { kind: 'record', recordType: type, recordId: new mongoose.Types.ObjectId(recordId), label };
    } else if (item.kind === 'screen') {
      const parsed = parseScreenPath(item.path);
      if (!parsed) throw new ApiError(400, 'Only a page inside the app can be a default pin');
      if (!(await screenAllowed(v, parsed.moduleId))) throw new ApiError(403, 'You can’t open this page');
      entry = { kind: 'screen', path: parsed.path, moduleId: parsed.moduleId ?? null, label };
    } else {
      throw new ApiError(400, 'Each default pin must be a record or a screen');
    }
    const key = entry.kind === 'record' ? `r:${entry.recordType}:${entry.recordId}` : `s:${entry.path}`;
    if (seen.has(key)) throw new ApiError(400, 'Each default pin can be on the list once');
    seen.add(key);
    entries.push(entry);
  }
  const org = orgOid(v);
  await DefaultPin.deleteMany({ taskflowOrganizationId: org });
  if (entries.length) {
    await DefaultPin.insertMany(entries.map((e, position) => ({ ...e, taskflowOrganizationId: org, position, createdBy: new mongoose.Types.ObjectId(v.userId) })));
    // People already here keep their own lists; only those who join from now on get a copy.
    await Organization.updateOne({ _id: org, $or: [{ defaultPinsSince: null }, { defaultPinsSince: { $exists: false } }] }, { $set: { defaultPinsSince: new Date() } });
  }
  return listDefaultPins(v);
}

/**
 * Give this person their one-time copy of the workspace defaults, if they joined after the defaults existed and
 * haven't had it yet. Only items they may open now are copied, so a new member never starts with a row of
 * "no longer available" pins; every copied pin is still checked on each read like any other.
 */
export async function applyDefaultPins(v: BookmarkViewer): Promise<number> {
  if (!mongoose.Types.ObjectId.isValid(v.userId) || !mongoose.Types.ObjectId.isValid(v.orgId)) return 0;
  const org = orgOid(v);
  const user = new mongoose.Types.ObjectId(v.userId);
  // Claimed once, so two pages loading at the same moment can't both copy.
  const member = await OrganizationMember.findOneAndUpdate(
    { organization: org, user, status: 'active', defaultPinsApplied: { $ne: true } },
    { $set: { defaultPinsApplied: true } },
    { new: false }
  )
    .select('createdAt')
    .lean();
  if (!member) return 0;
  const workspace = await Organization.findById(org).select('defaultPinsSince').lean();
  const since = workspace?.defaultPinsSince;
  if (!since || !member.createdAt || member.createdAt < since) return 0;
  const defaults = await rowsOf(v);
  if (!defaults.length) return 0;
  const { items } = await resolvePins(v, defaults as unknown as IBookmark[]);
  const allowed = new Set(items.map((i: BookmarkItem) => i.id));
  const scope = { user, taskflowOrganizationId: org };
  let count = await Bookmark.countDocuments(scope);
  const last = await Bookmark.findOne(scope).sort({ position: -1 }).select('position').lean();
  let position = (last?.position ?? -1) + 1;
  let copied = 0;
  for (const d of defaults) {
    if (!allowed.has(String(d._id))) continue;
    if (count >= BOOKMARK_LIMIT) break;
    const match = d.kind === 'record' ? { kind: 'record', recordType: d.recordType, recordId: d.recordId } : { kind: 'screen', path: d.path };
    try {
      const r = await Bookmark.updateOne(
        { ...scope, ...match },
        { $setOnInsert: { ...scope, ...match, ...(d.kind === 'screen' ? { moduleId: d.moduleId ?? null } : {}), ...(d.label ? { label: d.label } : {}), position } },
        { upsert: true }
      );
      if (r.upsertedCount) {
        copied += 1;
        count += 1;
        position += 1;
      }
    } catch (err) {
      // Pinned by the person at the same moment: theirs stands.
      if ((err as { code?: number }).code !== 11000) throw err;
    }
  }
  return copied;
}
