/**
 * Skills list (AUT-264): one set of skills with their other names, so "ReactJS" on a person matches "React" on a
 * resource request and in the quote simulator.
 *
 * - A standard list shared by the whole server: Autrium's starter list (lists/skills.json), plus ESCO or O*NET skills
 *   a platform administrator loads from the file they download (those sites can't be reached from the build).
 * - `canonicalSkill()` reads a skill through its other names. It is synchronous (planning code calls it in tight
 *   loops), so it uses an index kept in memory: the shipped list at once, refreshed from the database at start-up and
 *   after every load.
 * - People can still type any skill. Skills a workspace uses can be joined (every person and request updated).
 */
import mongoose, { Schema } from 'mongoose';
import { parse } from 'csv-parse/sync';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { isPlatformAdmin } from '../auth/grantGuard';
import { standardRowFields, type StandardRowFields } from '../core/referenceData/standardRow';
import { manifestOf, registerDataSet, syncStandardRows, type Actor } from '../core/referenceData/registry';
import skillsFile from '../core/referenceData/lists/skills.json';
import { ResourceProfile } from './models/resourceProfile.model';
import { ResourceDemand } from './models/resourceDemand.model';

type Oid = mongoose.Types.ObjectId;
export type SkillSource = 'autrium' | 'esco' | 'onet';

export interface IStandardSkill extends StandardRowFields {
  name: string;
  otherNames: string[];
  group?: string;
  source: SkillSource;
  sourceId?: string;
  active: boolean;
}

const skillSchema = new Schema<IStandardSkill>(
  {
    name: { type: String, required: true, trim: true },
    otherNames: { type: [String], default: [] },
    group: { type: String },
    source: { type: String, enum: ['autrium', 'esco', 'onet'], default: 'autrium' },
    sourceId: { type: String },
    active: { type: Boolean, default: true },
    ...standardRowFields,
  },
  { timestamps: true }
);
skillSchema.index({ name: 1 }, { unique: true, collation: { locale: 'en', strength: 2 } });
skillSchema.index({ otherNames: 1 });
export const StandardSkill = mongoose.model<IStandardSkill>('StandardSkill', skillSchema);

/** Where a loaded ESCO or O*NET file came from, and the credit its licence asks for. */
const skillFileSchema = new Schema(
  {
    _id: { type: String }, // "esco" or "onet"
    fileName: String,
    version: String,
    licence: String,
    credit: String,
    rows: Number,
    loadedAt: Date,
    loadedBy: String,
  },
  { versionKey: false }
);
export const SkillFileLoad = mongoose.model('SkillFileLoad', skillFileSchema);

// ── Reading a skill through its other names ───────────────────────────────

const keyOf = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
type Row = { name: string; group?: string; otherNames: string[] };
const SHIPPED = (skillsFile as unknown as { rows: Row[] }).rows;

let index = new Map<string, string>();
function build(rows: Array<{ name: string; otherNames?: string[] }>) {
  const next = new Map<string, string>();
  // Names win over other names, so a skill's own name is never read as another skill.
  for (const r of rows) next.set(keyOf(r.name), r.name);
  for (const r of rows) for (const o of r.otherNames ?? []) if (!next.has(keyOf(o))) next.set(keyOf(o), r.name);
  index = next;
}
build(SHIPPED);

/** Rebuild the index from the database (start-up, and after the list is loaded or a file is added). */
export async function refreshSkillIndex(): Promise<void> {
  const rows = await StandardSkill.find({ active: { $ne: false }, retired: { $ne: true } }).select('name otherNames').lean();
  build(rows.length ? rows : SHIPPED);
}

/** The standard name of a skill ("ReactJS" → "React"), or the text itself, trimmed, when the list doesn't know it. */
export function canonicalSkill(s: string): string {
  const t = String(s ?? '').trim();
  return index.get(keyOf(t)) ?? t;
}

// ── The shipped list as a standard list (AUT-256) ─────────────────────────

const R = TASK_FLOW_PERMISSIONS.TASKFLOW.RESOURCES;

registerDataSet({
  id: 'skills',
  name: 'Skills',
  description: 'Common software and business skills with the other names people type, so ReactJS and React are one skill when matching people to requests.',
  scope: 'server',
  permissions: [R.ALLOCATION.MANAGE, TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.SETTINGS.MANAGE],
  manifest: manifestOf('skills'),
  count: () => StandardSkill.countDocuments({}),
  async load(ctx) {
    const rows = SHIPPED.map((r) => ({ name: r.name, group: r.group, otherNames: r.otherNames, source: 'autrium' }));
    const result = await syncStandardRows(
      {
        model: StandardSkill,
        key: 'name',
        rows,
        standardFields: ['group', 'otherNames', 'source'],
        version: manifestOf('skills').version,
        insertDefaults: () => ({ active: true }),
      },
      ctx
    );
    if (!ctx.dryRun) await refreshSkillIndex();
    return result;
  },
});

// ── ESCO and O*NET files ──────────────────────────────────────────────────

const FILES = {
  esco: {
    licence: 'ESCO: free to reuse (European Commission reuse policy)',
    credit: 'This service uses the ESCO classification of the European Commission. Skills were loaded in part and other names joined with Autrium’s list.',
  },
  onet: {
    licence: 'O*NET: CC BY 4.0',
    credit: 'This product includes information from the O*NET Database (version as loaded) by the U.S. Department of Labor, Employment and Training Administration (USDOL/ETA), used under the CC BY 4.0 license. O*NET® is a trademark of USDOL/ETA. Autrium has modified the information: only software product names were loaded.',
  },
} as const;

interface FileRow {
  name: string;
  otherNames: string[];
  group?: string;
  sourceId?: string;
}

/** Read an ESCO skills CSV (skills_en.csv or a collection such as the digital skills one) or O*NET Technology Skills. */
export function readSkillFile(text: string): { source: 'esco' | 'onet'; rows: FileRow[] } {
  const firstLine = text.slice(0, text.indexOf('\n') >>> 0 || text.length);
  if (/preferredLabel/i.test(firstLine)) {
    const records = parse(text, { columns: true, skip_empty_lines: true, bom: true, relax_column_count: true, relax_quotes: true }) as Record<string, string>[];
    const rows: FileRow[] = [];
    for (const r of records) {
      const name = String(r.preferredLabel ?? '').trim();
      if (!name || (r.status && r.status !== 'released')) continue;
      rows.push({
        name: name.slice(0, 120),
        otherNames: String(r.altLabels ?? '').split(/\n|\|/).map((s) => s.trim()).filter(Boolean).slice(0, 30),
        group: r.skillType ? String(r.skillType) : undefined,
        sourceId: r.conceptUri ? String(r.conceptUri) : undefined,
      });
    }
    return { source: 'esco', rows };
  }
  if (/Commodity Title/i.test(firstLine) && /Example/i.test(firstLine)) {
    const records = parse(text, { columns: true, delimiter: '\t', skip_empty_lines: true, bom: true, relax_column_count: true, relax_quotes: true }) as Record<string, string>[];
    const byName = new Map<string, FileRow>();
    for (const r of records) {
      const name = String(r.Example ?? '').trim();
      if (!name || byName.has(keyOf(name))) continue;
      byName.set(keyOf(name), { name: name.slice(0, 120), otherNames: [], group: r['Commodity Title'] ? String(r['Commodity Title']) : undefined, sourceId: r['Commodity Code'] ? String(r['Commodity Code']) : undefined });
    }
    return { source: 'onet', rows: [...byName.values()] };
  }
  throw new ApiError(400, 'This is not an ESCO skills CSV (with a preferredLabel column) or the O*NET Technology Skills file');
}

/**
 * Add an ESCO or O*NET file's skills to the list (platform administrators). Skills already in the list keep their
 * name and other names; new other names are added to them. Loading the same file again changes nothing.
 */
export async function loadSkillFile(text: string, fileName: string, version: string, actor: Actor) {
  if (!isPlatformAdmin({ id: actor.id, role: actor.role, permissions: actor.permissions })) throw new ApiError(403, 'The skills list is shared by the whole server, so only a platform administrator can add a file to it');
  if (!text.trim()) throw new ApiError(400, 'The file is empty');
  const { source, rows } = readSkillFile(text);
  if (!rows.length) throw new ApiError(400, 'The file has no skills');
  const existing = await StandardSkill.find({}).select('name otherNames').lean();
  const byKey = new Map<string, { _id: unknown; name: string; otherNames: string[] }>();
  for (const e of existing) {
    byKey.set(keyOf(e.name), e);
    for (const o of e.otherNames ?? []) if (!byKey.has(keyOf(o))) byKey.set(keyOf(o), e);
  }
  let added = 0;
  let joined = 0;
  const ops: mongoose.AnyBulkWriteOperation[] = [];
  for (const r of rows) {
    const hit = byKey.get(keyOf(r.name));
    if (hit) {
      const fresh = r.otherNames.filter((o) => !byKey.has(keyOf(o)));
      if (fresh.length) {
        ops.push({ updateOne: { filter: { _id: hit._id }, update: { $addToSet: { otherNames: { $each: fresh } } } } });
        joined++;
        for (const o of fresh) byKey.set(keyOf(o), hit);
      }
      continue;
    }
    const otherNames = r.otherNames.filter((o) => !byKey.has(keyOf(o)));
    // Saved as the list's own rows (origin custom), so reloading the starter list never retires them.
    const doc = { name: r.name, otherNames, group: r.group, source, sourceId: r.sourceId, active: true, origin: 'custom', dataVersion: `${source}:${version}` };
    ops.push({ insertOne: { document: doc } });
    const ref = { _id: null, name: r.name, otherNames };
    byKey.set(keyOf(r.name), ref);
    for (const o of otherNames) byKey.set(keyOf(o), ref);
    added++;
    if (ops.length >= 500) await StandardSkill.bulkWrite(ops.splice(0) as never, { ordered: false });
  }
  if (ops.length) await StandardSkill.bulkWrite(ops as never, { ordered: false });
  const info = FILES[source];
  await SkillFileLoad.updateOne(
    { _id: source },
    { $set: { fileName: fileName.slice(0, 200), version: version.slice(0, 40), licence: info.licence, credit: info.credit, rows: rows.length, loadedAt: new Date(), loadedBy: actor.id } },
    { upsert: true }
  );
  await refreshSkillIndex();
  logAudit({ userId: actor.id || undefined, action: 'core.reference_data.skills_file', resourceType: 'reference_data', resourceId: 'skills', meta: { source, fileName, version, rows: rows.length, added, joined } });
  return { source, rows: rows.length, added, joined };
}

/** Credits for ESCO and O*NET files that were loaded, for the Data sources page. */
export async function skillFileCredits() {
  const loads = await SkillFileLoad.find({}).lean();
  return loads.map((l) => ({
    id: `skills-${l._id}`,
    name: l._id === 'esco' ? 'Skills from ESCO' : 'Software skills from O*NET',
    description: 'Skills and their other names, loaded by a platform administrator from the downloaded file.',
    scope: 'server' as const,
    fileVersion: l.version ?? '',
    fileRows: l.rows ?? 0,
    takenOn: l.loadedAt ? new Date(l.loadedAt).toISOString().slice(0, 10) : '',
    source: {
      name: l._id === 'esco' ? 'ESCO, European Commission' : 'O*NET Database, USDOL/ETA',
      url: l._id === 'esco' ? 'https://esco.ec.europa.eu/en/use-esco/download' : 'https://www.onetcenter.org/database.html',
      version: l.version ?? '',
      licence: l.licence ?? '',
    },
    credit: l.credit ?? '',
    notes: `Loaded from ${l.fileName ?? 'a file'}.`,
    large: false,
  }));
}

// ── Suggestions and joining, per workspace ────────────────────────────────

async function skillsInUse(orgOid: Oid): Promise<Map<string, { text: string; people: number; requests: number }>> {
  const [people, requests] = await Promise.all([
    ResourceProfile.aggregate<{ _id: string; n: number }>([{ $match: { taskflowOrganizationId: orgOid } }, { $unwind: '$skills' }, { $group: { _id: '$skills', n: { $sum: 1 } } }]),
    ResourceDemand.aggregate<{ _id: string; n: number }>([{ $match: { taskflowOrganizationId: orgOid } }, { $unwind: '$skills' }, { $group: { _id: '$skills', n: { $sum: 1 } } }]),
  ]);
  const out = new Map<string, { text: string; people: number; requests: number }>();
  for (const p of people) {
    const k = String(p._id ?? '').trim();
    if (!k) continue;
    const cur = out.get(k) ?? { text: k, people: 0, requests: 0 };
    cur.people += p.n;
    out.set(k, cur);
  }
  for (const r of requests) {
    const k = String(r._id ?? '').trim();
    if (!k) continue;
    const cur = out.get(k) ?? { text: k, people: 0, requests: 0 };
    cur.requests += r.n;
    out.set(k, cur);
  }
  return out;
}

/** Skills to suggest while typing: the workspace's own first, then the standard list. */
export async function suggestSkills(orgOid: Oid, q: unknown, limit = 15) {
  const t = keyOf(q);
  if (!t) return [];
  const own = [...(await skillsInUse(orgOid)).values()]
    .filter((s) => keyOf(s.text).includes(t) || keyOf(canonicalSkill(s.text)).includes(t))
    .sort((a, b) => b.people + b.requests - (a.people + a.requests))
    .map((s) => ({ name: s.text, inUse: s.people + s.requests, standard: false }));
  const ownKeys = new Set(own.map((s) => keyOf(canonicalSkill(s.name))));
  const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const std = await StandardSkill.find({ active: { $ne: false }, retired: { $ne: true }, $or: [{ name: new RegExp(escaped, 'i') }, { otherNames: new RegExp(`^${escaped}`, 'i') }] })
    .select('name')
    .limit(limit * 2)
    .lean();
  const fromFile = std.length ? std.map((s) => s.name) : SHIPPED.filter((r) => keyOf(r.name).includes(t) || r.otherNames.some((o) => keyOf(o).startsWith(t))).map((r) => r.name);
  const starts = (n: string) => (keyOf(n).startsWith(t) ? 0 : 1);
  const standard = [...new Set(fromFile)]
    .filter((n) => !ownKeys.has(keyOf(n)))
    .sort((a, b) => starts(a) - starts(b) || a.length - b.length || a.localeCompare(b))
    .map((name) => ({ name, inUse: 0, standard: true }));
  return [...own, ...standard].slice(0, limit);
}

/** Skills that are likely the same, written different ways in this workspace. */
export async function skillDuplicates(orgOid: Oid) {
  const loose = (s: string) => keyOf(s).replace(/\.?js$/, '').replace(/[^a-z0-9#+]/g, '');
  const groups = new Map<string, Array<{ text: string; people: number; requests: number }>>();
  for (const s of (await skillsInUse(orgOid)).values()) {
    const canon = canonicalSkill(s.text);
    const k = keyOf(canon) !== keyOf(s.text) ? `c:${keyOf(canon)}` : `l:${loose(s.text)}`;
    // A skill under its own standard name joins the group of its other names.
    const key = groups.has(`c:${keyOf(s.text)}`) ? `c:${keyOf(s.text)}` : k;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  // Second pass: a standard name seen before its other names.
  for (const [key, list] of [...groups]) {
    if (!key.startsWith('l:')) continue;
    const c = `c:${keyOf(canonicalSkill(list[0].text))}`;
    if (c !== key && groups.has(c)) {
      groups.set(c, [...groups.get(c)!, ...list]);
      groups.delete(key);
    }
  }
  return [...groups.entries()]
    .filter(([, list]) => list.length > 1)
    .map(([key, list]) => ({ suggested: key.startsWith('c:') ? canonicalSkill(list[0].text) : [...list].sort((a, b) => b.people + b.requests - (a.people + a.requests))[0].text, skills: list }));
}

/**
 * Join skills: every person and resource request in the workspace that has one of `from` gets `into` in its place
 * (once). The change is in the audit log.
 */
export async function joinSkills(orgOid: Oid, input: { from?: unknown; into?: unknown }, userId?: string) {
  const into = String(input.into ?? '').trim().slice(0, 80);
  const from = [...new Set((Array.isArray(input.from) ? input.from : []).map((v) => String(v ?? '').trim()).filter(Boolean))];
  if (!into) throw new ApiError(400, 'Choose the skill to keep');
  if (!from.length) throw new ApiError(400, 'Choose the skills to join');
  const fromKeys = new Set(from.map(keyOf));
  const replace = (skills: string[]) => {
    const out: string[] = [];
    for (const s of skills) {
      const v = fromKeys.has(keyOf(s)) ? into : s;
      if (!out.some((o) => keyOf(o) === keyOf(v))) out.push(v);
    }
    return out;
  };
  const matcher = { $in: [...from, ...from.map((f) => new RegExp(`^\\s*${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i'))] };
  let people = 0;
  let requests = 0;
  for (const [model, count] of [[ResourceProfile, 'people'], [ResourceDemand, 'requests']] as const) {
    const docs = await (model as unknown as mongoose.Model<{ skills: string[] }>).find({ taskflowOrganizationId: orgOid, skills: matcher }).select('skills').lean();
    for (const d of docs) {
      const next = replace(d.skills ?? []);
      await (model as unknown as mongoose.Model<{ skills: string[] }>).updateOne({ _id: d._id }, { $set: { skills: next } });
      if (count === 'people') people++;
      else requests++;
    }
  }
  logAudit({ userId, action: 'resources.skills.join', resourceType: 'skill', resourceId: into, meta: { workspaceId: String(orgOid), from, into, people, requests } });
  return { people, requests };
}
