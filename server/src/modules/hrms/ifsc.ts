/**
 * Indian bank branch codes (AUT-270): an IFSC fills the bank and branch on employee bank details, and a code that isn't
 * known gets a warning (never a block, because new branches open between updates) on the form and before a salary
 * payment file is made.
 *
 * Two sources, both on this server, so no request leaves it during a lookup (the public IFSC service is never called,
 * because that would tell an outside service where employees bank):
 * - the code list Autrium ships (reference-data/ifsc.mjs): every IFSC and the bank's name;
 * - the release file IFSC.csv from github.com/razorpay/ifsc, which a platform administrator loads on Core → Standard
 *   lists when wanted: branch, city, state and NEFT, RTGS and IMPS support. Codes missing from a newer file are kept
 *   and marked retired.
 * The data set is public domain (taken from RBI and NPCI lists); the package's code is MIT.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { isPlatformAdmin } from '../auth/grantGuard';
import type { Actor } from '../core/referenceData/registry';
import file from '../core/referenceData/lists/ifsc.json';

const data = file as unknown as {
  version: string;
  published: string;
  codes: number;
  banks: Record<string, { n: string; s: string }>;
  names: Record<string, string>;
  sublets: Record<string, string>;
};

const branchSchema = new Schema(
  {
    ifsc: { type: String, required: true, unique: true },
    bank: String,
    branch: String,
    city: String,
    district: String,
    state: String,
    address: String,
    neft: Boolean,
    rtgs: Boolean,
    imps: Boolean,
    upi: Boolean,
    /** Set when a newer file no longer has the code. */
    retiredAt: Date,
    dataVersion: String,
  },
  { timestamps: true }
);
export const IfscBranch = mongoose.model('IfscBranch', branchSchema);
const loadSchema = new Schema({ _id: { type: String }, fileName: String, version: String, rows: Number, retired: Number, loadedAt: Date, loadedBy: String }, { versionKey: false });
export const IfscLoad = mongoose.model('IfscLoad', loadSchema);

/** The release file is older than this: remind an administrator to load a newer one. */
const STALE_DAYS = 92;

export const cleanIfsc = (s: unknown) => String(s ?? '').toUpperCase().replace(/\s/g, '');
export const IFSC_SHAPE = /^[A-Z]{4}0[A-Z0-9]{6}$/;

/** Branch parts by bank, from the shipped ranges ("1-40,52"), built on first use. */
let index: Map<string, { nums: Array<[number, number]>; strs: Set<string> }> | null = null;
function bankIndex() {
  if (index) return index;
  index = new Map();
  for (const [bank, v] of Object.entries(data.banks)) {
    const nums: Array<[number, number]> = v.n
      ? v.n.split(',').map((p) => {
          const [a, b] = p.split('-').map(Number);
          return [a, b ?? a] as [number, number];
        })
      : [];
    index.set(bank, { nums, strs: new Set(v.s ? v.s.split(',') : []) });
  }
  return index;
}

/** Is the code in the shipped list? Same rule as the package: numeric branch parts compare as numbers. */
export function ifscInList(code: string): boolean {
  if (!IFSC_SHAPE.test(code)) return false;
  const bank = bankIndex().get(code.slice(0, 4));
  if (!bank) return false;
  const branch = code.slice(5);
  if (/^\d+$/.test(branch)) {
    const n = Number(branch);
    let lo = 0;
    let hi = bank.nums.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const [a, b] = bank.nums[mid];
      if (n < a) hi = mid - 1;
      else if (n > b) lo = mid + 1;
      else return true;
    }
    return false;
  }
  return bank.strs.has(branch);
}

/** The bank's name: the bank a sub-member code belongs to, else the code's first four letters. */
export function ifscBankName(code: string): string | undefined {
  const owner = data.sublets[code] ?? code.slice(0, 4);
  return data.names[owner] ?? data.names[code.slice(0, 4)];
}

export type IfscLookup = {
  ifsc: string;
  /** null: nothing to check against, or not an IFSC. */
  known: boolean | null;
  retired?: boolean;
  bank?: string;
  branch?: string;
  city?: string;
  state?: string;
  neft?: boolean;
  rtgs?: boolean;
  imps?: boolean;
  warning?: string;
};

/** Look a code up in this server's lists only. */
export async function lookupIfsc(raw: unknown): Promise<IfscLookup> {
  const ifsc = cleanIfsc(raw);
  if (!IFSC_SHAPE.test(ifsc)) return { ifsc, known: null };
  const row = mongoose.connection.readyState === 1 ? await IfscBranch.findOne({ ifsc }).lean() : null;
  if (row && !row.retiredAt) {
    return { ifsc, known: true, bank: row.bank ?? ifscBankName(ifsc), branch: row.branch ?? undefined, city: row.city ?? undefined, state: row.state ?? undefined, neft: row.neft ?? undefined, rtgs: row.rtgs ?? undefined, imps: row.imps ?? undefined };
  }
  if (row?.retiredAt) {
    return { ifsc, known: false, retired: true, bank: row.bank ?? ifscBankName(ifsc), branch: row.branch ?? undefined, warning: `${ifsc} is no longer in the bank branch list (the branch may have closed or merged). Check it with the employee before paying.` };
  }
  if (ifscInList(ifsc)) return { ifsc, known: true, bank: ifscBankName(ifsc) };
  return { ifsc, known: false, bank: ifscBankName(ifsc), warning: `${ifsc} is not in the bank branch list. Check it with the employee; it can still be saved, as new branches open between updates.` };
}

/** Rows from the release file IFSC.csv (BANK, IFSC, BRANCH, CITY, DISTRICT, STATE, ADDRESS, NEFT, RTGS, IMPS, UPI …). */
export async function readIfscFile(buffer: Buffer) {
  const { parse } = await import('csv-parse/sync');
  let records: Record<string, string>[];
  try {
    records = parse(buffer.toString('utf8'), { columns: (h: string[]) => h.map((x) => x.trim().toUpperCase()), skip_empty_lines: true, bom: true, relax_column_count: true, relax_quotes: true }) as Record<string, string>[];
  } catch {
    throw new ApiError(400, 'The file could not be read as a CSV');
  }
  const yes = (v: unknown) => /^(true|1|yes|y)$/i.test(String(v ?? '').trim());
  const text = (v: unknown, n = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n) || undefined;
  const rows = [];
  for (const r of records) {
    const ifsc = cleanIfsc(r.IFSC);
    if (!IFSC_SHAPE.test(ifsc)) continue;
    rows.push({ ifsc, bank: text(r.BANK, 120), branch: text(r.BRANCH, 160), city: text(r.CITY ?? r.CENTRE, 100), district: text(r.DISTRICT, 100), state: text(r.STATE, 60), address: text(r.ADDRESS, 300), neft: yes(r.NEFT), rtgs: yes(r.RTGS), imps: yes(r.IMPS), upi: yes(r.UPI) });
  }
  if (!rows.length) throw new ApiError(400, 'No IFSC rows found. Load IFSC.csv from the release page of github.com/razorpay/ifsc.');
  return rows;
}

/** Load the release file (platform administrators). Codes not in it are kept and marked retired. */
export async function loadIfscFile(buffer: Buffer, fileName: string, version: string, actor: Actor) {
  if (!isPlatformAdmin({ id: actor.id, role: actor.role, permissions: actor.permissions })) throw new ApiError(403, 'The bank branch list is shared by the whole server, so only a platform administrator can load it');
  const rows = await readIfscFile(buffer);
  const seen = new Set<string>();
  const ops: mongoose.AnyBulkWriteOperation[] = [];
  for (const r of rows) {
    if (seen.has(r.ifsc)) continue;
    seen.add(r.ifsc);
    ops.push({ updateOne: { filter: { ifsc: r.ifsc }, update: { $set: { ...r, dataVersion: version }, $unset: { retiredAt: 1 } }, upsert: true } });
    if (ops.length >= 2000) await IfscBranch.bulkWrite(ops.splice(0) as never, { ordered: false });
  }
  if (ops.length) await IfscBranch.bulkWrite(ops as never, { ordered: false });
  const old = await IfscBranch.find({ retiredAt: { $exists: false } }).select('ifsc').lean();
  const gone = old.map((o) => o.ifsc).filter((c) => !seen.has(c));
  for (let i = 0; i < gone.length; i += 2000) await IfscBranch.updateMany({ ifsc: { $in: gone.slice(i, i + 2000) } }, { $set: { retiredAt: new Date() } });
  await IfscLoad.updateOne({ _id: 'ifsc' }, { $set: { fileName: fileName.slice(0, 200), version: version.slice(0, 40), rows: seen.size, retired: gone.length, loadedAt: new Date(), loadedBy: actor.id } }, { upsert: true });
  logAudit({ userId: actor.id || undefined, action: 'core.reference_data.ifsc', resourceType: 'reference_data', resourceId: 'ifsc', meta: { fileName, version, rows: seen.size, retired: gone.length } });
  return { rows: seen.size, retired: gone.length };
}

/** What is loaded, with a reminder once the release file is over three months old. */
export async function ifscStatus(now = new Date()) {
  const [load, branches] = await Promise.all([IfscLoad.findById('ifsc').lean(), IfscBranch.estimatedDocumentCount()]);
  const loadedAt = load?.loadedAt ?? null;
  const stale = !!loadedAt && now.getTime() - new Date(loadedAt).getTime() > STALE_DAYS * 86_400_000;
  return {
    shipped: { version: data.version, published: data.published, codes: data.codes },
    branches,
    loadedAt,
    fileName: load?.fileName ?? null,
    version: load?.version ?? null,
    stale,
    reminder: stale ? 'The bank branch file is more than three months old. Load the latest IFSC.csv so new and closed branches are known.' : null,
  };
}

/** Credit for the loaded release file, for the Data sources page. */
export async function ifscCredits() {
  const load = await IfscLoad.findById('ifsc').lean();
  if (!load) return [];
  return [
    {
      id: 'ifscBranches',
      name: 'Indian bank branches (IFSC release file)',
      description: 'Branch, city and payment support for each IFSC, filled on employee bank details.',
      scope: 'server' as const,
      fileVersion: load.version ?? '',
      fileRows: load.rows ?? 0,
      takenOn: load.loadedAt ? new Date(load.loadedAt).toISOString().slice(0, 10) : '',
      source: { name: 'IFSC data set by Razorpay (from RBI and NPCI lists)', url: 'https://github.com/razorpay/ifsc', version: load.version ?? '', licence: 'Data: public domain' },
      credit: 'Indian bank branch details from the IFSC data set by Razorpay, taken from Reserve Bank of India and NPCI lists.',
      notes: `Loaded from ${load.fileName ?? 'a file'} by a platform administrator.`,
      large: false,
    },
  ];
}
