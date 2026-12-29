/**
 * The standard lists Core ships (AUT-256): currencies (AUT-257), countries (AUT-258) and states and regions
 * (AUT-259). All three are shared by the whole server; whether a currency is on is still chosen per workspace.
 */
import { TASK_FLOW_PERMISSIONS } from '../../../shared/constants/permissions';
import { Currency } from '../models/currency.model';
import { Country } from '../models/country.model';
import { Region } from '../models/region.model';
import { CoreCompanySettings } from '../models/coreCompanySettings.model';
import { FALLBACK_CURRENCY } from '../baseCurrency';
import { manifestOf, registerDataSet, syncStandardRows, type LoadContext } from './registry';
import currenciesFile from './lists/currencies.json';
import countriesFile from './lists/countries.json';
import regionsFile from './lists/regions.json';
import legacyCurrencies from './legacy/currencies-v0.json';
// Skills (AUT-264) register their own data set.
import '../../resources/skillsLibrary';
// Software end-of-support dates (AUT-272).
import '../../assets/software';

const C = TASK_FLOW_PERMISSIONS.TASKFLOW.CORE;

type Row = Record<string, unknown>;
const rowsOf = (file: { rows: unknown }) => file.rows as Row[];

// ── Currencies ─────────────────────────────────────────────────────────────

/** The 30 currencies shipped before AUT-257, to tell their values from ones people changed. */
const LEGACY_CURRENCIES = new Map(legacyCurrencies.currencies.map((c) => [c.code, c] as const));

/**
 * New currencies start switched off so pickers stay short, except each workspace's base currency (and the default
 * base of workspaces that never set one), which has to be on for amounts to work.
 */
async function currenciesStartingOn(): Promise<Set<string>> {
  const bases = (await CoreCompanySettings.distinct('baseCurrencyCode')) as string[];
  return new Set([FALLBACK_CURRENCY, ...bases.filter(Boolean).map((c) => c.toUpperCase())]);
}

registerDataSet({
  id: 'currencies',
  name: 'Currencies',
  description: 'Every current ISO 4217 currency, with its symbol, decimal places and the countries that use it. New ones start switched off; turn on the ones you use on the Currencies page.',
  scope: 'server',
  permissions: [C.CURRENCY.MANAGE],
  manifest: manifestOf('currencies'),
  count: () => Currency.countDocuments({}),
  async load(ctx: LoadContext) {
    const startOn = await currenciesStartingOn();
    return syncStandardRows(
      {
        model: Currency,
        key: 'code',
        rows: rowsOf(currenciesFile),
        standardFields: ['numeric', 'name', 'symbol', 'narrowSymbol', 'decimalDigits', 'countries', 'countryCodes', 'fund', 'retired'],
        version: manifestOf('currencies').version,
        insertDefaults: (row) => ({ isActive: !row.retired && startOn.has(String(row.code)) }),
        legacy: (doc) => {
          const old = LEGACY_CURRENCIES.get(String(doc.code));
          if (!old) return { standard: false };
          const before: Record<string, unknown> = { name: old.name, symbol: old.symbol, decimalDigits: old.decimal_digits };
          return { standard: true, standardFields: (field, value) => !(field in before) || before[field] === value };
        },
      },
      ctx
    );
  },
});

// ── Countries ──────────────────────────────────────────────────────────────

registerDataSet({
  id: 'countries',
  name: 'Countries',
  description: 'Every ISO 3166-1 country and territory with its codes, other names (UAE, USA, UK), part of the world and currencies. Records save the two-letter code beside the name.',
  scope: 'server',
  permissions: [C.CURRENCY.MANAGE, C.COMPANY.UPDATE],
  manifest: manifestOf('countries'),
  count: () => Country.countDocuments({}),
  load: (ctx) =>
    syncStandardRows(
      {
        model: Country,
        key: 'iso2',
        rows: rowsOf(countriesFile),
        standardFields: ['iso3', 'numeric', 'name', 'otherNames', 'region', 'subregion', 'currencyCode', 'currencyCodes'],
        version: manifestOf('countries').version,
        insertDefaults: () => ({ isActive: true }),
        // Countries were only ever loaded by the seed script, from a spreadsheet: every field is the shipped one.
        legacy: () => ({ standard: true }),
      },
      ctx
    ),
});

// ── States and regions ─────────────────────────────────────────────────────

registerDataSet({
  id: 'regions',
  name: 'States and regions',
  description: 'The states, provinces, emirates and other first-level regions of each country (ISO 3166-2), with the GST state number for Indian states.',
  scope: 'server',
  permissions: [C.CURRENCY.MANAGE, C.COMPANY.UPDATE],
  manifest: manifestOf('regions'),
  large: true,
  count: () => Region.countDocuments({}),
  load: (ctx) =>
    syncStandardRows(
      {
        model: Region,
        key: 'code',
        rows: rowsOf(regionsFile),
        standardFields: ['countryCode', 'name', 'otherNames', 'type', 'gstStateCode'],
        version: manifestOf('regions').version,
        insertDefaults: () => ({ isActive: true }),
      },
      ctx
    ),
});
