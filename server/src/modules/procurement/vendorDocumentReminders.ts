/**
 * AUT-332: vendor managers hear before a vendor document with an expiry date runs out, and on the day it does.
 * The days are set per workspace in Reminders (vendor_document_expiry); each reminder is sent once per document,
 * expiry date and step, so changing the days never sends one twice.
 */
import { usersWithPermission } from '../auth/usersWithPermission';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import { notifyUser } from '../notifications/notificationDispatch.service';
import { CrmAccount } from '../crm/models/crmAccount.model';
import { claimReminder } from '../reminders/reminderLog.model';
import { allReminderTunings } from '../reminders/reminderSettings';
import { VendorProfile } from './models/vendorProfile.model';

const DAY = 86_400_000;
const LABELS: Record<string, string> = { registration: 'Registration', tax_certificate: 'Tax certificate', nda: 'NDA', insurance: 'Insurance', contract: 'Contract', bank_letter: 'Bank letter', other: 'Document' };

export async function remindVendorDocuments(now = new Date()): Promise<number> {
  const horizon = new Date(now.getTime() + 366 * DAY);
  const profiles = await VendorProfile.find({ active: { $ne: false }, 'documents.expiresOn': { $ne: null, $lte: horizon } }).select('taskflowOrganizationId accountId documents').limit(5000).lean();
  if (!profiles.length) return 0;
  const tunings = await allReminderTunings();
  const managers = new Map<string, Promise<string[]>>();
  let sent = 0;
  for (const p of profiles) {
    const org = String(p.taskflowOrganizationId);
    const t = tunings.of(p.taskflowOrganizationId);
    if (!t.enabled('vendor_document_expiry')) continue;
    const steps = t.days('vendor_document_expiry');
    for (const d of p.documents ?? []) {
      if (!d.expiresOn) continue;
      // A newer document of the same kind that lasts longer replaces this one.
      if ((p.documents ?? []).some((o) => o.kind === d.kind && String(o._id) !== String(d._id) && o.expiresOn && new Date(o.expiresOn) > new Date(d.expiresOn!))) continue;
      const left = Math.ceil((new Date(d.expiresOn).getTime() - now.getTime()) / DAY);
      // On the day or just after: once as expired; before: the smallest step it has reached.
      const step = left <= 0 ? (left > -7 ? 0 : null) : steps.filter((s) => s > 0 && left <= s).sort((a, b) => a - b)[0] ?? null;
      if (step === null) continue;
      const exp = new Date(d.expiresOn).toISOString().slice(0, 10);
      if (!(await claimReminder('vendor_document_expiring', `${d._id}:${exp}:${step}`))) continue;
      if (!managers.has(org)) managers.set(org, usersWithPermission(TASK_FLOW_PERMISSIONS.TASKFLOW.PROCUREMENT.VENDOR.MANAGE, org).catch(() => [] as string[]));
      const vendor = (await CrmAccount.findById(p.accountId).select('name').lean())?.name ?? 'A vendor';
      const what = `${LABELS[d.kind] ?? 'Document'}${d.title ? ` (${d.title})` : ''}`;
      const body = left <= 0 ? `${what} expired on ${exp}.` : `${what} expires on ${exp}, in ${left} day${left === 1 ? '' : 's'}.`;
      for (const userId of new Set(await managers.get(org)!)) {
        await notifyUser({ userId, eventKey: 'vendor_document_expiring', title: `${vendor}: ${left <= 0 ? 'document expired' : 'document expiring'}`, body, link: `/procurement/vendors/${p.accountId}`, metadata: { vendorAccountId: String(p.accountId), documentId: String(d._id) } }).catch(() => undefined);
      }
      sent++;
    }
  }
  return sent;
}
