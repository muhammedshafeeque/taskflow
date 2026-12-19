import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { registerSetupCheck } from '../core/setupRegistry';
import { reviewers } from './guard.service';

const G = TASK_FLOW_PERMISSIONS.TASKFLOW.GUARD;

registerSetupCheck({
  id: 'guard.reviewers',
  module: 'core',
  label: 'Control guard reviewers',
  link: '/roles',
  permissions: [G.MANAGE],
  async run(orgId) {
    const all = await reviewers(orgId);
    const short = ([[G.FINANCE, 'money alerts'], [G.ACCESS, 'access alerts']] as const).filter(([p]) => all.filter((v) => userHasPermission(v.permissions, p)).length < 2).map(([, what]) => what);
    return short.length ? { status: 'warning', message: `Fewer than two people can review ${short.join(' and ')}. Nobody sees an alert about themselves, so an alert about the only reviewer reaches no one.` } : { status: 'ok' };
  },
});
