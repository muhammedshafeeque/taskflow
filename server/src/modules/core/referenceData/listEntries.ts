/**
 * Adding an entry to a standard list, or renaming one (AUT-361). Currencies, countries and regions are shared by the
 * whole server, so the same people who may load them may change them: the list's permission and a platform
 * administrator. An added entry is saved as origin "custom", which loading never touches; a renamed standard entry
 * keeps the field in `customized`, which loading leaves alone. Whether an entry is switched on is changed elsewhere.
 */
import type { Model } from 'mongoose';
import { loadAddedCurrencyDigits } from './currencyDigitsCache';
import { ApiError } from '../../../utils/ApiError';
import { logAudit } from '../../auditLogs/logAudit';
import { Currency } from '../models/currency.model';
import { Country } from '../models/country.model';
import { Region } from '../models/region.model';
import { canLoad, getDataSet, type Actor } from './registry';

export const EDITABLE_LISTS = ['currencies', 'countries', 'regions'] as const;
export type EditableList = (typeof EDITABLE_LISTS)[number];

type Row = Record<string, unknown> & { origin?: string; customized?: string[] };

const LISTS: Record<EditableList, { model: Model<never>; key: string; renamable: string[]; label: string }> = {
  currencies: { model: Currency as unknown as Model<never>, key: 'code', renamable: ['name', 'symbol'], label: 'currency' },
  countries: { model: Country as unknown as Model<never>, key: 'iso2', renamable: ['name'], label: 'country' },
  regions: { model: Region as unknown as Model<never>, key: 'code', renamable: ['name'], label: 'region' },
};

function listOf(id: string): (typeof LISTS)[EditableList] & { id: EditableList } {
  if (!(EDITABLE_LISTS as readonly string[]).includes(id)) throw new ApiError(404, 'Only currencies, countries and regions can be added to or renamed here');
  return { ...LISTS[id as EditableList], id: id as EditableList };
}

function assertCanEdit(id: EditableList, actor: Actor) {
  const def = getDataSet(id);
  if (!canLoad(def, actor)) throw new ApiError(403, `${def.name} is shared by the whole server, so only a platform administrator can add to it or rename an entry`);
}

const text = (v: unknown, label: string, max = 100, required = true): string | undefined => {
  const s = String(v ?? '').trim();
  if (!s) {
    if (required) throw new ApiError(400, `Give the ${label}`);
    return undefined;
  }
  if (s.length > max) throw new ApiError(400, `The ${label} can be at most ${max} characters`);
  return s;
};
const code = (v: unknown, re: RegExp, label: string) => {
  const s = String(v ?? '').trim().toUpperCase();
  if (!re.test(s)) throw new ApiError(400, label);
  return s;
};
const codes = (v: unknown, re: RegExp, label: string): string[] => {
  if (v === undefined || v === null || v === '') return [];
  const list = Array.isArray(v) ? v : String(v).split(',');
  return [...new Set(list.map((x) => code(x, re, label)))];
};

/** The fields of a new entry, checked. */
async function newRow(id: EditableList, input: Record<string, unknown>): Promise<Row> {
  if (id === 'currencies') {
    const c = code(input.code, /^[A-Z]{3}$/, 'A currency code is 3 letters, like KWD');
    const digits = input.decimalDigits === undefined || input.decimalDigits === '' ? 2 : Number(input.decimalDigits);
    if (!Number.isInteger(digits) || digits < 0 || digits > 4) throw new ApiError(400, 'Decimal places are a whole number from 0 to 4');
    return {
      code: c,
      name: text(input.name, 'currency name'),
      symbol: text(input.symbol, 'symbol', 10, false) ?? c,
      decimalDigits: digits,
      countryCodes: codes(input.countryCodes, /^[A-Z]{2}$/, 'Country codes are 2 letters, like KW'),
      isActive: true,
    };
  }
  if (id === 'countries') {
    const iso2 = code(input.iso2, /^[A-Z]{2}$/, 'A country code is 2 letters, like KW');
    const iso3 = input.iso3 ? code(input.iso3, /^[A-Z]{3}$/, 'A 3-letter country code is 3 letters, like KWT') : undefined;
    const currency = input.currencyCode ? code(input.currencyCode, /^[A-Z]{3}$/, 'A currency code is 3 letters, like KWD') : undefined;
    return {
      iso2,
      ...(iso3 ? { iso3 } : {}),
      name: text(input.name, 'country name'),
      ...(currency ? { currencyCode: currency, currencyCodes: [currency] } : { currencyCodes: [] }),
      isActive: true,
    };
  }
  const countryCode = code(input.countryCode, /^[A-Z]{2}$/, 'Choose the country, by its 2-letter code');
  if (!(await Country.exists({ iso2: countryCode }))) throw new ApiError(400, `There is no country ${countryCode}. Add the country first`);
  const raw = String(input.code ?? '').trim().toUpperCase();
  const full = raw.includes('-') ? raw : `${countryCode}-${raw}`;
  if (!/^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(full) || !full.startsWith(`${countryCode}-`)) throw new ApiError(400, `A region code is the country code, a dash and up to 3 letters or digits, like ${countryCode}-AB`);
  return { countryCode, code: full, name: text(input.name, 'region name'), type: text(input.type, 'type', 40, false) ?? 'region', otherNames: [], isActive: true };
}

/** Add an entry of the company's own to a list. Loading the list again never changes or removes it. */
export async function addListEntry(id: string, input: Record<string, unknown>, actor: Actor) {
  const list = listOf(id);
  assertCanEdit(list.id, actor);
  const row = await newRow(list.id, input ?? {});
  const key = String(row[list.key]);
  if (await list.model.exists({ [list.key]: key } as never)) throw new ApiError(409, `There is already a ${list.label} ${key}. Rename it instead`);
  const doc = await list.model.create({ ...row, origin: 'custom' } as never);
  if (list.id === 'currencies') await loadAddedCurrencyDigits();
  logAudit({ userId: actor.id || undefined, action: 'core.reference_data.entry_added', resourceType: 'reference_data', resourceId: list.id, meta: { key, name: row.name } });
  return (doc as unknown as { toObject: () => Row }).toObject();
}

/** Rename an entry (and for a currency, change its symbol). A standard entry keeps the new value when the list loads again. */
export async function renameListEntry(id: string, key: string, input: Record<string, unknown>, actor: Actor) {
  const list = listOf(id);
  assertCanEdit(list.id, actor);
  const k = String(key ?? '').trim().toUpperCase();
  const doc = (await list.model.findOne({ [list.key]: k } as never).lean()) as Row | null;
  if (!doc) throw new ApiError(404, `There is no ${list.label} ${k}`);
  const $set: Record<string, unknown> = {};
  for (const f of list.renamable) {
    if (input?.[f] === undefined) continue;
    const v = text(input[f], f === 'symbol' ? 'symbol' : `${list.label} name`, f === 'symbol' ? 10 : 100);
    if (v !== doc[f]) $set[f] = v;
  }
  if (!Object.keys($set).length) throw new ApiError(400, list.renamable.length > 1 ? 'Give a new name or symbol' : 'Give a new name');
  const update: Record<string, unknown> = { $set };
  // A standard entry remembers what people changed, so the next load leaves it as they wrote it.
  if (doc.origin !== 'custom') update.$addToSet = { customized: { $each: Object.keys($set) } };
  const saved = await list.model.findOneAndUpdate({ [list.key]: k } as never, update as never, { new: true }).lean();
  logAudit({ userId: actor.id || undefined, action: 'core.reference_data.entry_renamed', resourceType: 'reference_data', resourceId: list.id, meta: { key: k, from: Object.fromEntries(Object.keys($set).map((f) => [f, doc[f]])), to: $set } });
  return saved;
}
