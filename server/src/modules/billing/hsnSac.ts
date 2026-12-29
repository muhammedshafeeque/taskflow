/**
 * HSN and SAC codes for GST invoices (AUT-266): search by code or words on tax rules and invoice lines, and a warning
 * (never a block) when a code isn't in the list. Shown only to companies in India.
 *
 * The list comes from the official GST portal's HSN/SAC Excel file ("Search HSN Code" page). The portal can't be
 * reached from the build environment, so nothing is shipped: a platform administrator downloads the file and loads it
 * on Core → Standard lists. Loading again adds new codes and updates descriptions; codes are never deleted, because
 * old invoices use them. The tax rate is never filled in from a code: rates depend on conditions, so the person picks
 * the tax rule.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { isPlatformAdmin } from '../auth/grantGuard';
import type { Actor } from '../core/referenceData/registry';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';

export type HsnSacType = 'goods' | 'services';

const codeSchema = new Schema(
  {
    code: { type: String, required: true, unique: true },
    description: { type: String, required: true },
    type: { type: String, enum: ['goods', 'services'], required: true },
    /** The nearest shorter code in the list (2, 4 or 6 digits), for showing where a code sits. */
    parent: { type: String },
    dataVersion: { type: String },
  },
  { timestamps: true }
);
codeSchema.index({ type: 1, code: 1 });
export const HsnSacCode = mongoose.model('HsnSacCode', codeSchema);

const loadSchema = new Schema({ _id: { type: String }, fileName: String, version: String, rows: Number, loadedAt: Date, loadedBy: String }, { versionKey: false });
export const HsnSacLoad = mongoose.model('HsnSacLoad', loadSchema);

const clean = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim();
/** Codes are digits only; Excel may give them as numbers or with spaces. */
export const cleanCode = (s: unknown) => String(s ?? '').replace(/[^0-9]/g, '');
const typeOf = (code: string, sheet = ''): HsnSacType => (code.startsWith('99') || /sac/i.test(sheet) ? 'services' : 'goods');

/** Is the workspace's company in India? The search and warnings are only for GST. */
export async function hsnSacEnabled(orgId: unknown): Promise<boolean> {
  if (!orgId || !mongoose.isValidObjectId(String(orgId))) return false;
  const s = await CoreCompanySettings.findOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(String(orgId)) }).select('countryCode country').lean();
  return s?.countryCode === 'IN' || (!s?.countryCode && /^india$/i.test(String(s?.country ?? '')));
}

export interface HsnSacRow {
  code: string;
  description: string;
  type: HsnSacType;
}

/** Rows from the GST portal's Excel (sheets with an HSN or SAC code column and a description column), or a CSV. */
export async function readHsnSacFile(buffer: Buffer, fileName: string): Promise<HsnSacRow[]> {
  const rows: HsnSacRow[] = [];
  const take = (code: unknown, desc: unknown, sheet: string) => {
    const c = cleanCode(code);
    const d = clean(desc);
    if (c.length < 2 || c.length > 8 || !d) return;
    rows.push({ code: c, description: d.slice(0, 1000), type: typeOf(c, sheet) });
  };
  if (/\.csv$/i.test(fileName)) {
    const { parse } = await import('csv-parse/sync');
    const records = parse(buffer.toString('utf8'), { columns: (h: string[]) => h.map((x) => x.trim().toLowerCase()), skip_empty_lines: true, bom: true, relax_column_count: true }) as Record<string, string>[];
    for (const r of records) {
      const codeKey = Object.keys(r).find((k) => /hsn|sac|code/.test(k));
      const descKey = Object.keys(r).find((k) => /desc/.test(k));
      if (codeKey && descKey) take(r[codeKey], r[descKey], codeKey);
    }
  } else {
    const ExcelJS = await import('exceljs');
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    } catch {
      throw new ApiError(400, 'The file could not be read as an Excel workbook');
    }
    wb.eachSheet((sheet) => {
      let codeCol = 0;
      let descCol = 0;
      sheet.eachRow((row, n) => {
        const cells = (row.values as unknown[]).map((v) => (v && typeof v === 'object' && 'text' in (v as object) ? (v as { text: unknown }).text : v));
        if (!codeCol) {
          cells.forEach((v, i) => {
            const h = clean(v).toLowerCase();
            if (!codeCol && /(hsn|sac)/.test(h) && /(cd|code)/.test(h)) codeCol = i;
            if (!descCol && /desc/.test(h)) descCol = i;
          });
          if (n > 5 && !codeCol) return;
          return;
        }
        take(cells[codeCol], cells[descCol], sheet.name);
      });
    });
  }
  if (!rows.length) throw new ApiError(400, 'No HSN or SAC codes found. Load the HSN/SAC Excel file from the GST portal, or a CSV with code and description columns.');
  return rows;
}

/** Load the file (platform administrators). New codes are added, descriptions updated, nothing removed. */
export async function loadHsnSacFile(buffer: Buffer, fileName: string, version: string, actor: Actor) {
  if (!isPlatformAdmin({ id: actor.id, role: actor.role, permissions: actor.permissions })) throw new ApiError(403, 'The HSN and SAC list is shared by the whole server, so only a platform administrator can load it');
  const rows = await readHsnSacFile(buffer, fileName);
  const byCode = new Map(rows.map((r) => [r.code, r]));
  const codes = new Set(byCode.keys());
  const parentOf = (code: string) => {
    for (let len = code.length - 2; len >= 2; len -= 2) if (codes.has(code.slice(0, len))) return code.slice(0, len);
    return undefined;
  };
  const before = new Map((await HsnSacCode.find({}).select('code description').lean()).map((d) => [d.code, d.description]));
  let added = 0;
  let updated = 0;
  const ops: mongoose.AnyBulkWriteOperation[] = [];
  for (const r of byCode.values()) {
    const old = before.get(r.code);
    if (old === undefined) added++;
    else if (old !== r.description) updated++;
    else continue;
    ops.push({ updateOne: { filter: { code: r.code }, update: { $set: { description: r.description, type: r.type, parent: parentOf(r.code), dataVersion: version } }, upsert: true } });
    if (ops.length >= 1000) await HsnSacCode.bulkWrite(ops.splice(0) as never, { ordered: false });
  }
  if (ops.length) await HsnSacCode.bulkWrite(ops as never, { ordered: false });
  await HsnSacLoad.updateOne({ _id: 'gst' }, { $set: { fileName: fileName.slice(0, 200), version: version.slice(0, 40), rows: byCode.size, loadedAt: new Date(), loadedBy: actor.id } }, { upsert: true });
  logAudit({ userId: actor.id || undefined, action: 'core.reference_data.hsn_sac', resourceType: 'reference_data', resourceId: 'hsnSac', meta: { fileName, version, rows: byCode.size, added, updated } });
  return { rows: byCode.size, added, updated, services: rows.filter((r) => r.type === 'services').length };
}

/** What is loaded, for Standard lists and the Data sources page. */
export async function hsnSacStatus() {
  const [load, count] = await Promise.all([HsnSacLoad.findById('gst').lean(), HsnSacCode.estimatedDocumentCount()]);
  return { codes: count, loadedAt: load?.loadedAt ?? null, fileName: load?.fileName ?? null, version: load?.version ?? null };
}

/** Search by code (its first digits) or by words in the description. Service codes come first. */
export async function searchHsnSac(q: unknown, type?: unknown, limit = 20) {
  const text = clean(q).slice(0, 80);
  if (!text) return [];
  const digits = cleanCode(text);
  const filter: Record<string, unknown> = {};
  if (type === 'goods' || type === 'services') filter.type = type;
  if (digits && digits.length === text.replace(/\s/g, '').length) filter.code = new RegExp(`^${digits}`);
  else {
    const terms = text.toLowerCase().split(/\s+/).filter((w) => w.length > 1).slice(0, 6);
    if (!terms.length) return [];
    filter.$and = terms.map((w) => ({ description: new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i') }));
  }
  const rows = await HsnSacCode.find(filter).select('code description type parent').limit(500).lean();
  return rows
    .sort((a, b) => (a.type === b.type ? 0 : a.type === 'services' ? -1 : 1) || a.code.length - b.code.length || a.code.localeCompare(b.code))
    .slice(0, limit)
    .map((r) => ({ code: r.code, description: r.description, type: r.type as HsnSacType, parent: r.parent ?? null }));
}

/**
 * Is a code in the list? `known: null` when there is nothing to check against (no list loaded, or not India), so no
 * warning is shown. A code that isn't in the list can still be saved.
 */
export async function checkHsnSac(orgId: unknown, code: unknown): Promise<{ known: boolean | null; code: string; description?: string; warning?: string }> {
  const c = cleanCode(code);
  if (!c) return { known: null, code: c };
  if (!(await hsnSacEnabled(orgId)) || !(await HsnSacCode.exists({}))) return { known: null, code: c };
  const hit = await HsnSacCode.findOne({ code: c }).select('description').lean();
  if (hit) return { known: true, code: c, description: hit.description };
  return { known: false, code: c, warning: `${c} is not in the HSN and SAC list. Check it before filing the GST return; it can still be saved.` };
}

/** Credit for the loaded list, for the Data sources page. */
export async function hsnSacCredits() {
  const load = await HsnSacLoad.findById('gst').lean();
  if (!load) return [];
  return [
    {
      id: 'hsnSac',
      name: 'HSN and SAC codes',
      description: 'Codes for goods (HSN) and services (SAC) on GST tax rules and invoice lines, for companies in India.',
      scope: 'server' as const,
      fileVersion: load.version ?? '',
      fileRows: load.rows ?? 0,
      takenOn: load.loadedAt ? new Date(load.loadedAt).toISOString().slice(0, 10) : '',
      source: { name: 'GST portal, Government of India', url: 'https://www.gst.gov.in/', version: load.version ?? '', licence: 'Government of India publication; terms of reuse to be confirmed' },
      credit: 'HSN and SAC codes from the HSN/SAC list published on the GST portal, Government of India.',
      notes: `Loaded from ${load.fileName ?? 'a file'} by a platform administrator. Tax rates are not taken from it.`,
      large: false,
    },
  ];
}
