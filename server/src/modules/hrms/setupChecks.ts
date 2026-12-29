import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { toOrgOid } from '../crm/crmWorkspace';
import { registerSetupCheck } from '../core/setupRegistry';
import { localToday } from './attendanceDay';
import { HrmsHoliday, HrmsLeaveType } from './models/hrmsPolicy.model';
import { HrmsPayrollSettings } from './models/hrmsPayroll.model';
import { listHolidays } from './policy.service';

const H = TASK_FLOW_PERMISSIONS.TASKFLOW.HR;

registerSetupCheck({
  id: 'hrms.leave_types',
  module: 'hrms',
  label: 'Leave types',
  link: '/hrms/leave-types',
  permissions: [H.POLICY.MANAGE],
  async run(orgId) {
    return (await HrmsLeaveType.exists({ taskflowOrganizationId: toOrgOid(orgId), active: true }))
      ? { status: 'ok' }
      : { status: 'missing', message: 'There is no active leave type, so people have no leave balances.' };
  },
});

registerSetupCheck({
  id: 'hrms.holidays',
  module: 'hrms',
  label: 'Holidays',
  link: '/hrms/holidays',
  permissions: [H.POLICY.MANAGE],
  async run(orgId) {
    const today = localToday();
    const year = today.getUTCFullYear();
    if ((await listHolidays(orgId, year)).length) {
      // From November, remind HR when next year has no holidays yet (AUT-262).
      if (today.getUTCMonth() >= 10 && !(await listHolidays(orgId, year + 1)).length) {
        return { status: 'warning', message: `No holidays are entered for ${year + 1} yet. Import them on the Holidays page before the year starts.` };
      }
      return { status: 'ok' };
    }
    const any = await HrmsHoliday.exists({ taskflowOrganizationId: toOrgOid(orgId) });
    return { status: any ? 'warning' : 'missing', message: `No holidays are entered for ${year}, so leave, attendance and payroll count them as working days.` };
  },
});

registerSetupCheck({
  id: 'hrms.payroll',
  module: 'hrms',
  label: 'Payroll settings',
  link: '/hrms/payroll',
  permissions: [H.PAYROLL.MANAGE],
  async run(orgId) {
    const doc = await HrmsPayrollSettings.findOne({ taskflowOrganizationId: toOrgOid(orgId) }).select('components').lean();
    if (!doc) return { status: 'warning', message: 'Payslips use the built-in salary structure until you review and save your own.' };
    return doc.components.some((c) => c.kind === 'earning') ? { status: 'ok' } : { status: 'missing', message: 'The salary structure has no earnings.' };
  },
});
