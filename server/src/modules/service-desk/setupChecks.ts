import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { toOrgOid } from '../crm/crmWorkspace';
import { registerSetupCheck } from '../core/setupRegistry';
import { getServiceSettings } from './desk.service';
import { SlaPolicy } from './models/slaPolicy.model';

const permissions = [TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE.SETTINGS.MANAGE];

registerSetupCheck({
  id: 'service.default_sla',
  module: 'service',
  label: 'Default SLA policy',
  link: '/service/settings',
  permissions,
  async run(orgId) {
    const effect = 'so new tickets get no due times, breach alerts or automatic escalation.';
    const org = toOrgOid(orgId);
    const { defaultSlaPolicyId } = await getServiceSettings(orgId);
    const policy = defaultSlaPolicyId ? await SlaPolicy.findOne({ _id: defaultSlaPolicyId, taskflowOrganizationId: org }).select('enabled targets').lean() : null;
    if (policy && policy.enabled !== false && policy.targets.length) return { status: 'ok' };
    if (policy) return { status: 'missing', message: `The default SLA policy ${policy.enabled === false ? 'is turned off' : 'has no targets'}, ${effect}`, link: '/service/sla' };
    if (!(await SlaPolicy.exists({ taskflowOrganizationId: org }))) return { status: 'missing', message: `There is no SLA policy, ${effect} Create one, then choose it in Service settings.`, link: '/service/sla' };
    return { status: 'missing', message: `No default SLA policy is chosen, ${effect}` };
  },
});

registerSetupCheck({
  id: 'service.support_levels',
  module: 'service',
  label: 'Support levels',
  link: '/service/settings',
  permissions,
  async run(orgId) {
    const { escalation } = await getServiceSettings(orgId);
    return escalation.levels.length ? { status: 'ok' } : { status: 'warning', message: 'No support levels are set, so tickets cannot be escalated.' };
  },
});
