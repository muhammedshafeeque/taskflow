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
    const policy = defaultSlaPolicyId ? await SlaPolicy.findOne({ _id: defaultSlaPolicyId, taskflowOrganizationId: org }).select('name enabled targets needsReview').lean() : null;
    if (policy && policy.enabled !== false && policy.targets.length) {
      // AUT-252: a policy the system made needs a person to confirm its targets.
      if (policy.needsReview) return { status: 'warning', message: `The default SLA policy "${policy.name}" was made by the system and nobody has confirmed its targets yet.`, link: '/service/sla' };
      return { status: 'ok' };
    }
    if (policy) return { status: 'missing', message: `The default SLA policy ${policy.enabled === false ? 'is turned off' : 'has no targets'}, ${effect}`, link: '/service/sla' };
    if (!(await SlaPolicy.exists({ taskflowOrganizationId: org }))) return { status: 'missing', message: `There is no SLA policy, ${effect} Create one, then choose it in Service settings.`, link: '/service/sla' };
    return { status: 'missing', message: `No default SLA policy is chosen, ${effect}` };
  },
});

/** AUT-252: any enabled policy the system made that nobody has confirmed. */
registerSetupCheck({
  id: 'service.sla_review',
  module: 'service',
  label: 'SLA policies to review',
  link: '/service/sla',
  permissions: [TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE.SLA.MANAGE],
  async run(orgId) {
    const rows = await SlaPolicy.find({ taskflowOrganizationId: toOrgOid(orgId), enabled: true, needsReview: true }).select('name').lean();
    return rows.length
      ? { status: 'warning', message: `Not reviewed yet: ${rows.map((r) => r.name).join(', ')}. The system made ${rows.length === 1 ? 'it' : 'them'} with default targets; confirm or change them.` }
      : { status: 'ok' };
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

/** AUT-250: support mailboxes that are paused or failing quietly stop turning emails into tickets. */
registerSetupCheck({
  id: 'service.mailboxes',
  module: 'service',
  label: 'Support mailboxes',
  link: '/service/settings',
  permissions: [TASK_FLOW_PERMISSIONS.TASKFLOW.SERVICE.MAILBOX.MANAGE],
  async run(orgId) {
    const { SupportMailbox } = await import('./models/supportMailbox.model');
    const rows = await SupportMailbox.find({ taskflowOrganizationId: toOrgOid(orgId), active: true }).select('address pausedAt failures smtp').lean();
    if (!rows.length) return { status: 'ok', message: 'No support mailbox is set up, so emails don’t become tickets.' };
    const paused = rows.filter((r) => r.pausedAt).map((r) => r.address);
    if (paused.length) return { status: 'missing', message: `Paused after repeated failures: ${paused.join(', ')}. Fix and save it to resume.` };
    const failing = rows.filter((r) => (r.failures ?? 0) > 0).map((r) => r.address);
    if (failing.length) return { status: 'warning', message: `The last check failed for ${failing.join(', ')}.` };
    const noSmtp = rows.filter((r) => !r.smtp?.host).map((r) => r.address);
    if (noSmtp.length) return { status: 'warning', message: `${noSmtp.join(', ')} has no outgoing server, so replies are sent from the server’s address instead.` };
    return { status: 'ok' };
  },
});
