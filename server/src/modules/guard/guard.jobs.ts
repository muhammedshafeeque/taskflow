/** The nightly check of every workspace. Called every hour; each workspace once a day, after 01:00 its time. */
import { wallClock } from '../hrms/punchTime';
import { Organization } from '../organizations/organization.model';
import { claimReminder } from '../reminders/reminderLog.model';
import { companyZone } from '../users/exceptions.service';
import { runGuard } from './guard.service';

export async function runControlGuard(now = new Date()): Promise<number> {
  let raised = 0;
  for (const org of await Organization.find().select('_id').lean()) {
    const orgId = String(org._id);
    try {
      const clock = wallClock(now, await companyZone(orgId));
      if (clock.minutes < 60 || !(await claimReminder('control_guard', `${orgId}:${clock.ymd}`))) continue;
      raised += (await runGuard(orgId, { now })).raised;
    } catch (err) {
      console.error('[guard] nightly run failed for one workspace', err);
    }
  }
  return raised;
}
