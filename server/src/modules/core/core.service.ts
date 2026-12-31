import { isValidTimeZone } from '../../utils/timeZone';
import { Currency } from './models/currency.model';
import { Country } from './models/country.model';
import { Region } from './models/region.model';
import { loadDataSet } from './referenceData/registry';
import { placeCodes, resolveRegion } from './referenceData/places';
import { checkTaxId } from '../../shared/taxIds';
import './referenceData/dataSets';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { CurrencyExchangeRate } from './models/currencyExchangeRate.model';
import {
  PlatformModuleSettings,
  PLATFORM_MODULE_SETTINGS_KEY,
} from './models/platformModuleSettings.model';
import { Organization } from '../organizations/organization.model';
import { currentWorkspaceId, saveWorkspaceOverrides, workspaceOverrides } from '../platformSettings/workspaceSettings';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { baseCurrencyOf, convert, fxFor, getExchangeRateSettings, staleness, syncRates } from './fx.service';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { REGIONAL_KEYS, cleanRegional, regionalFor } from './regional';
import {
  ALWAYS_ON_MODULES,
  TOGGLEABLE_MODULES,
  type EnabledModulesMap,
  type ModuleId,
  type ToggleableModuleId,
  isModuleEnabled,
} from '../../shared/constants/moduleAccess';
import { clearBaseCurrencyCache, FALLBACK_CURRENCY } from './baseCurrency';
import { checkBrandColor } from './brand';

function asDate(value: unknown, fallback = new Date()): Date {
  if (value === null || value === undefined || value === '') return fallback;
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? fallback : d;
}

export async function getCompanySettings(workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const existing = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  // The workspace's name and logo come from the workspace itself, so the two never drift apart (AUT-343).
  if (existing) {
    const ws = await Organization.findById(orgOid).select('name logoUrl').lean();
    return ws ? { ...existing, companyName: ws.name || existing.companyName, logoUrl: ws.logoUrl || undefined } : existing;
  }
  const org = await Organization.findById(orgOid).lean();
  if (!org) throw new ApiError(404, 'Organization not found');
  await CoreCompanySettings.create({
    taskflowOrganizationId: orgOid,
    companyName: org.name,
    logoUrl: (org as { logoUrl?: string }).logoUrl,
    baseCurrencyCode: FALLBACK_CURRENCY,
  });
  const created = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).lean();
  if (!created) throw new ApiError(500, 'Failed to create company settings');
  return created;
}

export async function updateCompanySettings(
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  userId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  // AUT-214: a field this endpoint does not know is refused, never dropped without a word.
  const unknown = Object.keys(input).filter((k) => !COMPANY_FIELDS.has(k) && !COMPANY_READ_ONLY.has(k));
  if (unknown.length) {
    throw new ApiError(400, `Unknown company field${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}. Allowed: ${[...COMPANY_FIELDS].join(', ')}`);
  }
  // Regional formats sent here (dateFormat, or a regional object) are the workspace defaults, as on PUT /core/regional.
  const regionalInput = {
    ...(input.regional && typeof input.regional === 'object' ? (input.regional as Record<string, unknown>) : {}),
    ...Object.fromEntries(REGIONAL_KEYS.filter((k) => input[k] !== undefined).map((k) => [k, input[k]])),
  };
  const regionalSet = cleanRegional(regionalInput);
  const before = (await getCompanySettings(workspaceId)) as unknown as Record<string, unknown>;
  if (Object.keys(regionalSet).length) {
    const regionalBefore = (await regionalFor(orgId, undefined)).workspace;
    await CoreCompanySettings.updateOne({ taskflowOrganizationId: orgOid }, { $set: Object.fromEntries(Object.entries(regionalSet).map(([k, v]) => [`regional.${k}`, v])) });
    logAudit({ userId, action: 'core.company.update', resourceType: 'company', resourceId: orgId, meta: { workspaceId: orgId, changed: Object.keys(regionalSet).map((k) => `regional.${k}`), before: regionalBefore, after: regionalSet } });
  }
  const result = await saveCompanySettings(orgOid, input);
  // AUT-193: who changed which company detail, from what to what.
  const after = result as unknown as Record<string, unknown>;
  const changed = Object.keys(input).filter((k) => (COMPANY_STRING_FIELDS as readonly string[]).includes(k) || k === 'hoursPerDay').filter((k) => k in after || k in before).filter((k) => String(before?.[k] ?? '') !== String(after?.[k] ?? ''));
  if (changed.length) {
    logAudit({
      userId,
      action: 'core.company.update',
      resourceType: 'company',
      resourceId: orgId,
      meta: { workspaceId: orgId, changed, before: Object.fromEntries(changed.map((k) => [k, before?.[k] ?? null])), after: Object.fromEntries(changed.map((k) => [k, after?.[k] ?? null])) },
    });
  }
  return result;
}

const COMPANY_STRING_FIELDS = [
  'companyName',
  'legalName',
  'logoUrl',
  'address',
  'city',
  'postalCode',
  'state',
  'country',
  'taxId',
  'website',
  'baseCurrencyCode',
  'timezone',
  'notes',
  'brandColor',
  'emailFooter',
  'supportEmail',
] as const;
/** What PATCH /core/company changes. */
// taxIdConfirmed: "save anyway" for a tax ID whose format looks wrong (AUT-268); it is not stored.
const COMPANY_FIELDS = new Set<string>([...COMPANY_STRING_FIELDS, ...REGIONAL_KEYS, 'regional', 'hoursPerDay', 'countryCode', 'stateCode', 'taxIdConfirmed']);
/** What GET /core/company returns but nobody sets here; sent back unchanged, it is ignored. */
const COMPANY_READ_ONLY = new Set<string>(['_id', 'id', '__v', 'taskflowOrganizationId', 'createdAt', 'updatedAt']);

/** The company profile with its date format spelled out: the workspace's choice, else its country's (AUT-214). */
export async function companyWithFormats(workspaceId: string | null | undefined, settings: Record<string, unknown>) {
  const { workspace } = await regionalFor(requireWorkspaceId(workspaceId), undefined);
  return { ...settings, dateFormat: workspace.dateFormat, regionalFormats: workspace };
}

async function saveCompanySettings(orgOid: ReturnType<typeof toOrgOid>, input: Record<string, unknown>) {
  const patch: Record<string, unknown> = {};
  const stringFields = COMPANY_STRING_FIELDS;

  for (const key of stringFields) {
    if (input[key] !== undefined) {
      const raw = input[key];
      if (raw === null || raw === '') {
        if (key === 'companyName') throw new ApiError(400, 'Company name is required');
        if (key === 'baseCurrencyCode') patch[key] = 'USD';
        else if (key === 'logoUrl') patch[key] = '';
        else patch[key] = undefined;
      } else {
        const value = String(raw).trim();
        patch[key] = key === 'baseCurrencyCode' ? value.toUpperCase() : value;
      }
    }
  }

  // AUT-258, AUT-259: the country and state codes are saved beside the text, from a code given or the text matched.
  if (['country', 'countryCode', 'state', 'stateCode'].some((k) => input[k] !== undefined)) {
    const existing = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('country countryCode state stateCode').lean();
    const pick = (text: 'country' | 'state', code: 'countryCode' | 'stateCode') => ({
      text: input[text] !== undefined ? patch[text] : existing?.[text],
      // A new text without a new code is matched again; an old code is kept only while its text is.
      code: input[code] !== undefined ? input[code] : input[text] !== undefined ? undefined : existing?.[code],
    });
    const country = pick('country', 'countryCode');
    const state = pick('state', 'stateCode');
    const codes = placeCodes({ country: country.text, countryCode: country.code, region: state.text, regionCode: state.code });
    if (input.countryCode && !codes.countryCode) throw new ApiError(400, `Unknown country code: ${String(input.countryCode).slice(0, 10)}`);
    if (input.stateCode && !codes.regionCode) throw new ApiError(400, 'That state or region is not in the chosen country');
    if (codes.country) patch.country = codes.country;
    if (codes.region) patch.state = codes.region;
    patch.countryCode = codes.countryCode ?? undefined;
    patch.stateCode = codes.regionCode ?? undefined;
  }

  // AUT-268: a tax ID that doesn't look right for the country is refused unless the person chose "save anyway".
  if (typeof patch.taxId === 'string' && input.taxIdConfirmed !== true) {
    const existing = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('countryCode stateCode taxId').lean();
    const country = 'countryCode' in patch ? patch.countryCode : existing?.countryCode;
    // A tax ID saved before the check, sent back unchanged with the rest of the profile, is kept.
    const unchanged = String(existing?.taxId ?? '').trim() === String(patch.taxId).trim();
    const state = 'stateCode' in patch ? patch.stateCode : existing?.stateCode;
    const gstStateCode = country === 'IN' && state ? resolveRegion('IN', state)?.gstStateCode : undefined;
    const r = checkTaxId(country, patch.taxId, { gstStateCode });
    if (!r.ok && !unchanged) throw new ApiError(400, `${r.problem} Check it, or choose Save anyway if it is right.`, { field: 'taxId', reason: 'tax_id_format', label: r.label });
  }

  if (patch.baseCurrencyCode) {
    const code = String(patch.baseCurrencyCode);
    // Saving back the base currency the workspace already has is no change, so it isn't checked again.
    const current = (await CoreCompanySettings.findOne({ taskflowOrganizationId: orgOid }).select('baseCurrencyCode').lean())?.baseCurrencyCode;
    if (code !== 'USD' && code !== current) {
      // AUT-257: most currencies start switched off; choosing one as the base turns it on for this workspace.
      const currency = await Currency.findOne({ code }).lean();
      if (!currency || currency.retired) throw new ApiError(400, `Unknown or withdrawn currency: ${code}`);
      const orgId = String(orgOid);
      if (!(await activeCurrencyCodes(orgId)).includes(code)) {
        const own = (await workspaceOverrides(orgId))?.currencies ?? {};
        await saveWorkspaceOverrides(orgId, { currencies: { ...own, [code]: true } });
      }
    }
  }

  // Any time zone the server knows, by its name (AUT-253): it decides clock-in times and when nightly jobs run.
  if (patch.timezone && !isValidTimeZone(String(patch.timezone))) {
    throw new ApiError(400, `Unknown time zone "${String(patch.timezone).slice(0, 64)}". Use a name like Asia/Karachi or America/Toronto`);
  }

  // The company brand (AUT-247): a readable accent colour, a short footer and a real address.
  if (patch.brandColor) patch.brandColor = checkBrandColor(String(patch.brandColor));
  if (patch.emailFooter && String(patch.emailFooter).length > 500) throw new ApiError(400, 'The email footer is at most 500 characters');
  if (patch.supportEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(patch.supportEmail))) throw new ApiError(400, 'The support email is not a valid address');

  if (patch.logoUrl) {
    const url = String(patch.logoUrl);
    if (!url.startsWith('/') && !/^https?:\/\//i.test(url)) {
      throw new ApiError(400, 'logoUrl must be a path or http(s) URL');
    }
  }

  const orgPatch: Record<string, unknown> = {};
  if (patch.companyName) orgPatch.name = patch.companyName;
  if (input.logoUrl !== undefined) {
    orgPatch.logoUrl = patch.logoUrl === '' ? undefined : patch.logoUrl;
  }
  if (Object.keys(orgPatch).length > 0) {
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, 1> = {};
    for (const [k, v] of Object.entries(orgPatch)) {
      if (v === undefined) $unset[k] = 1;
      else $set[k] = v;
    }
    const update: Record<string, unknown> = {};
    if (Object.keys($set).length) update.$set = $set;
    if (Object.keys($unset).length) update.$unset = $unset;
    await Organization.findByIdAndUpdate(orgOid, update);
  }

  // Persist empty logoUrl as unset on company settings
  const companyUpdate: Record<string, unknown> = { $set: { ...patch } };
  const unset: Record<string, 1> = {};
  if (patch.logoUrl === '') {
    delete (companyUpdate.$set as Record<string, unknown>).logoUrl;
    unset.logoUrl = 1;
  }
  // Hours in a working day (AUT-244): empty goes back to the HR weekly hours; quarter hours from 1 to 24.
  if (input.hoursPerDay !== undefined) {
    if (input.hoursPerDay === null || input.hoursPerDay === '') unset.hoursPerDay = 1;
    else {
      const h = Number(input.hoursPerDay);
      if (!Number.isFinite(h) || h < 1 || h > 24 || Math.round(h * 4) !== h * 4) throw new ApiError(400, 'Hours in a working day must be from 1 to 24, in quarter hours, such as 7.5');
      (companyUpdate.$set as Record<string, unknown>).hoursPerDay = h;
    }
  }
  // A brand value sent empty goes back to the product's (AUT-247).
  for (const k of ['brandColor', 'emailFooter', 'supportEmail'] as const) {
    if (input[k] !== undefined && (input[k] === null || input[k] === '')) {
      delete (companyUpdate.$set as Record<string, unknown>)[k];
      unset[k] = 1;
    }
  }
  // A cleared state, or a code that no longer applies, is removed (AUT-258, AUT-259).
  for (const k of ['state', 'countryCode', 'stateCode'] as const) {
    if (k in patch && patch[k] === undefined) {
      delete (companyUpdate.$set as Record<string, unknown>)[k];
      unset[k] = 1;
    }
  }
  if (Object.keys(unset).length) companyUpdate.$unset = unset;

  const updated = await CoreCompanySettings.findOneAndUpdate(
    { taskflowOrganizationId: orgOid },
    companyUpdate,
    { new: true, upsert: true, setDefaultsOnInsert: true }
  ).lean();
  // New records read the base currency from a short cache (AUT-240): drop it so they see the change at once.
  clearBaseCurrencyCache(orgOid);

  if (!updated) {
    // upsert with only $set may miss required companyName on first insert
    const org = await Organization.findById(orgOid).lean();
    if (!org) throw new ApiError(404, 'Organization not found');
    const created = await CoreCompanySettings.create({
      taskflowOrganizationId: orgOid,
      companyName: String(patch.companyName ?? org.name),
      ...patch,
      baseCurrencyCode: String(patch.baseCurrencyCode ?? FALLBACK_CURRENCY),
    });
    clearBaseCurrencyCache(orgOid);
    return created.toObject();
  }

  return updated;
}

/**
 * Currencies with whether each is active for the workspace (AUT-191): the workspace's own choice, else the server's.
 * With no workspace given, the workspace of the request in hand.
 */
export async function listCurrencies(opts?: { activeOnly?: boolean }, orgId: string | null | undefined = currentWorkspaceId()) {
  const own = (await workspaceOverrides(orgId ?? undefined))?.currencies ?? {};
  const all = (await Currency.find({}).sort({ code: 1 }).lean()).map((c) => (typeof own[c.code] === 'boolean' ? { ...c, isActive: own[c.code] } : c));
  return opts?.activeOnly ? all.filter((c) => c.isActive) : all;
}

/** The codes of the currencies that are active for a workspace (AUT-191). */
export async function activeCurrencyCodes(orgId: string | null | undefined = currentWorkspaceId()): Promise<string[]> {
  return (await listCurrencies({ activeOnly: true }, orgId)).map((c) => c.code);
}

/**
 * Add the standard currencies that aren't in the database yet (AUT-97), through the standard lists loader (AUT-256).
 * Existing ones keep their details and whether they are active; new ones start switched off except base currencies
 * (AUT-257). Updating existing currencies is done from Core → Standard lists by a platform administrator.
 */
export async function loadStandardCurrencies(userId?: string): Promise<{ added: number }> {
  const r = await loadDataSet('currencies', { id: userId ?? '', permissions: [] }, undefined, undefined, { skipPermission: true, addOnly: true });
  return { added: r.added };
}

/**
 * Turn a currency on or off. With a workspace, only for that workspace (AUT-191); without one, the server's
 * default, which only a platform administrator changes (the route checks).
 */
export async function setCurrencyActive(code: string, isActive: boolean, opts: { orgId?: string; userId?: string } = {}) {
  const normalized = code.trim().toUpperCase();
  if (opts.orgId) {
    const currency = await Currency.findOne({ code: normalized }).lean();
    if (!currency) throw new ApiError(404, 'Currency not found');
    const before = (await listCurrencies({}, opts.orgId)).find((c) => c.code === normalized)?.isActive ?? currency.isActive;
    const own = (await workspaceOverrides(opts.orgId))?.currencies ?? {};
    await saveWorkspaceOverrides(opts.orgId, { currencies: { ...own, [normalized]: isActive } }, opts.userId);
    logAudit({ userId: opts.userId, action: 'core.currency.update', resourceType: 'currency', resourceId: normalized, meta: { scope: 'workspace', workspaceId: opts.orgId, before: { isActive: before }, after: { isActive } } });
    return { ...currency, isActive };
  }
  const prior = await Currency.findOne({ code: normalized }).select('isActive').lean();
  const updated = await Currency.findOneAndUpdate(
    { code: normalized },
    { $set: { isActive } },
    { new: true }
  ).lean();
  if (!updated) throw new ApiError(404, 'Currency not found');
  logAudit({ userId: opts.userId, action: 'core.currency.update', resourceType: 'currency', resourceId: normalized, meta: { scope: 'install', before: { isActive: prior?.isActive }, after: { isActive } } });
  return updated;
}

export async function listCountries(opts?: { activeOnly?: boolean }) {
  const filter: Record<string, unknown> = {};
  if (opts?.activeOnly) Object.assign(filter, { isActive: true, retired: { $ne: true } });
  return Country.find(filter).sort({ name: 1 }).lean();
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * States and regions of a country (AUT-259), searched on the server: a country can have hundreds. Matches the start
 * of the name, another name or the code.
 */
export async function listRegions(opts: { country?: string; q?: string; limit?: number }) {
  const country = String(opts.country ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(country)) throw new ApiError(400, 'Choose a country first');
  const filter: Record<string, unknown> = { countryCode: country, isActive: true, retired: { $ne: true } };
  const q = String(opts.q ?? '').trim().slice(0, 60);
  if (q) {
    const starts = new RegExp(`^${escapeRegex(q)}`, 'i');
    filter.$or = [{ name: starts }, { otherNames: starts }, { code: new RegExp(`^${country}-${escapeRegex(q)}`, 'i') }, { name: new RegExp(`\\b${escapeRegex(q)}`, 'i') }];
  }
  const limit = Math.min(Math.max(Number(opts.limit) || 100, 1), 500);
  return Region.find(filter).select('countryCode code name otherNames type gstStateCode').sort({ name: 1 }).limit(limit).lean();
}

/**
 * One row per active currency: its latest rate against the workspace's base currency (AUT-194), how old it is and
 * whether it counts as out of date. Rows saved before AUT-194, or before a change of base, are read through the base.
 */
export async function listLatestExchangeRates(workspaceId: string | null | undefined) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const [rows, fx, settings, currencies] = await Promise.all([
    CurrencyExchangeRate.find({ taskflowOrganizationId: orgOid }).sort({ currencyCode: 1, effectiveFrom: -1 }).lean(),
    fxFor(orgOid),
    getExchangeRateSettings(orgId),
    listCurrencies({ activeOnly: true }, orgId),
  ]);
  const latestByCode = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!latestByCode.has(row.currencyCode)) latestByCode.set(row.currencyCode, row);
  const locked = new Set(settings.lockedCodes);
  const now = new Date();
  return currencies.map((c) => {
    if (c.code === fx.base) {
      return { currencyCode: c.code, name: c.name, symbol: c.symbol, baseCurrencyCode: fx.base, rate: 1, rateToUsd: fx.rate('USD') ? 1 / (fx.rate('USD') as number) : null, effectiveFrom: null, notes: 'Base currency', isImplied: true, locked: false, ageDays: null, stale: false };
    }
    const row = latestByCode.get(c.code);
    const rate = row ? fx.rate(c.code, now) : null;
    const usd = fx.rate('USD', now);
    return {
      currencyCode: c.code,
      name: c.name,
      symbol: c.symbol,
      baseCurrencyCode: fx.base,
      rate,
      // Kept for older screens: the same rate, as USD.
      rateToUsd: rate !== null && usd ? Math.round((rate / usd) * 1e10) / 1e10 : null,
      effectiveFrom: row?.effectiveFrom ?? null,
      notes: row?.notes,
      isImplied: false,
      locked: locked.has(c.code),
      ...staleness(row?.effectiveFrom, settings.staleAfterDays, now),
      _id: row?._id,
    };
  });
}

/** Day-wise ROE records (not one row per currency). */
export async function listExchangeRateRecords(
  workspaceId: string | null | undefined,
  opts?: {
    from?: string;
    to?: string;
    code?: string;
    name?: string;
    country?: string;
    page?: number;
    limit?: number;
  }
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);

  const filter: Record<string, unknown> = { taskflowOrganizationId: orgOid };
  if (opts?.code?.trim()) {
    filter.currencyCode = opts.code.trim().toUpperCase();
  }
  if (opts?.from || opts?.to) {
    const range: Record<string, Date> = {};
    if (opts.from) {
      const d = asDate(opts.from);
      d.setUTCHours(0, 0, 0, 0);
      range.$gte = d;
    }
    if (opts.to) {
      const d = asDate(opts.to);
      d.setUTCHours(23, 59, 59, 999);
      range.$lte = d;
    }
    filter.effectiveFrom = range;
  }

  let rates = await CurrencyExchangeRate.find(filter).sort({ effectiveFrom: -1, currencyCode: 1 }).lean();

  const codes = [...new Set(rates.map((r) => r.currencyCode))];
  const currencies = await Currency.find({ code: { $in: codes } }).lean();
  const byCode = new Map(currencies.map((c) => [c.code, c]));

  const nameQ = opts?.name?.trim().toLowerCase() ?? '';
  const countryQ = opts?.country?.trim().toLowerCase() ?? '';

  let enriched = rates.map((r) => {
    const c = byCode.get(r.currencyCode);
    return {
      _id: String(r._id),
      currencyCode: r.currencyCode,
      name: c?.name ?? r.currencyCode,
      symbol: c?.symbol ?? '',
      countries: c?.countries ?? [],
      rate: r.rate ?? r.rateToUsd ?? null,
      baseCurrencyCode: r.baseCurrencyCode ?? 'USD',
      rateToUsd: r.rateToUsd ?? (r.baseCurrencyCode === 'USD' ? r.rate : null) ?? null,
      effectiveFrom: r.effectiveFrom,
      notes: r.notes,
      updatedAt: r.updatedAt,
    };
  });

  if (nameQ) {
    enriched = enriched.filter(
      (r) => r.name.toLowerCase().includes(nameQ) || r.currencyCode.toLowerCase().includes(nameQ)
    );
  }
  if (countryQ) {
    enriched = enriched.filter((r) =>
      (r.countries ?? []).some((country) => country.toLowerCase().includes(countryQ))
    );
  }

  const page = Math.max(1, Number(opts?.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(opts?.limit) || 20));
  const total = enriched.length;
  const start = (page - 1) * limit;
  const items = enriched.slice(start, start + limit);

  return {
    items,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

export async function deleteExchangeRate(
  workspaceId: string | null | undefined,
  id: string,
  userId?: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const deleted = await CurrencyExchangeRate.findOneAndDelete({
    _id: id,
    taskflowOrganizationId: orgOid,
  }).lean();
  if (!deleted) throw new ApiError(404, 'Exchange rate record not found');
  logAudit({ userId, action: 'core.exchange_rate.delete', resourceType: 'exchange_rate', resourceId: String(deleted._id), meta: { workspaceId: orgId, currencyCode: deleted.currencyCode, effectiveFrom: deleted.effectiveFrom, before: { rate: deleted.rate ?? deleted.rateToUsd, baseCurrencyCode: deleted.baseCurrencyCode ?? 'USD' } } });
  return { ok: true };
}

/**
 * Pull today's rates from the workspace's chosen provider (AUT-194), against its base currency. Locked currencies
 * keep their hand-set rate.
 */
export async function syncExchangeRatesFromInternet(
  workspaceId: string | null | undefined,
  userId: string,
  opts?: { effectiveFrom?: string }
) {
  const orgId = requireWorkspaceId(workspaceId);
  return syncRates(orgId, userId, {
    activeCodes: await activeCurrencyCodes(orgId),
    effectiveFrom: opts?.effectiveFrom ? asDate(opts.effectiveFrom, new Date()) : undefined,
    trigger: 'manual',
  });
}

/**
 * Set a rate by hand for a day (AUT-194): `rate` is how many units of the workspace's base currency one unit of
 * the currency is worth. `rateToUsd` is still taken, from older screens and scripts, and saved as a rate against USD.
 */
export async function setExchangeRate(
  workspaceId: string | null | undefined,
  code: string,
  input: Record<string, unknown>,
  userId: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const currencyCode = code.trim().toUpperCase();
  const base = await baseCurrencyOf(orgOid);

  const legacy = input.rate === undefined && input.rateToUsd !== undefined;
  const pivot = legacy ? 'USD' : base;
  if (currencyCode === pivot) {
    throw new ApiError(400, `${pivot} is the base currency, so its rate is always 1`);
  }

  const currency = await Currency.findOne({ code: currencyCode }).lean();
  if (!currency) throw new ApiError(404, 'Currency not found in catalog');

  const rate = Number(legacy ? input.rateToUsd : input.rate);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new ApiError(400, `The rate must be a positive number (how many ${pivot} one ${currencyCode} is worth)`);
  }

  const effectiveFrom = asDate(input.effectiveFrom, new Date());
  // Normalize to start of day UTC for uniqueness stability
  effectiveFrom.setUTCHours(0, 0, 0, 0);

  const filter = { taskflowOrganizationId: orgOid, currencyCode, effectiveFrom };
  const prior = await CurrencyExchangeRate.findOne(filter).lean();
  const doc = await CurrencyExchangeRate.findOneAndUpdate(
    filter,
    {
      $set: {
        rate,
        baseCurrencyCode: pivot,
        notes: input.notes != null ? String(input.notes) : undefined,
        updatedBy: userId,
        ...(pivot === 'USD' ? { rateToUsd: rate } : {}),
      },
      ...(pivot === 'USD' ? {} : { $unset: { rateToUsd: 1 } }),
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  ).lean();

  logAudit({
    userId,
    action: 'core.exchange_rate.set',
    resourceType: 'exchange_rate',
    resourceId: String(doc?._id ?? ''),
    meta: { workspaceId: orgId, currencyCode, effectiveFrom, before: prior ? { rate: prior.rate ?? prior.rateToUsd, baseCurrencyCode: prior.baseCurrencyCode ?? 'USD' } : null, after: { rate, baseCurrencyCode: pivot } },
  });
  return doc;
}

export async function getExchangeRateHistory(
  workspaceId: string | null | undefined,
  code: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const currencyCode = code.trim().toUpperCase();
  return CurrencyExchangeRate.find({ taskflowOrganizationId: orgOid, currencyCode })
    .sort({ effectiveFrom: -1 })
    .lean();
}

/**
 * Convert an amount in `currencyCode` to USD with the rate in force on `asOf` (AUT-194: through the base currency).
 */
export async function toUsd(
  workspaceId: string | null | undefined,
  amount: number,
  currencyCode: string,
  asOf?: Date
) {
  const code = currencyCode.trim().toUpperCase();
  if (code === 'USD') return amount;
  const orgId = requireWorkspaceId(workspaceId);
  const usd = await convert(orgId, amount, code, 'USD', asOf ?? new Date());
  if (usd === null) throw new ApiError(400, `No exchange rate for ${code}`);
  return Math.round(usd * 100) / 100;
}

// ── Platform-wide module enable/disable ──────────────────────────────────────

let moduleFlagsCache: { map: EnabledModulesMap; at: number } | null = null;
const MODULE_FLAGS_CACHE_MS = 5_000;

export function invalidatePlatformModuleCache() {
  moduleFlagsCache = null;
}

function mapFromDoc(enabledModules: unknown): EnabledModulesMap {
  const out: EnabledModulesMap = {};
  for (const id of TOGGLEABLE_MODULES) {
    out[id] = true;
  }
  if (!enabledModules) return out;

  const raw =
    enabledModules instanceof Map
      ? Object.fromEntries(enabledModules.entries())
      : (enabledModules as Record<string, boolean>);

  for (const id of TOGGLEABLE_MODULES) {
    if (raw[id] === false) out[id] = false;
    else if (raw[id] === true) out[id] = true;
  }
  for (const id of ALWAYS_ON_MODULES) {
    out[id] = true;
  }
  return out;
}

/**
 * The one module settings document, created on first use. An atomic upsert, so requests arriving together on a new
 * database all succeed instead of the losers failing with E11000 (AUT-81). If two upserts still collide on the
 * unique key, the other request has just created it, so read it back.
 */
async function loadOrCreateModuleSettings() {
  const query = { key: PLATFORM_MODULE_SETTINGS_KEY };
  try {
    return await PlatformModuleSettings.findOneAndUpdate(
      query,
      { $setOnInsert: { key: PLATFORM_MODULE_SETTINGS_KEY, enabledModules: {} } },
      { upsert: true, new: true }
    ).lean();
  } catch (err) {
    if ((err as { code?: number }).code !== 11000) throw err;
    return PlatformModuleSettings.findOne(query).lean();
  }
}

/** The server's module switches: the defaults every workspace starts from (AUT-191). */
export async function getInstallEnabledModules(): Promise<EnabledModulesMap> {
  const now = Date.now();
  if (moduleFlagsCache && now - moduleFlagsCache.at < MODULE_FLAGS_CACHE_MS) {
    return moduleFlagsCache.map;
  }

  const doc = await loadOrCreateModuleSettings();

  const map = mapFromDoc(doc?.enabledModules);
  moduleFlagsCache = { map, at: now };
  return map;
}

/**
 * The modules that are on for a workspace: its own switches over the server's (AUT-191). With no workspace given,
 * the workspace of the request in hand; outside a request, the server's.
 */
export async function getPlatformEnabledModules(orgId: string | null | undefined = currentWorkspaceId()): Promise<EnabledModulesMap> {
  const install = await getInstallEnabledModules();
  const own = await workspaceOverrides(orgId ?? undefined);
  if (!own || !Object.keys(own.enabledModules).length) return install;
  const out = { ...install };
  for (const id of TOGGLEABLE_MODULES) if (typeof own.enabledModules[id] === 'boolean') out[id] = own.enabledModules[id];
  for (const id of ALWAYS_ON_MODULES) out[id] = true;
  return out;
}

export async function isPlatformModuleEnabled(moduleId: ModuleId): Promise<boolean> {
  const map = await getPlatformEnabledModules();
  return isModuleEnabled(moduleId, map);
}

export async function updatePlatformEnabledModules(
  input: Record<string, unknown>,
  userId: string,
  /** A workspace's own switches (AUT-191); without one, the server's. */
  opts: { orgId?: string } = {}
): Promise<EnabledModulesMap> {
  const patch: Record<string, boolean> = {};
  const source =
    input.enabledModules && typeof input.enabledModules === 'object'
      ? (input.enabledModules as Record<string, unknown>)
      : input;

  for (const id of TOGGLEABLE_MODULES) {
    if (source[id] === undefined) continue;
    patch[id] = Boolean(source[id]);
  }

  if (Object.keys(patch).length === 0) {
    throw new ApiError(400, 'No toggleable module flags provided');
  }

  // Reject attempts to disable always-on modules if sent
  for (const id of ALWAYS_ON_MODULES) {
    if (source[id] === false) {
      throw new ApiError(400, `Module "${id}" cannot be disabled`);
    }
  }

  const existing = await getPlatformEnabledModules(opts.orgId ?? null);
  if (opts.orgId) {
    const own = (await workspaceOverrides(opts.orgId))?.enabledModules ?? {};
    const after = { ...own, ...patch };
    await saveWorkspaceOverrides(opts.orgId, { enabledModules: after }, userId);
    logAudit({ userId, action: 'core.modules.update', resourceType: 'core', resourceId: opts.orgId, meta: { scope: 'workspace', workspaceId: opts.orgId, before: Object.fromEntries(Object.keys(patch).map((k) => [k, existing[k as keyof EnabledModulesMap] !== false])), after: patch } });
    return getPlatformEnabledModules(opts.orgId);
  }
  const next: Record<ToggleableModuleId, boolean> = {} as Record<ToggleableModuleId, boolean>;
  for (const id of TOGGLEABLE_MODULES) {
    next[id] = patch[id] !== undefined ? patch[id] : existing[id] !== false;
  }

  await PlatformModuleSettings.findOneAndUpdate(
    { key: PLATFORM_MODULE_SETTINGS_KEY },
    {
      $set: {
        enabledModules: next,
        updatedBy: userId,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  invalidatePlatformModuleCache();
  logAudit({ userId, action: 'core.modules.update', resourceType: 'core', meta: { scope: 'install', before: Object.fromEntries(Object.keys(patch).map((k) => [k, existing[k as keyof EnabledModulesMap] !== false])), after: patch } });
  return getInstallEnabledModules();
}
