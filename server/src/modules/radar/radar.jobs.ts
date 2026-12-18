/** The nightly snapshot, the weekly digest and reminders of follow-ups that are due. Runs every hour; each part once. */
import { env } from '../../config/env';
import { tfCta, tfDetailTable, tfEmailWrap } from '../../services/email.service';
import { localToday } from '../hrms/attendanceDay';
import { wallClock } from '../hrms/punchTime';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { Organization } from '../organizations/organization.model';
import { claimReminder } from '../reminders/reminderLog.model';
import { companyZone } from '../users/exceptions.service';
import { RadarDay, RiskFollowUp } from './radar.models';
import { plural } from './radar.registry';
import { digestAudience, digestSettings, newRedFor, takeSnapshot } from './radar.service';

/** The digest goes out in the morning of its day, in the company's time zone. */
const DIGEST_FROM_HOUR = 7;

async function sendDigest(orgId: string, day: string, now: Date): Promise<number> {
  let sent = 0;
  for (const viewer of await digestAudience(orgId)) {
    if (!(await claimReminder('risk_digest', `${orgId}:${viewer.userId}:${day}`))) continue;
    try {
      const { items, total } = await newRedFor(orgId, viewer, now);
      if (!items.length) continue;
      const title = `${plural(items.length, 'new red risk')} this week`;
      const shown = items.slice(0, 15);
      const more = items.length - shown.length;
      const link = `${env.appUrl.replace(/\/$/, '')}/radar`;
      const rows = shown.map((r) => ({ label: r.title, value: r.hits.map((h) => h.reason).join(', ') }));
      const html = tfEmailWrap(
        `<h2 style="margin:0 0 8px 0;font-size:20px;">${title}</h2><p style="margin:0 0 12px 0;color:#475569;">${plural(total, 'risk')} you can see ${total === 1 ? 'is' : 'are'} red now. These were not a week ago${more ? `; ${more} more are on the radar` : ''}.</p>${tfDetailTable(rows)}${tfCta(link, 'Open the risk radar')}`,
        'red'
      );
      await notifyUser({ userId: viewer.userId, eventKey: 'risk_digest', title, body: shown.slice(0, 5).map((r) => `${r.title}: ${r.hits[0].reason}`).join('. '), link: '/radar', html });
      sent++;
    } catch (err) {
      console.error('[radar] digest failed for one person', err);
    }
  }
  return sent;
}

async function remindFollowUps(now: Date): Promise<number> {
  const due = await RiskFollowUp.find({ status: 'open', dueDate: { $ne: null, $lte: localToday(now) } }).select('assigneeId dueDate').limit(1000).lean();
  let sent = 0;
  for (const f of due) {
    const day = f.dueDate!.toISOString().slice(0, 10);
    if (!(await claimReminder('risk_follow_up', `${f._id}:${day}`))) continue;
    await notifyUser({ userId: String(f.assigneeId), eventKey: 'risk_follow_up', title: 'A risk follow-up is due', body: `It was due ${day}.`, link: '/radar?tab=follow-ups' }).catch((err) => console.error('[radar] follow-up reminder failed', err));
    sent++;
  }
  return sent;
}

export async function runRiskRadar(now = new Date()): Promise<number> {
  let sent = await remindFollowUps(now);
  for (const org of await Organization.find().select('_id').lean()) {
    const orgId = String(org._id);
    try {
      const clock = wallClock(now, await companyZone(orgId));
      if (!(await RadarDay.exists({ taskflowOrganizationId: orgId, day: clock.ymd }))) await takeSnapshot(orgId, now);
      const { digestEnabled, digestWeekday } = await digestSettings(orgId);
      const weekday = new Date(`${clock.ymd}T00:00:00Z`).getUTCDay();
      if (digestEnabled && weekday === digestWeekday && clock.minutes >= DIGEST_FROM_HOUR * 60) sent += await sendDigest(orgId, clock.ymd, now);
    } catch (err) {
      console.error('[radar] nightly run failed for one workspace', err);
    }
  }
  return sent;
}
