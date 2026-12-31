/**
 * AUT-194: the one currency conversion service. Rates are kept against the workspace's base currency; every module
 * converts through `convert()` or `fxFor()` instead of reading rates itself. Optional daily sync from a provider the
 * workspace picks, with currencies that can be locked to a hand-set rate.
 */
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { decryptSecret, encryptSecret } from '../../utils/secretCrypto';
import { logAudit } from '../auditLogs/logAudit';
import { zoneOr, wallClock } from '../hrms/punchTime';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { CurrencyExchangeRate } from './models/currencyExchangeRate.model';
import { ExchangeRateSettings, FX_PROVIDERS, type FxProvider, type IExchangeRateSettings } from './models/exchangeRateSettings.model';
import { ageInDays, convertWith, rateToBaseFrom, ratesFromUnitsPerBase } from './fxMath';
import { baseCurrencyOf } from './baseCurrency';

const oid = (id: string | mongoose.Types.ObjectId) => (typeof id === 'string' ? new mongoose.Types.ObjectId(id) : id);

/** The workspace's base currency, from the one helper that knows it (AUT-240). */
export { baseCurrencyOf };

/**
 * Rates for one workspace, loaded once: `rate(code, on)` is units of the base for one unit of `code` on that day,
 * `convert(amount, from, to, on)` goes through the base. Both give null when a rate is missing.
 */
export async function fxFor(orgId: string | mongoose.Types.ObjectId, opts: { base?: string } = {}) {
  const base = (opts.base || (await baseCurrencyOf(orgId))).toUpperCase();
  const rows = await CurrencyExchangeRate.find({ taskflowOrganizationId: oid(orgId) }).select('currencyCode rate rateToUsd baseCurrencyCode effectiveFrom').lean();
  const rate = rateToBaseFrom(rows as never, base);
  return {
    base,
    rate: (code: string | undefined | null, on: Date = new Date()) => rate(String(code || base), on),
    convert: (amount: number, from: string | undefined | null, to: string | undefined | null, on: Date = new Date()) => convertWith(rate, amount, String(from || base), String(to || base), on),
  };
}

/** Convert an amount between two currencies with the rates in force on a day (AUT-194). Null when a rate is missing. */
export async function convert(orgId: string | mongoose.Types.ObjectId, amount: number, from: string, to: string, onDate: Date = new Date()): Promise<number | null> {
  if (String(from).toUpperCase() === String(to).toUpperCase()) return amount;
  return (await fxFor(orgId)).convert(amount, from, to, onDate);
}

// ── Settings ────────────────────────────────────────────────────────────────

async function settingsDoc(orgId: string) {
  return (await ExchangeRateSettings.findOne({ taskflowOrganizationId: oid(orgId) }).lean()) as (IExchangeRateSettings & { _id: unknown }) | null;
}

export function publicSettings(s: Partial<IExchangeRateSettings> | null) {
  return {
    autoSync: Boolean(s?.autoSync),
    provider: (s?.provider ?? 'open_er_api') as FxProvider,
    hasApiKey: Boolean(s?.apiKeyEnc),
    syncHour: s?.syncHour ?? 6,
    lockedCodes: s?.lockedCodes ?? [],
    staleAfterDays: s?.staleAfterDays ?? 7,
    lastSyncAt: s?.lastSyncAt ?? null,
    lastSyncError: s?.lastSyncError ?? null,
    providers: [...FX_PROVIDERS],
  };
}

export async function getExchangeRateSettings(orgId: string) {
  return { ...publicSettings(await settingsDoc(orgId)), baseCurrencyCode: await baseCurrencyOf(orgId) };
}

const NEEDS_KEY: FxProvider[] = ['exchangerate_api', 'openexchangerates'];

export async function updateExchangeRateSettings(orgId: string, input: Record<string, unknown>, userId: string) {
  const $set: Record<string, unknown> = {};
  if (input.autoSync !== undefined) $set.autoSync = Boolean(input.autoSync);
  if (input.provider !== undefined) {
    if (!FX_PROVIDERS.includes(input.provider as FxProvider)) throw new ApiError(400, `Provider must be one of: ${FX_PROVIDERS.join(', ')}`);
    $set.provider = input.provider;
  }
  if (input.apiKey !== undefined) $set.apiKeyEnc = String(input.apiKey ?? '').trim() ? encryptSecret(String(input.apiKey).trim()) : null;
  if (input.syncHour !== undefined) {
    const h = Number(input.syncHour);
    if (!Number.isInteger(h) || h < 0 || h > 23) throw new ApiError(400, 'Sync hour must be a whole hour from 0 to 23');
    $set.syncHour = h;
  }
  if (input.staleAfterDays !== undefined) {
    const n = Number(input.staleAfterDays);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw new ApiError(400, 'Out of date after must be a whole number of days from 1 to 365');
    $set.staleAfterDays = n;
  }
  if (input.lockedCodes !== undefined) {
    const raw = Array.isArray(input.lockedCodes) ? input.lockedCodes : String(input.lockedCodes ?? '').split(/[\s,;]+/);
    $set.lockedCodes = [...new Set(raw.map((c) => String(c ?? '').trim().toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c)))];
  }
  const before = publicSettings(await settingsDoc(orgId));
  const provider = ($set.provider ?? before.provider) as FxProvider;
  const hasKey = $set.apiKeyEnc !== undefined ? Boolean($set.apiKeyEnc) : before.hasApiKey;
  if (($set.autoSync ?? before.autoSync) && NEEDS_KEY.includes(provider) && !hasKey) throw new ApiError(400, 'This provider needs an API key before rates can sync');
  if (mongoose.Types.ObjectId.isValid(userId)) $set.updatedBy = oid(userId);
  await ExchangeRateSettings.updateOne({ taskflowOrganizationId: oid(orgId) }, { $set, $setOnInsert: { taskflowOrganizationId: oid(orgId) } }, { upsert: true });
  const after = await getExchangeRateSettings(orgId);
  const { apiKey: _k, ...shown } = input;
  logAudit({ userId, action: 'core.exchange_rate.settings', resourceType: 'exchange_rate', resourceId: orgId, meta: { workspaceId: orgId, before, after, ...(input.apiKey !== undefined ? { apiKeyChanged: true } : {}), sent: shown } });
  return after;
}

// ── Providers ───────────────────────────────────────────────────────────────

const PROVIDER_NAMES: Record<FxProvider, string> = {
  open_er_api: 'open.er-api.com',
  frankfurter: 'Frankfurter (European Central Bank)',
  exchangerate_api: 'ExchangeRate-API',
  openexchangerates: 'Open Exchange Rates',
};

async function getJson(url: string): Promise<Record<string, unknown>> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  } catch (err) {
    throw new ApiError(502, `Could not reach the rate provider: ${(err as Error).message}`);
  }
  if (!res.ok) throw new ApiError(502, `The rate provider answered HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

/** Units of each currency for one unit of the base, from the chosen provider. */
export async function fetchUnitsPerBase(provider: FxProvider, base: string, apiKey?: string | null): Promise<{ units: Record<string, number>; asOf?: string }> {
  const b = encodeURIComponent(base);
  if (provider === 'open_er_api') {
    const j = await getJson(`https://open.er-api.com/v6/latest/${b}`);
    if (j.result !== 'success' || !j.rates) throw new ApiError(502, 'Unexpected answer from open.er-api.com');
    return { units: j.rates as Record<string, number>, asOf: j.time_last_update_utc as string | undefined };
  }
  if (provider === 'frankfurter') {
    const j = await getJson(`https://api.frankfurter.app/latest?from=${b}`);
    if (!j.rates) throw new ApiError(502, 'Unexpected answer from Frankfurter');
    return { units: j.rates as Record<string, number>, asOf: j.date as string | undefined };
  }
  if (!apiKey) throw new ApiError(400, `${PROVIDER_NAMES[provider]} needs an API key`);
  if (provider === 'exchangerate_api') {
    const j = await getJson(`https://v6.exchangerate-api.com/v6/${encodeURIComponent(apiKey)}/latest/${b}`);
    if (j.result !== 'success' || !j.conversion_rates) throw new ApiError(502, 'Unexpected answer from ExchangeRate-API');
    return { units: j.conversion_rates as Record<string, number>, asOf: j.time_last_update_utc as string | undefined };
  }
  // Open Exchange Rates gives rates for one US dollar; turn them into rates for one unit of the base.
  const j = await getJson(`https://openexchangerates.org/api/latest.json?app_id=${encodeURIComponent(apiKey)}`);
  const usd = j.rates as Record<string, number> | undefined;
  const perBase = usd?.[base.toUpperCase()];
  if (!usd || !perBase) throw new ApiError(502, `Open Exchange Rates has no rate for ${base}`);
  return { units: Object.fromEntries(Object.entries(usd).map(([c, u]) => [c, u / perBase])), asOf: j.timestamp ? new Date(Number(j.timestamp) * 1000).toISOString() : undefined };
}

/**
 * Pull today's rates from the workspace's provider and save them against its base currency for one day. Locked
 * currencies keep their hand-set rate. Only active currencies are saved.
 */
export async function syncRates(orgId: string, userId: string | undefined, opts: { effectiveFrom?: Date; activeCodes: string[]; trigger: 'manual' | 'schedule' }) {
  const s = await settingsDoc(orgId);
  const settings = publicSettings(s);
  const base = await baseCurrencyOf(orgId);
  const apiKey = s?.apiKeyEnc ? decryptSecret(s.apiKeyEnc) : null;
  const { units, asOf } = await fetchUnitsPerBase(settings.provider, base, apiKey);
  const rates = ratesFromUnitsPerBase(units, base);
  const effectiveFrom = new Date(opts.effectiveFrom ?? new Date());
  effectiveFrom.setUTCHours(0, 0, 0, 0);
  const locked = new Set(settings.lockedCodes);
  const notes = `Synced from ${PROVIDER_NAMES[settings.provider]}${asOf ? ` (${asOf})` : ''}`;
  let upserted = 0;
  let skipped = 0;
  const details: Array<{ code: string; rate: number }> = [];
  for (const code of opts.activeCodes) {
    const c = code.toUpperCase();
    if (c === base) continue;
    const rate = rates.get(c);
    if (locked.has(c) || !rate) {
      skipped += 1;
      continue;
    }
    await CurrencyExchangeRate.updateOne(
      { taskflowOrganizationId: oid(orgId), currencyCode: c, effectiveFrom },
      { $set: { rate, baseCurrencyCode: base, notes, ...(base === 'USD' ? { rateToUsd: rate } : {}), ...(userId && mongoose.Types.ObjectId.isValid(userId) ? { updatedBy: oid(userId) } : {}) }, ...(base === 'USD' ? {} : { $unset: { rateToUsd: 1 } }) },
      { upsert: true }
    );
    upserted += 1;
    details.push({ code: c, rate });
  }
  await ExchangeRateSettings.updateOne({ taskflowOrganizationId: oid(orgId) }, { $set: { lastSyncAt: new Date(), lastSyncError: null }, $setOnInsert: { taskflowOrganizationId: oid(orgId) } }, { upsert: true });
  logAudit({ userId, action: 'core.exchange_rate.sync', resourceType: 'exchange_rate', resourceId: orgId, meta: { workspaceId: orgId, trigger: opts.trigger, provider: settings.provider, baseCurrencyCode: base, effectiveFrom, upserted, skipped, locked: [...locked] } });
  return { ok: true, provider: PROVIDER_NAMES[settings.provider], baseCurrencyCode: base, effectiveFrom, timeLastUpdateUtc: asOf, upserted, skipped, details };
}

/** How old each latest rate is, and whether it counts as out of date for the workspace. */
export function staleness(effectiveFrom: Date | string | null | undefined, staleAfterDays: number, now: Date = new Date()) {
  if (!effectiveFrom) return { ageDays: null, stale: true };
  const ageDays = ageInDays(effectiveFrom, now);
  return { ageDays, stale: ageDays > staleAfterDays };
}

// ── Daily sync ──────────────────────────────────────────────────────────────

/**
 * Run the daily sync for every workspace that turned it on and whose sync hour has passed today in its own time
 * zone. Each runs once per company-time day; a failure is kept to show on the page.
 */
export async function runDueExchangeRateSyncs(now: Date = new Date(), activeCodesFor: (orgId: string) => Promise<string[]>): Promise<{ ran: number; failed: number }> {
  let ran = 0;
  let failed = 0;
  for (const s of await ExchangeRateSettings.find({ autoSync: true }).lean()) {
    const orgId = String(s.taskflowOrganizationId);
    const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: s.taskflowOrganizationId }).select('timezone').lean();
    const { ymd, minutes } = wallClock(now, zoneOr(company?.timezone));
    if (s.lastSyncDay === ymd || minutes < (s.syncHour ?? 6) * 60) continue;
    // Claim the day first, so two servers don't both sync.
    const claimed = await ExchangeRateSettings.updateOne({ _id: s._id, lastSyncDay: s.lastSyncDay ?? null }, { $set: { lastSyncDay: ymd } });
    if (!claimed.modifiedCount) continue;
    try {
      await syncRates(orgId, undefined, { activeCodes: await activeCodesFor(orgId), trigger: 'schedule', effectiveFrom: now });
      ran += 1;
    } catch (err) {
      failed += 1;
      await ExchangeRateSettings.updateOne({ _id: s._id }, { $set: { lastSyncError: (err as Error).message.slice(0, 300) } });
    }
  }
  return { ran, failed };
}

let timer: NodeJS.Timeout | null = null;
export function startExchangeRateScheduler(activeCodesFor: (orgId: string) => Promise<string[]>): void {
  if (timer || process.env.FX_SYNC_ENABLED === 'false') return;
  const tick = () => runDueExchangeRateSyncs(new Date(), activeCodesFor).catch((err) => console.error('[fx] daily sync', err));
  setTimeout(tick, 90_000);
  timer = setInterval(tick, 10 * 60_000);
}

/**
 * AUT-327: one total in the workspace's base currency for figures kept per currency (ageing, contract and dashboard
 * money). Each currency is converted with the rate in force on the day; `rateDates` says which rate that was, and
 * `missing` lists currencies with no rate, which are left out of the total rather than guessed.
 */
export async function baseTotaller(orgId: string | mongoose.Types.ObjectId, on: Date = new Date()) {
  const fx = await fxFor(orgId);
  const rows = await CurrencyExchangeRate.find({ taskflowOrganizationId: oid(orgId), effectiveFrom: { $lte: on } }).select('currencyCode effectiveFrom').sort({ effectiveFrom: -1 }).lean();
  const latest = new Map<string, Date>();
  for (const r of rows) if (!latest.has(String(r.currencyCode).toUpperCase())) latest.set(String(r.currencyCode).toUpperCase(), r.effectiveFrom as Date);
  return {
    base: fx.base,
    /** Adds up `{ currency, value }` rows (or any number fields given in `keys`) in the base currency. */
    total<K extends string = 'value'>(parts: Array<{ currency: string }>, keys: K[] = ['value' as K]) {
      const sums = Object.fromEntries(keys.map((k) => [k, 0])) as Record<K, number>;
      const rateDates: Record<string, string> = {};
      const missing: string[] = [];
      for (const p of parts) {
        const code = String(p.currency || fx.base).toUpperCase();
        if (code !== fx.base) {
          if (fx.rate(code, on) == null) {
            if (!missing.includes(code)) missing.push(code);
            continue;
          }
          const d = latest.get(code);
          if (d) rateDates[code] = d.toISOString().slice(0, 10);
        }
        for (const k of keys) {
          const v = Number((p as Record<string, unknown>)[k]) || 0;
          const c = code === fx.base ? v : fx.convert(v, code, fx.base, on);
          sums[k] = Math.round((sums[k] + (c ?? 0)) * 100) / 100;
        }
      }
      return { currency: fx.base, ...sums, asOf: on.toISOString().slice(0, 10), rateDates, missing };
    },
  };
}
