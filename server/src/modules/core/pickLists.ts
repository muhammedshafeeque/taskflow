/**
 * AUT-245: editable pick lists. A module registers each of its lists once, with today's options as defaults; a
 * workspace stores only what it changed (a renamed, reordered or switched-off option, or one it added), so a new
 * default option still reaches workspaces that never touched the list.
 *
 * Options have stable keys: a rename keeps the key, so stored records, rules and imports keep working. An option that
 * records use can be switched off or merged into another, never deleted. System options carry meaning in the code and
 * can only be renamed or moved.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import type { ModuleId } from '../../shared/constants/moduleAccess';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';

type PropValue = string | boolean;
export type PickOption = { key: string; label: string; order: number; active: boolean; system?: boolean; custom?: boolean; props?: Record<string, PropValue> };

/**
 * AUT-246: what an option means to the code, as a property the workspace sets per option, so behaviour never hangs on
 * an option's name: an asset category "has network details", a purchase order category "creates assets".
 */
export type PickProperty =
  | { key: string; label: string; type: 'flag'; help?: string }
  | { key: string; label: string; type: 'choice'; choices: Array<{ value: string; label: string }>; help?: string }
  | { key: string; label: string; type: 'text'; help?: string };

export interface PickListDef {
  /** Unique, e.g. `crm.lead_source`. */
  key: string;
  module: ModuleId;
  label: string;
  description?: string;
  /** `active: false` ships an option switched off, for the workspace to switch on (AUT-269). */
  defaults: Array<{ key: string; label: string; system?: boolean; active?: boolean; props?: Record<string, PropValue> }>;
  /** Properties each option carries (AUT-246). */
  properties?: PickProperty[];
  /** Who may change it. */
  manage: string[];
  /** How many of the workspace's records use an option. */
  usage?: (orgId: mongoose.Types.ObjectId, key: string) => Promise<number>;
  /** Move every record (and rule) from one option to another, for a merge. */
  replace?: (orgId: mongoose.Types.ObjectId, from: string, to: string) => Promise<void>;
}

const lists = new Map<string, PickListDef>();
export function registerPickList(def: PickListDef): void {
  lists.set(def.key, def);
}
export const pickListDefs = () => [...lists.values()];
const defOf = (key: string) => {
  const def = lists.get(key);
  if (!def) throw new ApiError(404, 'Unknown pick list');
  return def;
};

type Change = { label?: string; order?: number; active?: boolean; props?: Record<string, PropValue> };
type Stored = { changes?: Record<string, Change>; added?: Array<{ key: string; label: string; order: number; active: boolean; props?: Record<string, PropValue> }> };

const schema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true },
    list: { type: String, required: true },
    /** Changes to the default options, by key. */
    changes: { type: Schema.Types.Mixed, default: {} },
    /** Options the workspace added. */
    added: { type: [{ _id: false, key: String, label: String, order: Number, active: Boolean, props: Schema.Types.Mixed }], default: [] },
  },
  { timestamps: true, minimize: false }
);
schema.index({ taskflowOrganizationId: 1, list: 1 }, { unique: true });
export const PickListSettings = mongoose.model('PickListSettings', schema);

const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));

/** A list's options for a workspace: the defaults with its changes, then what it added, in order. */
/** Every property of the list with a value: the option's own, else its default, else off / empty. */
function propsOf(def: PickListDef, ...layers: Array<Record<string, PropValue> | undefined>): Record<string, PropValue> | undefined {
  if (!def.properties?.length) return undefined;
  const out: Record<string, PropValue> = {};
  for (const p of def.properties) {
    let v: PropValue = p.type === 'flag' ? false : '';
    for (const l of layers) if (l && l[p.key] !== undefined) v = l[p.key];
    out[p.key] = v;
  }
  return out;
}

export function optionsFrom(def: PickListDef, stored: Stored | null | undefined): PickOption[] {
  const changes = stored?.changes ?? {};
  const out: PickOption[] = def.defaults.map((d, i) => {
    const props = propsOf(def, d.props, changes[d.key]?.props);
    return {
      key: d.key,
      label: changes[d.key]?.label ?? d.label,
      order: changes[d.key]?.order ?? i,
      active: d.system ? true : changes[d.key]?.active ?? d.active ?? true,
      ...(d.system ? { system: true } : {}),
      ...(props ? { props } : {}),
    };
  });
  for (const a of stored?.added ?? []) {
    if (out.some((o) => o.key === a.key)) continue;
    const props = propsOf(def, a.props);
    out.push({ key: a.key, label: a.label, order: a.order, active: a.active !== false, custom: true, ...(props ? { props } : {}) });
  }
  return out.sort((a, b) => a.order - b.order);
}

/** One option (switched-off ones included), or undefined when the list doesn't know the value. */
export async function pickOption(orgId: unknown, list: string, key: unknown): Promise<PickOption | undefined> {
  if (key === undefined || key === null || key === '') return undefined;
  return (await pickListOptions(orgId, list)).find((o) => o.key === String(key));
}

/** The keys of the options whose property has this value, such as every asset category that holds data. */
export async function pickKeysWhere(orgId: unknown, list: string, prop: string, value: PropValue = true): Promise<string[]> {
  return (await pickListOptions(orgId, list)).filter((o) => o.props?.[prop] === value).map((o) => o.key);
}

/** A property's value checked against the list's definition; undefined when not sent. */
function cleanProps(def: PickListDef, raw: unknown): Record<string, PropValue> | undefined {
  if (!def.properties?.length || !raw || typeof raw !== 'object') return undefined;
  const out: Record<string, PropValue> = {};
  for (const p of def.properties) {
    const v = (raw as Record<string, unknown>)[p.key];
    if (v === undefined) continue;
    if (p.type === 'flag') out[p.key] = v === true;
    else if (p.type === 'choice') {
      const s = String(v ?? '');
      if (s && !p.choices.some((c) => c.value === s)) throw new ApiError(400, `${p.label} must be one of ${p.choices.map((c) => c.label).join(', ')}`);
      out[p.key] = s;
    } else out[p.key] = String(v ?? '').trim().slice(0, 80);
  }
  return out;
}

const sameProps = (a: Record<string, PropValue> | undefined, b: Record<string, PropValue> | undefined) =>
  JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

async function storedOf(orgId: unknown, list: string): Promise<Stored | null> {
  if (!orgId || !mongoose.Types.ObjectId.isValid(String(orgId))) return null;
  return (await PickListSettings.findOne({ taskflowOrganizationId: oid(orgId), list }).lean()) as Stored | null;
}

export async function pickListOptions(orgId: unknown, list: string): Promise<PickOption[]> {
  return optionsFrom(defOf(list), await storedOf(orgId, list));
}

/** Labels by key, for showing stored values (switched-off options included). */
export async function pickListLabels(orgId: unknown, list: string): Promise<Record<string, string>> {
  return Object.fromEntries((await pickListOptions(orgId, list)).map((o) => [o.key, o.label]));
}

/**
 * A value for a record: an active option's key, or the value the record already has (an option switched off stays
 * valid where it is used). Labels are accepted too, so imports that send "LinkedIn" keep working.
 */
export async function checkPickValue(orgId: unknown, list: string, value: unknown, current?: unknown): Promise<string | undefined> {
  if (value === undefined || value === null || value === '') return undefined;
  const raw = String(value).trim();
  if (current !== undefined && current !== null && raw === String(current)) return raw;
  const options = await pickListOptions(orgId, list);
  const hit = options.find((o) => o.key === raw) ?? options.find((o) => o.label.toLowerCase() === raw.toLowerCase() || o.key === raw.toLowerCase());
  if (!hit) throw new ApiError(400, `"${raw}" is not an option of ${defOf(list).label}`);
  if (!hit.active && hit.key !== current) throw new ApiError(400, `"${hit.label}" is switched off in ${defOf(list).label}`);
  return hit.key;
}

/** Several values at once (for a multi-pick field such as services). */
export async function checkPickValues(orgId: unknown, list: string, values: unknown, current: unknown[] = []): Promise<string[]> {
  if (!Array.isArray(values)) return [];
  const keep = new Set(current.map(String));
  const out: string[] = [];
  for (const v of values) {
    const raw = String(v ?? '').trim();
    if (!raw) continue;
    const key = keep.has(raw) ? raw : await checkPickValue(orgId, list, raw);
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

// ── Settings ──────────────────────────────────────────────────────────────

const canManage = (permissions: string[], def: PickListDef) => def.manage.some((p) => userHasPermission(permissions, p));

export async function listPickLists(orgId: string, permissions: string[], enabledModules: Partial<Record<ModuleId, boolean>>) {
  const out = [];
  for (const def of pickListDefs()) {
    if (enabledModules[def.module] === false) continue;
    out.push({ key: def.key, module: def.module, label: def.label, description: def.description, ...(def.properties?.length ? { properties: def.properties } : {}), canChange: canManage(permissions, def), options: await pickListOptions(orgId, def.key) });
  }
  return out;
}

const KEY = /^[a-z0-9][a-z0-9_]{0,39}$/;
const slug = (label: string) => label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'option';

/**
 * Save a list as the editor shows it: every option with its label, order and on/off. New options have no key yet,
 * or a new one. A default option, or one in use, can't be left out: switch it off instead.
 */
export async function savePickList(orgId: string, list: string, userId: string, permissions: string[], input: { options?: unknown }) {
  const def = defOf(list);
  if (!canManage(permissions, def)) throw new ApiError(403, `You can't change ${def.label}`);
  if (!Array.isArray(input.options) || input.options.length > 200) throw new ApiError(400, 'Send the options as a list of up to 200');
  const before = await pickListOptions(orgId, list);
  const byKey = new Map(before.map((o) => [o.key, o]));
  const changes: Record<string, Change> = {};
  const added: Stored['added'] = [];
  const seen = new Set<string>();
  const seenLabels = new Set<string>();
  for (const [i, raw] of (input.options as Array<{ key?: unknown; label?: unknown; active?: unknown; props?: unknown }>).entries()) {
    const label = String(raw?.label ?? '').trim().slice(0, 60);
    if (!label) throw new ApiError(400, 'Every option needs a name');
    if (seenLabels.has(label.toLowerCase())) throw new ApiError(400, `"${label}" is in the list twice`);
    seenLabels.add(label.toLowerCase());
    const given = raw?.key ? String(raw.key) : '';
    const existing = given ? byKey.get(given) : undefined;
    const active = raw?.active !== false;
    const sent = cleanProps(def, raw?.props);
    if (existing) {
      if (existing.system && !active) throw new ApiError(400, `"${existing.label}" is used by the app and can't be switched off; you can rename it`);
      seen.add(existing.key);
      const d = def.defaults.findIndex((x) => x.key === existing.key);
      if (d >= 0) {
        const c: Change = {};
        if (label !== def.defaults[d].label) c.label = label;
        if (i !== d) c.order = i;
        if (active !== (def.defaults[d].active !== false)) c.active = active;
        const props = propsOf(def, existing.props, sent);
        if (props && !sameProps(props, propsOf(def, def.defaults[d].props))) c.props = props;
        if (Object.keys(c).length) changes[existing.key] = c;
      } else {
        const props = propsOf(def, existing.props, sent);
        added.push({ key: existing.key, label, order: i, active, ...(props ? { props } : {}) });
      }
    } else {
      let key = given && KEY.test(given) ? given : slug(label);
      while (byKey.has(key) || seen.has(key)) key = `${key.slice(0, 36)}_${Math.floor(Math.random() * 900 + 100)}`;
      seen.add(key);
      const props = propsOf(def, sent);
      added.push({ key, label, order: i, active, ...(props ? { props } : {}) });
    }
  }
  // Left out: a default can't go, and an option in use can't go.
  for (const o of before) {
    if (seen.has(o.key)) continue;
    if (!o.custom) throw new ApiError(400, `"${o.label}" is a standard option: switch it off instead`);
    const used = def.usage ? await def.usage(oid(orgId), o.key) : 0;
    if (used > 0) throw new ApiError(409, `"${o.label}" is used by ${used} record${used === 1 ? '' : 's'}: switch it off, or merge it into another option`);
  }
  await PickListSettings.findOneAndUpdate({ taskflowOrganizationId: oid(orgId), list }, { $set: { changes, added } }, { upsert: true });
  const after = await pickListOptions(orgId, list);
  logAudit({ userId, action: 'core.picklist.update', resourceType: 'pick_list', resourceId: list, meta: { workspaceId: orgId, list, before, after } });
  return after;
}

/** Move every record from one option to another and switch the first off (it is removed if the workspace added it). */
export async function mergePickOption(orgId: string, list: string, userId: string, permissions: string[], from: string, into: string) {
  const def = defOf(list);
  if (!canManage(permissions, def)) throw new ApiError(403, `You can't change ${def.label}`);
  const options = await pickListOptions(orgId, list);
  const a = options.find((o) => o.key === from);
  const b = options.find((o) => o.key === into);
  if (!a || !b || a.key === b.key) throw new ApiError(400, 'Choose two different options to merge');
  if (a.system) throw new ApiError(400, `"${a.label}" is used by the app and can't be merged away`);
  if (!b.active) throw new ApiError(400, `"${b.label}" is switched off`);
  if (def.replace) await def.replace(oid(orgId), a.key, b.key);
  const stored = (await storedOf(orgId, list)) ?? {};
  const changes = { ...(stored.changes ?? {}) };
  let added = [...(stored.added ?? [])];
  if (a.custom) added = added.filter((x) => x.key !== a.key);
  else changes[a.key] = { ...changes[a.key], active: false };
  await PickListSettings.findOneAndUpdate({ taskflowOrganizationId: oid(orgId), list }, { $set: { changes, added } }, { upsert: true });
  logAudit({ userId, action: 'core.picklist.merge', resourceType: 'pick_list', resourceId: list, meta: { workspaceId: orgId, list, from: a.key, into: b.key } });
  return pickListOptions(orgId, list);
}
