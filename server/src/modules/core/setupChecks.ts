import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { emailSendingEnabled } from '../../services/email.service';
import { toOrgOid } from '../crm/crmWorkspace';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { activeCurrencyCodes, listLatestExchangeRates } from './core.service';
import { listLegalEntities, missingDetails } from './legalEntity.service';
import { registerSetupCheck } from './setupRegistry';
import { env } from '../../config/env';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
const company = (orgId: string) => CoreCompanySettings.findOne({ taskflowOrganizationId: toOrgOid(orgId) }).lean();

registerSetupCheck({
  id: 'core.company',
  module: 'core',
  label: 'Company profile',
  link: '/core/company',
  permissions: [T.CORE.COMPANY.UPDATE],
  async run(orgId) {
    const c = await company(orgId);
    // The page creates a record with just the name when it is first opened, so look at what was filled in.
    const empty = ([['address', 'address'], ['country', 'country'], ['timezone', 'time zone']] as const).filter(([key]) => !c?.[key]?.trim()).map(([, name]) => name);
    return empty.length ? { status: 'missing', message: `Not filled in yet: ${empty.join(', ')}.` } : { status: 'ok' };
  },
});

registerSetupCheck({
  id: 'core.entities',
  module: 'core',
  label: 'Legal entities',
  link: '/core/company',
  permissions: [T.CORE.COMPANY.UPDATE],
  // AUT-195: invoices, payslips and purchase orders print the issuing entity's details.
  async run(orgId) {
    const entities = await listLegalEntities(orgId);
    if (!entities.length) return { status: 'missing', message: 'No legal entity yet. Fill in the company profile, then add its legal and bank details.' };
    const gaps = entities.map((e) => ({ name: e.name, missing: missingDetails(e as never) })).filter((g) => g.missing.length);
    if (!gaps.length) return { status: 'ok' };
    return { status: 'missing', message: gaps.slice(0, 3).map((g) => `${g.name}: ${g.missing.join(', ')}`).join('. ') + '.' };
  },
});

registerSetupCheck({
  id: 'core.currencies',
  module: 'core',
  label: 'Currencies',
  link: '/core/currencies',
  permissions: [T.CORE.CURRENCY.MANAGE],
  async run(orgId) {
    const active = await activeCurrencyCodes(orgId);
    if (!active.length) return { status: 'missing', message: 'No currency is active, so screens with amounts have nothing to choose from.' };
    const base = (await company(orgId))?.baseCurrencyCode;
    if (base && !active.includes(base)) return { status: 'warning', message: `The company's base currency, ${base}, is not active.` };
    return { status: 'ok' };
  },
});

registerSetupCheck({
  id: 'core.exchange_rates',
  module: 'core',
  label: 'Exchange rates',
  link: '/core/exchange-rates',
  permissions: [T.CORE.EXCHANGE_RATE.MANAGE],
  // AUT-194: amounts in another currency can't be converted without a rate, and an old rate gives wrong totals.
  async run(orgId) {
    const rows = (await listLatestExchangeRates(orgId)).filter((r) => !r.isImplied);
    const missing = rows.filter((r) => r.rate === null).map((r) => r.currencyCode);
    if (missing.length) return { status: 'missing', message: `No rate yet for ${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` and ${missing.length - 5} more` : ''}.` };
    const old = rows.filter((r) => r.stale).map((r) => r.currencyCode);
    if (old.length) return { status: 'warning', message: `Out of date: ${old.slice(0, 5).join(', ')}${old.length > 5 ? ` and ${old.length - 5} more` : ''}. Sync or update them, or turn on the daily sync.` };
    return { status: 'ok' };
  },
});

registerSetupCheck({
  id: 'core.email',
  module: 'core',
  label: 'Email sending',
  link: null,
  permissions: [T.PLATFORM.SETTINGS.MANAGE],
  run: async () =>
    emailSendingEnabled()
      ? { status: 'ok' }
      : { status: 'missing', message: 'No email service is turned on, so invitations, password resets and alerts are not emailed. It is set in the server configuration (SMTP, Azure Graph, SendGrid or ByteMail).' },
});

/** AUT-248: the addresses links and callbacks are built from, so an admin can see what the server uses. */
registerSetupCheck({
  id: 'core.addresses',
  module: 'core',
  label: 'App and API addresses',
  link: null,
  permissions: [T.PLATFORM.SETTINGS.MANAGE],
  run: async () => {
    const local = (u: string) => /\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(u);
    const where = `Links use ${env.appUrl || '(not set)'}; webhooks and sign-in callbacks use ${env.apiPublicUrl || '(not set)'}.`;
    if (!env.appUrl || local(env.appUrl) || local(env.apiPublicUrl)) {
      return { status: 'warning', message: `${where} A local address only works on this computer: set APP_URL (and API_PUBLIC_URL when the API has its own address) in the server configuration.` };
    }
    return { status: 'ok', message: where };
  },
});

registerSetupCheck({
  id: 'core.reference_data',
  module: 'core',
  label: 'Standard lists',
  link: '/core/standard-lists',
  // Countries, currencies and regions are shared by the whole server (AUT-256).
  permissions: [T.PLATFORM.SETTINGS.MANAGE],
  async run() {
    const { allDataSets, loadedState } = await import('./referenceData/registry');
    await import('./referenceData/dataSets');
    const missing: string[] = [];
    const notFromFile: string[] = [];
    const outdated: string[] = [];
    for (const def of allDataSets().filter((d) => d.scope === 'server')) {
      const state = await loadedState(def);
      if (!state) ((await def.count()) ? notFromFile : missing).push(def.name.toLowerCase());
      else if (state.version !== def.manifest.version) outdated.push(def.name.toLowerCase());
    }
    if (missing.length) return { status: 'missing', message: `Not loaded yet: ${missing.join(', ')}. Forms that use them have nothing to choose from.` };
    if (notFromFile.length) return { status: 'warning', message: `Loaded before the shipped lists, with no source or version: ${notFromFile.join(', ')}. Update them to get the complete list.` };
    if (outdated.length) return { status: 'warning', message: `A newer version is shipped: ${outdated.join(', ')}.` };
    return { status: 'ok' };
  },
});
