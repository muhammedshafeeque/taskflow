/**
 * AUT-240: the one place that knows a workspace's base currency. New records in every module start in it when no
 * currency is chosen; USD is used only for a workspace that has no company settings yet.
 */
import mongoose, { type Schema } from 'mongoose';
import { CoreCompanySettings } from './models/coreCompanySettings.model';

/** The currency of a workspace that has never saved its company settings. The only default currency in the code. */
export const FALLBACK_CURRENCY = 'USD';

const TTL_MS = 60_000;
const cache = new Map<string, { code: string; at: number }>();
/** Tests change company settings straight in the database, so the cache is off under Jest unless a test turns it on. */
let cacheInTests = false;
const caching = () => !process.env.JEST_WORKER_ID || cacheInTests;
/** For tests of the cache itself. */
export function cacheBaseCurrencyInTests(on: boolean) {
  cacheInTests = on;
  cache.clear();
}

const keyOf = (orgId: unknown): string | null => {
  if (!orgId) return null;
  const s = String((orgId as { _id?: unknown })?._id ?? orgId);
  return mongoose.Types.ObjectId.isValid(s) ? s : null;
};

/** A three-letter currency code in capitals, or null when the value isn't one. */
export function currencyCodeOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const code = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/** The workspace's base currency, read from Core → Company and kept for a minute. */
export async function baseCurrencyOf(orgId: unknown): Promise<string> {
  const key = keyOf(orgId);
  if (!key) return FALLBACK_CURRENCY;
  const hit = caching() ? cache.get(key) : undefined;
  if (hit && Date.now() - hit.at < TTL_MS) return hit.code;
  const chosen = await chosenBaseCurrencyOf(key);
  // Only a chosen currency is kept: a workspace that sets one for the first time is seen at once.
  if (chosen && caching()) cache.set(key, { code: chosen, at: Date.now() });
  return chosen ?? FALLBACK_CURRENCY;
}

/** The base currency only when the workspace has chosen one (null otherwise). Not cached: it is read rarely. */
export async function chosenBaseCurrencyOf(orgId: unknown): Promise<string | null> {
  const key = keyOf(orgId);
  if (!key) return null;
  const c = await CoreCompanySettings.findOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(key) }).select('baseCurrencyCode').lean();
  return currencyCodeOrNull((c as { baseCurrencyCode?: string } | null)?.baseCurrencyCode);
}

/** Forget the cached base currency, after the company settings are saved. */
export function clearBaseCurrencyCache(orgId?: unknown) {
  const key = keyOf(orgId);
  if (key) cache.delete(key);
  else cache.clear();
}

/**
 * The currency for a new record: the first real code among the candidates (what was typed, then the related record:
 * the deal for a quote, the lead or account for a deal, the job for an offer), else the workspace's base currency.
 */
export async function currencyFor(orgId: unknown, ...candidates: unknown[]): Promise<string> {
  for (const c of candidates) {
    const code = currencyCodeOrNull(c);
    if (code) return code;
  }
  return baseCurrencyOf(orgId);
}

/**
 * Schema plugin: a new record saved without a currency gets the workspace's base currency instead of a fixed USD.
 * The field is required, so a record is never stored without one. An older record that somehow has none is read as
 * USD, as it always was, and gets USD if it is saved again; its stored currency is never changed to the base.
 */
export function baseCurrencyDefault(
  schema: Schema,
  opts: { field?: string; orgPath?: string; orgOf?: (doc: Record<string, unknown>) => Promise<unknown> } = {}
) {
  const field = opts.field ?? 'currency';
  const orgPath = opts.orgPath ?? 'taskflowOrganizationId';
  schema.pre('validate', async function fillBaseCurrency() {
    const doc = this as unknown as { isNew: boolean; get: (p: string) => unknown; set: (p: string, v: unknown) => void };
    if (currencyCodeOrNull(doc.get(field))) return;
    if (!doc.isNew) {
      if (!doc.get(field)) doc.set(field, FALLBACK_CURRENCY);
      return;
    }
    const org = opts.orgOf ? await opts.orgOf(this as unknown as Record<string, unknown>) : doc.get(orgPath);
    doc.set(field, await baseCurrencyOf(org));
  });
}
