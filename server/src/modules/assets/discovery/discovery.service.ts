import crypto from 'crypto';
import { checkPickValue, pickListOptions } from '../../core/pickLists';
import { ASSET_CATEGORY_LIST } from '../assetPickLists';
import mongoose from 'mongoose';
import { parse } from 'csv-parse/sync';
import { ApiError } from '../../../utils/ApiError';
import { escapeRegex } from '../../../utils/safeUrl';
import { requireWorkspaceId, toOrgOid } from '../../crm/crmWorkspace';
import { logAudit } from '../../auditLogs/logAudit';
import { User } from '../../auth/user.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Asset } from '../models/asset.model';
import { AssetLicense } from '../models/assetLicense.model';
import { nextAssetTag } from '../assetTag';
import { CmdbCi, CmdbCiType } from '../cmdb/cmdb.models';
import { createCi, ensureStarterTypes, recordCiEvent, updateCi } from '../cmdb/cmdb.service';
import { DiscoveryItem, DiscoveryKey, DiscoverySettings } from './discovery.models';
import { ASSET_IMPORT_FIELDS, cleanAssetRow, decideMatch, installedCount, mapHeaders, matchKeyOf, normaliseReport, type DiscoveryReport } from './discoveryMath';

/** CSV import and the discovery feed that keep the inventory current (AUT-210). */

type Ws = string | null | undefined;
const hash = (plain: string) => crypto.createHash('sha256').update(plain).digest('hex');
const oid = (v: unknown) => (v && mongoose.Types.ObjectId.isValid(String(v)) ? new mongoose.Types.ObjectId(String(v)) : undefined);

// ── Keys ─────────────────────────────────────────────────────────────────

export async function listKeys(ws: Ws) {
  return DiscoveryKey.find({ taskflowOrganizationId: toOrgOid(requireWorkspaceId(ws)) }).select('-keyHash').sort({ createdAt: -1 }).lean();
}

/** A new key; the full key is shown once and only its hash is kept. */
export async function createKey(ws: Ws, nameRaw: unknown, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const name = String(nameRaw ?? '').trim().slice(0, 100) || 'Discovery agent';
  const plain = `atd_${crypto.randomBytes(24).toString('base64url')}`;
  const doc = await DiscoveryKey.create({ taskflowOrganizationId: orgOid, name, keyPrefix: plain.slice(0, 10), keyHash: hash(plain), createdBy: oid(userId) });
  logAudit({ userId, action: 'assets.discovery.key_created', resourceType: 'discovery_key', resourceId: String(doc._id), meta: { workspaceId: String(orgOid), name } });
  return { _id: String(doc._id), name, keyPrefix: doc.keyPrefix, key: plain };
}

export async function revokeKey(ws: Ws, id: string, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const r = await DiscoveryKey.updateOne({ _id: oid(id), taskflowOrganizationId: orgOid, revokedAt: { $exists: false } }, { $set: { revokedAt: new Date() } });
  if (!r.matchedCount) throw new ApiError(404, 'Key not found');
  logAudit({ userId, action: 'assets.discovery.key_revoked', resourceType: 'discovery_key', resourceId: id, meta: { workspaceId: String(orgOid) } });
  return { revoked: true };
}

// ── Reports ──────────────────────────────────────────────────────────────

async function candidatesFor(orgOid: mongoose.Types.ObjectId, r: DiscoveryReport) {
  const or: Record<string, unknown>[] = [];
  if (r.serial) or.push({ serialNumber: new RegExp(`^${escapeRegex(r.serial)}$`, 'i') });
  if (r.hostname) or.push({ hostname: new RegExp(`^${escapeRegex(r.hostname)}$`, 'i') });
  if (r.macs.length) or.push({ macAddresses: { $in: r.macs } });
  const rows = await Asset.find({ taskflowOrganizationId: orgOid, $or: or }).select('serialNumber hostname macAddresses').limit(20).lean();
  return rows.map((a) => ({ id: String(a._id), serialNumber: a.serialNumber, hostname: a.hostname, macAddresses: a.macAddresses }));
}

/** Updates configuration items with the same hostname, or made from this asset, where their type has OS or IP fields. */
async function updateMatchingCis(orgOid: mongoose.Types.ObjectId, assetId: mongoose.Types.ObjectId, r: DiscoveryReport) {
  const or: Record<string, unknown>[] = [{ assetId }];
  if (r.hostname) or.push({ hostname: r.hostname });
  const cis = await CmdbCi.find({ taskflowOrganizationId: orgOid, lifecycle: { $ne: 'retired' }, $or: or }).select('typeId attributes ciKey').limit(10);
  for (const ci of cis) {
    const type = await CmdbCiType.findById(ci.typeId).select('fields').lean();
    const keys = new Set((type?.fields ?? []).map((f) => f.key));
    const next: Record<string, unknown> = {};
    if (keys.has('os') && r.os) next.os = r.os;
    if (keys.has('ip') && r.ips[0]) next.ip = r.ips[0];
    if (keys.has('cpu') && r.cpu !== undefined) next.cpu = r.cpu;
    if (keys.has('ramGb') && r.ramGb !== undefined) next.ramGb = r.ramGb;
    const changed = Object.entries(next).filter(([k, v]) => (ci.attributes ?? {})[k] !== v);
    if (!changed.length) continue;
    ci.attributes = { ...(ci.attributes ?? {}), ...next };
    ci.markModified('attributes');
    await ci.save();
    await recordCiEvent(orgOid, ci._id as mongoose.Types.ObjectId, {
      kind: 'discovery',
      summary: `Discovery updated ${changed.map(([k]) => k).join(', ')}`,
      changes: changed.map(([field, to]) => ({ field: `attributes.${field}`, to })),
    });
  }
}

/**
 * One device report from an agent or an API feed. It updates the one asset it matches, and never makes an asset:
 * a device nobody recorded, or one that matches two assets, goes to the review queue.
 */
export async function ingestReport(keyHeader: unknown, body: unknown) {
  const plain = String(keyHeader ?? '').trim();
  if (!plain) throw new ApiError(401, 'Send the discovery key in the X-Discovery-Key header');
  const key = await DiscoveryKey.findOne({ keyHash: hash(plain), revokedAt: { $exists: false } });
  if (!key) throw new ApiError(401, 'Unknown or revoked discovery key');
  const orgOid = key.taskflowOrganizationId;
  const reports = Array.isArray(body) ? body : [body];
  if (reports.length > 200) throw new ApiError(400, 'Send at most 200 devices in one request');
  key.lastUsedAt = new Date();
  await key.save();

  const results: Array<Record<string, unknown>> = [];
  for (const raw of reports) {
    let r: DiscoveryReport;
    try {
      r = normaliseReport((raw ?? {}) as Record<string, unknown>);
    } catch (err) {
      results.push({ result: 'rejected', error: (err as Error).message });
      continue;
    }
    const decision = decideMatch(r, await candidatesFor(orgOid, r));
    if (decision.action === 'update') {
      const asset = await Asset.findById(decision.id);
      if (!asset) continue;
      const before = { os: asset.discovered?.os, ip: asset.ipAddress };
      asset.discovered = { os: r.os, cpu: r.cpu, ramGb: r.ramGb, ips: r.ips, software: r.software, lastSeenAt: r.lastSeenAt, source: key.name };
      if (r.ips[0]) asset.ipAddress = r.ips[0];
      if (r.hostname && !asset.hostname) asset.hostname = r.hostname;
      if (r.serial && !asset.serialNumber) asset.serialNumber = r.serial;
      if (r.macs.length) asset.macAddresses = [...new Set([...(asset.macAddresses ?? []), ...r.macs])];
      if (!asset.manufacturer && r.manufacturer) asset.manufacturer = r.manufacturer;
      if (!asset.deviceModel && r.model) asset.deviceModel = r.model;
      await asset.save();
      await updateMatchingCis(orgOid, asset._id as mongoose.Types.ObjectId, r);
      // A device that was waiting in the queue under this key is settled now.
      await DiscoveryItem.updateMany({ taskflowOrganizationId: orgOid, matchKey: matchKeyOf(r), status: 'open', kind: 'unknown' }, { $set: { status: 'accepted', resolution: `Matched ${asset.assetTag}`, resolvedAt: new Date(), assetId: asset._id } });
      results.push({ result: 'updated', assetId: String(asset._id), assetTag: asset.assetTag, matchedOn: decision.matchedOn, changed: before.os !== r.os || (r.ips[0] && before.ip !== r.ips[0]) ? true : false });
      continue;
    }
    const matchKey = matchKeyOf(r);
    const candidates = decision.action === 'conflict' ? decision.candidates.map((c) => ({ assetId: new mongoose.Types.ObjectId(c.id), matchedOn: c.matchedOn })) : [];
    const item = await DiscoveryItem.findOneAndUpdate(
      { taskflowOrganizationId: orgOid, matchKey, status: 'open' },
      {
        $set: { kind: decision.action, report: { ...r, lastSeenAt: r.lastSeenAt.toISOString() }, candidates, lastSeenAt: r.lastSeenAt },
        $inc: { seenCount: 1 },
        $setOnInsert: { taskflowOrganizationId: orgOid, matchKey, status: 'open', firstSeenAt: new Date() },
      },
      { upsert: true, new: true }
    ).catch(async (err) => {
      // Two reports of one new device at once: the second one updates the first's entry.
      if ((err as { code?: number }).code !== 11000) throw err;
      return DiscoveryItem.findOne({ taskflowOrganizationId: orgOid, matchKey, status: 'open' });
    });
    results.push({ result: decision.action === 'conflict' ? 'conflict' : 'queued', queueId: item ? String(item._id) : null });
  }
  return { results };
}

// ── Review queue and stale devices ───────────────────────────────────────

export async function listQueue(ws: Ws, status = 'open') {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  return DiscoveryItem.find({ taskflowOrganizationId: orgOid, status })
    .populate('candidates.assetId', 'assetTag name serialNumber hostname')
    .sort({ lastSeenAt: -1 })
    .limit(500)
    .lean();
}

/** Accept a queued device: link it to an asset, or add it to the inventory as a new asset. */
export async function acceptItem(ws: Ws, id: string, input: { assetId?: unknown; category?: unknown; name?: unknown }, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const item = await DiscoveryItem.findOne({ _id: oid(id), taskflowOrganizationId: orgOid, status: 'open' });
  if (!item) throw new ApiError(404, 'Queue entry not found or already settled');
  const r = item.report as unknown as DiscoveryReport & { lastSeenAt: string };
  const discovered = { os: r.os, cpu: r.cpu, ramGb: r.ramGb, ips: r.ips, software: r.software, lastSeenAt: new Date(r.lastSeenAt ?? Date.now()), source: 'review queue' };
  let asset;
  if (input.assetId) {
    asset = await Asset.findOne({ _id: oid(input.assetId), taskflowOrganizationId: orgOid });
    if (!asset) throw new ApiError(400, 'That asset is not in this workspace');
    if (r.serial && asset.serialNumber && asset.serialNumber.toLowerCase() !== r.serial.toLowerCase()) {
      throw new ApiError(409, `${asset.assetTag} has serial ${asset.serialNumber}, and this device reports ${r.serial}`);
    }
    asset.serialNumber ??= r.serial;
    asset.hostname ??= r.hostname;
  } else {
    const category = (await checkPickValue(orgOid, ASSET_CATEGORY_LIST, input.category ?? 'other')) ?? 'other';
    asset = new Asset({
      taskflowOrganizationId: orgOid,
      assetTag: await nextAssetTag(orgOid),
      name: String(input.name ?? '').trim() || r.name || r.hostname || r.serial || 'Discovered device',
      category,
      status: 'in_stock',
      serialNumber: r.serial,
      hostname: r.hostname,
      manufacturer: r.manufacturer,
      deviceModel: r.model,
    });
  }
  asset.discovered = discovered;
  if (r.ips?.[0]) asset.ipAddress = r.ips[0];
  if (r.macs?.length) asset.macAddresses = [...new Set([...(asset.macAddresses ?? []), ...r.macs])];
  await asset.save();
  item.status = 'accepted';
  item.assetId = asset._id as mongoose.Types.ObjectId;
  item.resolvedBy = oid(userId);
  item.resolvedAt = new Date();
  item.resolution = input.assetId ? `Linked to ${asset.assetTag}` : `Added as ${asset.assetTag}`;
  await item.save();
  logAudit({ userId, action: 'assets.discovery.accepted', resourceType: 'asset', resourceId: String(asset._id), meta: { workspaceId: String(orgOid), queueId: id, resolution: item.resolution } });
  return { asset: asset.toObject(), resolution: item.resolution };
}

export async function dismissItem(ws: Ws, id: string, noteRaw: unknown, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const r = await DiscoveryItem.updateOne(
    { _id: oid(id), taskflowOrganizationId: orgOid, status: 'open' },
    { $set: { status: 'dismissed', resolvedBy: oid(userId), resolvedAt: new Date(), resolution: String(noteRaw ?? '').trim().slice(0, 500) || 'Dismissed' } }
  );
  if (!r.matchedCount) throw new ApiError(404, 'Queue entry not found or already settled');
  return { dismissed: true };
}

export async function getSettings(ws: Ws) {
  const s = await DiscoverySettings.findOne({ taskflowOrganizationId: toOrgOid(requireWorkspaceId(ws)) }).lean();
  return { staleDays: s?.staleDays ?? 30 };
}

export async function updateSettings(ws: Ws, input: { staleDays?: unknown }) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const n = Number(input.staleDays);
  if (!Number.isInteger(n) || n < 1 || n > 365) throw new ApiError(400, 'Days before a device counts as stale must be a whole number from 1 to 365');
  await DiscoverySettings.updateOne({ taskflowOrganizationId: orgOid }, { $set: { staleDays: n }, $setOnInsert: { taskflowOrganizationId: orgOid } }, { upsert: true });
  return getSettings(ws);
}

/** Devices that reported before but not within the stale window, still in use. */
export async function staleAssets(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const { staleDays } = await getSettings(ws);
  const before = new Date(Date.now() - staleDays * 24 * 60 * 60 * 1000);
  const rows = await Asset.find({ taskflowOrganizationId: orgOid, status: { $nin: ['retired', 'disposed'] }, 'discovered.lastSeenAt': { $lt: before } })
    .select('assetTag name category hostname discovered.lastSeenAt assignedUserId')
    .populate('assignedUserId', 'name')
    .sort({ 'discovered.lastSeenAt': 1 })
    .limit(500)
    .lean();
  return { staleDays, assets: rows };
}

/** Installed copies of each licensed product against its seats, from what discovery reported. */
export async function licenseCompliance(ws: Ws) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const licenses = await AssetLicense.find({ taskflowOrganizationId: orgOid, softwareMatch: { $exists: true, $ne: '' } }).select('name seatsTotal seatsUsed softwareMatch status').lean();
  const out = [];
  for (const l of licenses) {
    const re = new RegExp(escapeRegex(String(l.softwareMatch)), 'i');
    const devices = await Asset.find({ taskflowOrganizationId: orgOid, status: { $nin: ['retired', 'disposed'] }, 'discovered.software.name': re }).select('assetTag name discovered.software').limit(5000).lean();
    const installed = installedCount(l.softwareMatch, devices.map((d) => ({ software: d.discovered?.software ?? [] })));
    out.push({ _id: String(l._id), name: l.name, softwareMatch: l.softwareMatch, seatsTotal: l.seatsTotal, seatsUsed: l.seatsUsed, installed, over: Math.max(0, installed - (l.seatsTotal ?? 0)) });
  }
  return out;
}

// ── CSV import ───────────────────────────────────────────────────────────

const MAX_ROWS = 2000;

function readCsv(text: unknown): { headers: string[]; rows: Array<Record<string, string>> } {
  const src = String(text ?? '');
  if (!src.trim()) throw new ApiError(400, 'The CSV is empty');
  let records: string[][];
  try {
    records = parse(src, { relax_column_count: true, skip_empty_lines: true, trim: true, bom: true }) as string[][];
  } catch (err) {
    throw new ApiError(400, `The CSV could not be read: ${(err as Error).message}`);
  }
  const [headers, ...body] = records;
  if (!headers?.length) throw new ApiError(400, 'The CSV needs a header row');
  if (body.length > MAX_ROWS) throw new ApiError(400, `Import at most ${MAX_ROWS} rows at a time`);
  return { headers, rows: body.map((r) => Object.fromEntries(headers.map((h, i) => [h, r[i] ?? '']))) };
}

/** The header row to start a CSV from, for assets or for one item type. */
export async function importTemplate(ws: Ws, target: string, typeKey?: string) {
  if (target !== 'ci') return ASSET_IMPORT_FIELDS.map((f) => f.label).join(',') + '\n';
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  await ensureStarterTypes(orgOid);
  const type = await CmdbCiType.findOne({ taskflowOrganizationId: orgOid, key: typeKey }).lean();
  if (!type) throw new ApiError(400, 'Pick an item type');
  return ['Key', 'Name', 'Lifecycle', 'Environment', 'Hostname', ...type.fields.filter((f) => f.type !== 'secret_ref').map((f) => f.label)].join(',') + '\n';
}

type RowPlan = { row: number; action: 'create' | 'update' | 'skip'; values: Record<string, unknown>; errors: string[]; matchedId?: string; matchedOn?: string; label: string };

async function planAssets(orgOid: mongoose.Types.ObjectId, rows: Array<Record<string, string>>, mapping: Record<string, string>, updateIfExists: boolean): Promise<RowPlan[]> {
  const plans: RowPlan[] = [];
  const seen = new Map<string, number>();
  const members = new Set((await OrganizationMember.find({ organization: orgOid, status: 'active' }).select('user').lean()).map((m) => String(m.user)));
  const categories = await pickListOptions(orgOid, ASSET_CATEGORY_LIST);
  for (const [i, raw] of rows.entries()) {
    const mapped: Record<string, string> = {};
    for (const [h, k] of Object.entries(mapping)) if (raw[h] !== undefined) mapped[k] = raw[h];
    const { values, errors } = cleanAssetRow(mapped, categories);
    if (values.assignedEmail) {
      const u = await User.findOne({ email: values.assignedEmail }).select('_id').lean();
      if (!u || !members.has(String(u._id))) errors.push(`${values.assignedEmail} is not a member of this workspace`);
      else values.assignedUserId = u._id;
      delete values.assignedEmail;
    }
    // Rows in one file must not describe the same device twice.
    const dupKey = values.serialNumber ? `s:${String(values.serialNumber).toLowerCase()}` : values.assetTag ? `t:${values.assetTag}` : values.hostname ? `h:${values.hostname}` : '';
    if (dupKey && seen.has(dupKey)) errors.push(`Same device as row ${seen.get(dupKey)}`);
    if (dupKey) seen.set(dupKey, i + 2);
    let existing: { _id: unknown; assetTag: string } | null = null;
    let on = '';
    if (values.assetTag) { existing = await Asset.findOne({ taskflowOrganizationId: orgOid, assetTag: values.assetTag }).select('assetTag').lean(); on = 'asset tag'; }
    if (!existing && values.serialNumber) { existing = await Asset.findOne({ taskflowOrganizationId: orgOid, serialNumber: new RegExp(`^${escapeRegex(String(values.serialNumber))}$`, 'i') }).select('assetTag').lean(); on = 'serial'; }
    if (!existing && values.hostname) { existing = await Asset.findOne({ taskflowOrganizationId: orgOid, hostname: values.hostname }).select('assetTag').lean(); on = 'hostname'; }
    if (existing && !updateIfExists) errors.push(`Already in the inventory as ${existing.assetTag} (by ${on}); turn on update to change it`);
    plans.push({
      row: i + 2,
      action: errors.length ? 'skip' : existing ? 'update' : 'create',
      values,
      errors,
      matchedId: existing ? String(existing._id) : undefined,
      matchedOn: existing ? on : undefined,
      label: String(values.name ?? values.assetTag ?? values.serialNumber ?? `row ${i + 2}`),
    });
  }
  return plans;
}

async function planCis(ws: Ws, orgOid: mongoose.Types.ObjectId, typeKey: string, rows: Array<Record<string, string>>, mapping: Record<string, string>, updateIfExists: boolean): Promise<RowPlan[]> {
  const type = await CmdbCiType.findOne({ taskflowOrganizationId: orgOid, key: typeKey }).lean();
  if (!type) throw new ApiError(400, 'Pick an item type to import');
  const plans: RowPlan[] = [];
  for (const [i, raw] of rows.entries()) {
    const errors: string[] = [];
    const values: Record<string, unknown> = { typeId: String(type._id), attributes: {} };
    for (const [h, k] of Object.entries(mapping)) {
      const v = String(raw[h] ?? '').trim();
      if (!v) continue;
      if (['ciKey', 'name', 'lifecycle', 'environment', 'hostname'].includes(k)) values[k] = k === 'hostname' ? v.toLowerCase() : v;
      else (values.attributes as Record<string, unknown>)[k] = v;
    }
    if (!values.name) errors.push('Name is required');
    let existing: { _id: unknown; ciKey: string } | null = null;
    let on = '';
    if (values.ciKey) { existing = await CmdbCi.findOne({ taskflowOrganizationId: orgOid, ciKey: values.ciKey }).select('ciKey').lean(); on = 'key'; if (!existing) errors.push(`No item ${values.ciKey}`); }
    if (!existing && values.hostname) { existing = await CmdbCi.findOne({ taskflowOrganizationId: orgOid, typeKey, hostname: values.hostname }).select('ciKey').lean(); on = 'hostname'; }
    if (existing && !updateIfExists) errors.push(`Already recorded as ${existing.ciKey} (by ${on}); turn on update to change it`);
    plans.push({ row: i + 2, action: errors.length ? 'skip' : existing ? 'update' : 'create', values, errors, matchedId: existing ? String(existing._id) : undefined, matchedOn: existing ? on : undefined, label: String(values.name ?? `row ${i + 2}`) });
  }
  return plans;
}

async function plan(ws: Ws, input: Record<string, unknown>) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  await ensureStarterTypes(orgOid);
  const target = input.target === 'ci' ? 'ci' : 'asset';
  const { headers, rows } = readCsv(input.csv);
  const explicit = (input.mapping && typeof input.mapping === 'object' ? input.mapping : {}) as Record<string, string>;
  const updateIfExists = input.updateIfExists === true || input.updateIfExists === 'true';
  if (target === 'asset') {
    const mapping = mapHeaders(headers, ASSET_IMPORT_FIELDS, explicit);
    return { target, headers, mapping, fields: ASSET_IMPORT_FIELDS.map(({ key, label }) => ({ key, label })), plans: await planAssets(orgOid, rows, mapping, updateIfExists) };
  }
  const type = await CmdbCiType.findOne({ taskflowOrganizationId: orgOid, key: String(input.typeKey ?? '') }).lean();
  if (!type) throw new ApiError(400, 'Pick an item type to import');
  const fields = [
    { key: 'ciKey', label: 'Key' }, { key: 'name', label: 'Name' }, { key: 'lifecycle', label: 'Lifecycle' }, { key: 'environment', label: 'Environment' }, { key: 'hostname', label: 'Hostname' },
    ...type.fields.filter((f) => f.type !== 'secret_ref').map((f) => ({ key: f.key, label: f.label })),
  ];
  const mapping = mapHeaders(headers, fields, explicit);
  return { target, headers, mapping, fields, plans: await planCis(ws, orgOid, type.key, rows, mapping, updateIfExists) };
}

/** What an import would do, row by row, without changing anything. */
export async function previewImport(ws: Ws, input: Record<string, unknown>) {
  const p = await plan(ws, input);
  const count = (a: string) => p.plans.filter((x) => x.action === a).length;
  return { ...p, summary: { rows: p.plans.length, create: count('create'), update: count('update'), skip: count('skip') } };
}

/** Runs the import: valid rows are made or updated, rows with problems are skipped and listed. */
export async function commitImport(ws: Ws, input: Record<string, unknown>, userId: string) {
  const orgOid = toOrgOid(requireWorkspaceId(ws));
  const p = await plan(ws, input);
  let created = 0;
  let updated = 0;
  const failed: Array<{ row: number; error: string }> = p.plans.filter((x) => x.action === 'skip').map((x) => ({ row: x.row, error: x.errors.join('; ') }));
  for (const row of p.plans) {
    if (row.action === 'skip') continue;
    try {
      if (p.target === 'asset') {
        const v = row.values;
        if (row.action === 'update') {
          await Asset.updateOne({ _id: row.matchedId, taskflowOrganizationId: orgOid }, { $set: v });
          updated++;
        } else {
          await Asset.create({ taskflowOrganizationId: orgOid, assetTag: v.assetTag ? String(v.assetTag) : await nextAssetTag(orgOid), category: 'other', status: v.assignedUserId ? 'assigned' : 'in_stock', ...v, name: String(v.name ?? v.assetTag) });
          created++;
        }
      } else if (row.action === 'update') {
        const { ciKey: _k, typeId: _t, ...rest } = row.values;
        await updateCi(ws, String(row.matchedId), rest, userId);
        updated++;
      } else {
        const { ciKey: _k, ...rest } = row.values;
        await createCi(ws, rest, userId);
        created++;
      }
    } catch (err) {
      failed.push({ row: row.row, error: (err as Error).message });
    }
  }
  logAudit({ userId, action: 'assets.import', resourceType: p.target, resourceId: String(orgOid), meta: { workspaceId: String(orgOid), created, updated, failed: failed.length } });
  return { created, updated, failed: failed.sort((a, b) => a.row - b.row) };
}
