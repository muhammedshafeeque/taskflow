/**
 * Postal codes (AUT-260): fill city and state from a PIN or ZIP code.
 *
 * The data is GeoNames' postal code file of one country (https://download.geonames.org/export/zip/), loaded one
 * country at a time, only when a platform administrator asks, because the files are large. The administrator
 * downloads the country's file (IN.zip, or the .txt inside it) and uploads it here; the server never fetches it.
 * Loading a country again replaces its rows. The licence notice in the file's readme is kept with the load.
 *
 * Suggestions never stop an address from saving: a country that isn't loaded, or a code that isn't in the file,
 * just gives no suggestion.
 */
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { isPlatformAdmin } from '../../auth/grantGuard';
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { PostalCode, type IPostalCode } from '../models/postalCode.model';
import { ReferenceDataState, type Actor } from './registry';
import { placeKey, resolveCountry, resolveRegion } from './places';

const C = TASK_FLOW_PERMISSIONS.TASKFLOW.CORE;
export const POSTAL_PERMISSIONS = [C.CURRENCY.MANAGE, C.COMPANY.UPDATE] as const;
const DATA_SET = 'postalCodes';
const MAX_UNZIPPED = 400 * 1024 * 1024;
const BATCH = 2000;

// ── Reading the file ───────────────────────────────────────────────────────

/** The files in a zip archive (stored or deflated, as GeoNames writes them). */
export function unzip(buf: Buffer): Array<{ name: string; data: Buffer }> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ApiError(400, 'This is not a zip file. Upload the country file from GeoNames, such as IN.zip, or the .txt file inside it.');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out: Array<{ name: string; data: Buffer }> = [];
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new ApiError(400, 'The zip file is damaged');
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (local + 30 > buf.length || buf.readUInt32LE(local) !== 0x04034b50) throw new ApiError(400, 'The zip file is damaged');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    if (method === 0) out.push({ name, data: Buffer.from(raw) });
    else if (method === 8) {
      try {
        out.push({ name, data: inflateRawSync(raw, { maxOutputLength: MAX_UNZIPPED }) });
      } catch {
        throw new ApiError(400, `Could not unpack ${name} from the zip file`);
      }
    } else throw new ApiError(400, `${name} is packed in a way this upload doesn't read. Upload the .txt file instead.`);
  }
  return out;
}

export interface GeoNamesFile {
  rows: Array<Omit<IPostalCode, 'codeKey' | 'placeKey' | 'regionCode'>>;
  countries: string[];
  /** The licence line of the file's readme, when the upload had one. */
  licenceNotice: string | null;
}

export const codeKeyOf = (code: unknown) => String(code ?? '').toUpperCase().replace(/[\s-]+/g, '');

/** GeoNames' postal code format: one row per line, tab-separated, 12 columns, no header. */
export function parseGeoNames(text: string): GeoNamesFile['rows'] {
  const rows: GeoNamesFile['rows'] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const c = line.split('\t');
    if (c.length < 11) continue;
    const [country, code, place, admin1, , admin2, , admin3, , lat, lng] = c;
    if (!/^[A-Z]{2}$/.test(country) || !code.trim() || !place.trim()) continue;
    const latN = Number(lat);
    const lngN = Number(lng);
    rows.push({
      countryCode: country,
      code: code.trim().toUpperCase(),
      place: place.trim(),
      ...(admin1?.trim() ? { region: admin1.trim() } : {}),
      ...(admin2?.trim() ? { district: admin2.trim() } : {}),
      ...(admin3?.trim() ? { subDistrict: admin3.trim() } : {}),
      ...(lat?.trim() && Number.isFinite(latN) ? { lat: latN } : {}),
      ...(lng?.trim() && Number.isFinite(lngN) ? { lng: lngN } : {}),
    });
  }
  return rows;
}

/** Read an upload: a GeoNames zip (the data file and its readme) or the data file itself. */
export function readGeoNamesUpload(buf: Buffer, filename: string): GeoNamesFile {
  let text: string;
  let licenceNotice: string | null = null;
  if (/\.zip$/i.test(filename) || (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50)) {
    const files = unzip(buf);
    const readme = files.find((f) => /readme/i.test(f.name));
    const data = files.filter((f) => f.name.toLowerCase().endsWith('.txt') && f !== readme).sort((a, b) => b.data.length - a.data.length)[0];
    if (!data) throw new ApiError(400, 'The zip file has no GeoNames data file in it');
    text = data.data.toString('utf8');
    const line = readme?.data.toString('utf8').split(/\r?\n/).find((l) => /creative\s*commons|licen[cs]e/i.test(l));
    licenceNotice = line?.trim().slice(0, 300) || null;
  } else {
    text = buf.toString('utf8');
  }
  const rows = parseGeoNames(text);
  if (!rows.length) throw new ApiError(400, "This file has no postal codes in GeoNames' format (12 columns separated by tabs).");
  return { rows, countries: [...new Set(rows.map((r) => r.countryCode))].sort(), licenceNotice };
}

// ── Loading a country ──────────────────────────────────────────────────────

export function canLoadPostalCodes(actor: Actor): boolean {
  return POSTAL_PERMISSIONS.some((p) => userHasPermission(actor.permissions, p)) && isPlatformAdmin({ id: actor.id, role: actor.role, permissions: actor.permissions });
}

const stateId = (country: string) => `${DATA_SET}:${country}`;

/** Load one country from an uploaded GeoNames file, replacing what was loaded for it before. */
export async function loadPostalCodes(actor: Actor, upload: { buffer: Buffer; filename: string }, chosenCountry?: string) {
  if (!canLoadPostalCodes(actor)) throw new ApiError(403, 'Postal codes are shared by the whole server, so only a platform administrator can load them');
  const file = readGeoNamesUpload(upload.buffer, upload.filename);
  const wanted = chosenCountry ? resolveCountry(chosenCountry)?.iso2 : file.countries.length === 1 ? file.countries[0] : undefined;
  if (chosenCountry && !wanted) throw new ApiError(400, `${chosenCountry} is not a country we know`);
  if (!wanted) throw new ApiError(400, `This file has ${file.countries.length} countries (${file.countries.slice(0, 10).join(', ')}${file.countries.length > 10 ? '…' : ''}). Choose the one country to load.`);
  const rows = file.rows.filter((r) => r.countryCode === wanted);
  if (!rows.length) throw new ApiError(400, `This file has no postal codes for ${wanted}`);

  const docs = rows.map((r) => {
    const region = r.region ? resolveRegion(wanted, r.region) : null;
    return { ...r, codeKey: codeKeyOf(r.code), placeKey: placeKey(r.place), ...(region ? { regionCode: region.code } : {}) };
  });
  await PostalCode.deleteMany({ countryCode: wanted });
  for (let i = 0; i < docs.length; i += BATCH) await PostalCode.insertMany(docs.slice(i, i + BATCH), { ordered: false });

  const codes = new Set(docs.map((d) => d.codeKey)).size;
  const checksum = `sha256:${createHash('sha256').update(upload.buffer).digest('hex')}`;
  const at = new Date();
  await ReferenceDataState.updateOne(
    { _id: stateId(wanted) },
    {
      $set: {
        dataSetId: DATA_SET,
        orgId: null,
        version: `geonames-${at.toISOString().slice(0, 10)}`,
        checksum,
        rows: docs.length,
        loadedAt: at,
        loadedBy: actor.id || undefined,
        lastResult: { country: wanted, places: docs.length, codes, file: upload.filename.slice(0, 120), licenceNotice: file.licenceNotice },
      },
    },
    { upsert: true }
  );
  logAudit({ userId: actor.id || undefined, action: 'core.reference_data.load', resourceType: 'reference_data', resourceId: stateId(wanted), meta: { scope: 'server', country: wanted, places: docs.length, codes, checksum } });
  return { country: wanted, places: docs.length, codes, licenceNotice: file.licenceNotice };
}

/** The countries whose postal codes are loaded, for the Standard lists page. */
export async function loadedPostalCountries(actor: Actor) {
  const states = await ReferenceDataState.find({ dataSetId: DATA_SET }).sort({ _id: 1 }).lean();
  return {
    canLoad: canLoadPostalCodes(actor),
    countries: states.map((s) => {
      const r = (s.lastResult ?? {}) as unknown as { country?: string; codes?: number; licenceNotice?: string | null };
      return { country: r.country ?? s._id.split(':')[1], places: s.rows, codes: r.codes ?? null, loadedAt: s.loadedAt, loadedBy: s.loadedBy ?? null, licenceNotice: r.licenceNotice ?? null };
    }),
  };
}

// ── Looking up ─────────────────────────────────────────────────────────────

export interface PostalSuggestion {
  code: string;
  place: string;
  district: string | null;
  region: string | null;
  regionCode: string | null;
}

const toSuggestion = (d: IPostalCode): PostalSuggestion => ({ code: d.code, place: d.place, district: d.district ?? null, region: d.region ?? null, regionCode: d.regionCode ?? null });
const MAX = 25;

/**
 * Places a postal code covers. Where the source has only the first part of a code (the UK's outward code, Canada's
 * first three characters), a full code finds its first part.
 */
export async function lookupPostalCode(country: unknown, code: unknown): Promise<{ loaded: boolean; places: PostalSuggestion[] }> {
  const cc = resolveCountry(country)?.iso2;
  const key = codeKeyOf(code);
  if (!cc || key.length < 2) return { loaded: false, places: [] };
  const loaded = !!(await ReferenceDataState.exists({ _id: stateId(cc) }));
  if (!loaded) return { loaded, places: [] };
  const typed = String(code ?? '').trim().toUpperCase();
  const tries = [key, typed.split(/\s+/)[0] ?? '', key.slice(0, 3)].filter((k, i, all) => k.length >= 2 && all.indexOf(k) === i);
  for (const k of tries) {
    const rows = await PostalCode.find({ countryCode: cc, codeKey: k }).sort({ place: 1 }).limit(MAX).lean();
    if (rows.length) return { loaded, places: rows.map(toSuggestion) };
  }
  return { loaded, places: [] };
}

/** Places whose name starts with the text, with their codes. */
export async function searchPostalPlaces(country: unknown, text: unknown, limit = 15) {
  const cc = resolveCountry(country)?.iso2;
  const q = placeKey(text);
  if (!cc || q.length < 2) return [];
  const rx = new RegExp(`^${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);
  const rows = await PostalCode.find({ countryCode: cc, placeKey: rx }).sort({ placeKey: 1 }).limit(Math.min(Math.max(limit, 1), MAX)).lean();
  return rows.map(toSuggestion);
}
