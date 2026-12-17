import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { toOrgOid } from '../crm/crmWorkspace';
import { registerSetupCheck } from '../core/setupRegistry';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { activeMembers, listPolicies, resolveStepApprovers } from './approvals.service';

registerSetupCheck({
  id: 'core.approval_chains',
  module: 'core',
  label: 'Approval chains',
  link: '/approvals?tab=chains',
  permissions: [TASK_FLOW_PERMISSIONS.TASKFLOW.APPROVALS.POLICY.MANAGE],
  async run(orgId) {
    const on = (await listPolicies(orgId)).filter((p) => p.enabled);
    if (!on.length) return { status: 'warning', message: 'No approval chain is turned on, so records are approved by anyone with the permission for it.' };
    const hasManagers = Boolean(await HrmsEmployee.exists({ taskflowOrganizationId: toOrgOid(orgId), managerId: { $ne: null } }));
    const broken: string[] = [];
    for (const p of on) {
      if ((await activeMembers(orgId, p.fallbackUserIds)).length) continue;
      for (const s of p.steps) {
        // A manager step depends on who asks; it can only work if people have managers at all.
        const found = s.kind === 'manager' ? hasManagers : (await resolveStepApprovers(orgId, s as never, '')).length > 0;
        if (!found) broken.push(`${p.label} (${s.name})`);
      }
    }
    return broken.length ? { status: 'missing', message: `Nobody can approve these steps, and there is no fallback approver: ${broken.join(', ')}.` } : { status: 'ok' };
  },
});
