import mongoose, { Schema } from 'mongoose';
import { phoneE164 } from './referenceData/phone';
import { resolveCountry } from './referenceData/places';

/**
 * AUT-261: a record keeps the phone number as people typed it and saves its international form (E.164) beside it,
 * e.g. `contactPhone` "098765 43210" and `contactPhoneE164` "+919876543210". The default country is the record's
 * own country field when it has one, then the workspace's company country. A number that can't be read keeps no
 * international form; it is never refused.
 *
 * Works on save() and on updateOne / findOneAndUpdate (findByIdAndUpdate) with the phone in $set or at the top of
 * the update. `arrays` covers lists of contacts, each with its own phone (the lead's extra contacts); their schema
 * needs the E.164 field itself.
 */
export interface PhoneFieldsOptions {
  fields: Array<{ path: string; e164: string }>;
  arrays?: Array<{ path: string; phone: string; e164: string }>;
  /** Field with the record's own country code, e.g. "countryCode". */
  countryField?: string;
}

type Oid = mongoose.Types.ObjectId;
const cache = new Map<string, { at: number; country: string | null }>();
const CACHE_MS = 60_000;

/** The country of a workspace's company profile, as a two-letter code. */
export async function companyCountry(orgId: Oid | string | null | undefined): Promise<string | null> {
  if (!orgId || !mongoose.Types.ObjectId.isValid(String(orgId))) return null;
  const key = String(orgId);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.country;
  const model = mongoose.modelNames().includes('CoreCompanySettings') ? mongoose.model('CoreCompanySettings') : null;
  const s = (await model?.findOne({ taskflowOrganizationId: orgId }).select('country countryCode').lean()) as { country?: string; countryCode?: string } | null | undefined;
  const country = s?.countryCode || resolveCountry(s?.country)?.iso2 || null;
  cache.set(key, { at: Date.now(), country });
  return country;
}

/** Tests change company settings between cases. */
export function forgetCompanyCountries() {
  cache.clear();
}

const text = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));

export function phoneFieldsPlugin(schema: Schema, opts: PhoneFieldsOptions) {
  for (const f of opts.fields) {
    if (!schema.path(f.e164)) schema.add({ [f.e164]: { type: String, index: true } });
  }

  schema.pre('save', async function () {
    const doc = this as unknown as { isNew: boolean; isModified: (k: string) => boolean; get: (k: string) => unknown; set: (k: string, v: unknown) => void };
    const countryChanged = !!opts.countryField && doc.isModified(opts.countryField);
    const touched = (path: string, e164: string) => doc.isNew || countryChanged || doc.isModified(path) || (!!text(doc.get(path)) && !doc.get(e164));
    const needs = opts.fields.some((f) => touched(f.path, f.e164)) || (opts.arrays ?? []).some((a) => doc.isNew || countryChanged || doc.isModified(a.path));
    if (!needs) return;
    const country = (opts.countryField ? text(doc.get(opts.countryField)) : '') || (await companyCountry(doc.get('taskflowOrganizationId') as Oid));
    for (const f of opts.fields) {
      if (!touched(f.path, f.e164)) continue;
      doc.set(f.e164, phoneE164(doc.get(f.path), country) ?? undefined);
    }
    for (const a of opts.arrays ?? []) {
      const list = doc.get(a.path) as Array<{ get?: (k: string) => unknown; set?: (k: string, v: unknown) => void } & Record<string, unknown>> | undefined;
      for (const item of list ?? []) {
        const phone = item.get ? item.get(a.phone) : item[a.phone];
        const value = phoneE164(phone, country) ?? undefined;
        if (item.set) item.set(a.e164, value);
        else item[a.e164] = value;
      }
    }
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function onUpdate(this: mongoose.Query<any, any>) {
    const update = this.getUpdate() as Record<string, unknown> | null;
    if (!update || Array.isArray(update)) return;
    const set = (update.$set as Record<string, unknown> | undefined) ?? {};
    const top = Object.fromEntries(Object.entries(update).filter(([k]) => !k.startsWith('$')));
    const given = { ...top, ...set };
    const unsetGiven = (update.$unset as Record<string, unknown> | undefined) ?? {};
    const removed = opts.fields.filter((f) => f.path in unsetGiven && !(f.path in given));
    let fields = opts.fields.filter((f) => f.path in given);
    const arrays = (opts.arrays ?? []).filter((a) => Array.isArray(given[a.path]));
    // The record's country changed but not its phone: read the saved phone again with the new country.
    if (opts.countryField && opts.countryField in given && !fields.length) {
      const saved = (await this.model.findOne(this.getFilter()).select(opts.fields.map((f) => f.path).join(' ')).lean()) as Record<string, unknown> | null;
      for (const f of opts.fields) if (saved && text(saved[f.path])) given[f.path] = saved[f.path];
      fields = opts.fields.filter((f) => f.path in given);
    }
    if (removed.length && !fields.length && !arrays.length) {
      this.setUpdate({ ...update, $unset: { ...unsetGiven, ...Object.fromEntries(removed.map((f) => [f.e164, 1])) } });
      return;
    }
    if (!fields.length && !arrays.length) return;
    let country = opts.countryField ? text(given[opts.countryField]) : '';
    if (!country) {
      const filter = this.getFilter() as Record<string, unknown>;
      let orgId = filter.taskflowOrganizationId as Oid | undefined;
      if (opts.countryField || !orgId) {
        const existing = (await this.model.findOne(filter).select(`taskflowOrganizationId ${opts.countryField ?? ''}`).lean()) as Record<string, unknown> | null;
        if (opts.countryField) country = text(existing?.[opts.countryField]);
        orgId = orgId ?? (existing?.taskflowOrganizationId as Oid | undefined);
      }
      if (!country) country = (await companyCountry(orgId)) ?? '';
    }
    const $set: Record<string, unknown> = { ...top, ...set };
    const $unset: Record<string, unknown> = { ...unsetGiven };
    for (const f of removed) $unset[f.e164] = 1;
    for (const f of fields) {
      const value = phoneE164(given[f.path], country);
      if (value) $set[f.e164] = value;
      else {
        delete $set[f.e164];
        $unset[f.e164] = 1;
      }
    }
    for (const a of arrays) {
      $set[a.path] = (given[a.path] as Array<Record<string, unknown>>).map((item) =>
        item && typeof item === 'object' ? { ...item, [a.e164]: phoneE164(item[a.phone], country) ?? undefined } : item
      );
    }
    const next: Record<string, unknown> = { ...update, $set };
    for (const k of Object.keys(top)) delete next[k];
    if (Object.keys($unset).length) next.$unset = $unset;
    this.setUpdate(next);
  }
  schema.pre('updateOne', { document: false, query: true }, onUpdate);
  schema.pre('findOneAndUpdate', onUpdate);
}
