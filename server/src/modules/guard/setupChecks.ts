import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { User } from '../auth/user.model';
import { registerSetupCheck } from '../core/setupRegistry';
import { reviewers } from './guard.service';
import { grantLink, reviewerSetupResult } from './reviewerSetup';

const G = TASK_FLOW_PERMISSIONS.TASKFLOW.GUARD;

registerSetupCheck({
  id: 'guard.reviewers',
  module: 'core',
  label: 'Control guard reviewers',
  link: grantLink([G.FINANCE, G.ACCESS]),
  permissions: [G.MANAGE],
  async run(orgId) {
    const all = await reviewers(orgId);
    const people = await User.find({ _id: { $in: all.map((v) => v.userId) } }).select('name email').lean<{ _id: unknown; name?: string; email?: string }[]>();
    const nameOf = new Map(people.map((u) => [String(u._id), u.name?.trim() || u.email || 'someone']));
    const holders = (p: string) => all.filter((v) => userHasPermission(v.permissions, p)).map((v) => nameOf.get(v.userId) ?? 'someone');
    return reviewerSetupResult([
      { permission: G.FINANCE, what: 'Money alerts', names: holders(G.FINANCE) },
      { permission: G.ACCESS, what: 'Access alerts', names: holders(G.ACCESS) },
    ]);
  },
});
