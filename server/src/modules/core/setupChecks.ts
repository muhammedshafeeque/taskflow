import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { emailSendingEnabled } from '../../services/email.service';
import { toOrgOid } from '../crm/crmWorkspace';
import { CoreCompanySettings } from './models/coreCompanySettings.model';
import { Currency } from './models/currency.model';
import { registerSetupCheck } from './setupRegistry';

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
  id: 'core.currencies',
  module: 'core',
  label: 'Currencies',
  link: '/core/currencies',
  permissions: [T.CORE.CURRENCY.MANAGE],
  async run(orgId) {
    if (!(await Currency.exists({ isActive: true }))) return { status: 'missing', message: 'No currency is active, so screens with amounts have nothing to choose from.' };
    const base = (await company(orgId))?.baseCurrencyCode;
    if (base && !(await Currency.exists({ code: base, isActive: true }))) return { status: 'warning', message: `The company's base currency, ${base}, is not active.` };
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
