/**
 * International forms for phone numbers saved before AUT-261. The typed number is never changed: the international
 * form is added beside it only where the country is known (the record's own, else the company's) and the number
 * reads as valid. The rest is counted for the Standard lists page, for someone to correct.
 */
import mongoose from 'mongoose';
import { CrmLead } from '../../crm/models/crmLead.model';
import { CrmContact } from '../../crm/models/crmContact.model';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { HrmsCandidate } from '../../hrms/models/hrmsPeople.model';
import { CoreCompanySettings } from '../models/coreCompanySettings.model';
import { phoneE164 } from './phone';
import { resolveCountry } from './places';

const MARKER = 'phone-e164-v1';
type Oid = mongoose.Types.ObjectId;

export type PhoneKind = 'lead' | 'contact' | 'employee' | 'candidate';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const SOURCES: Array<{ kind: PhoneKind; model: mongoose.Model<any>; phone: string; e164: string; country?: string }> = [
  { kind: 'lead', model: CrmLead, phone: 'contactPhone', e164: 'contactPhoneE164', country: 'countryCode' },
  { kind: 'contact', model: CrmContact, phone: 'phone', e164: 'phoneE164' },
  { kind: 'employee', model: HrmsEmployee, phone: 'phone', e164: 'phoneE164' },
  { kind: 'candidate', model: HrmsCandidate, phone: 'phone', e164: 'phoneE164' },
];

const missing = (phone: string, e164: string) => ({ [phone]: { $nin: [null, ''] }, $or: [{ [e164]: { $exists: false } }, { [e164]: null }, { [e164]: '' }] });

async function companyCountries(orgOid?: Oid): Promise<Map<string, string>> {
  const rows = await CoreCompanySettings.find(orgOid ? { taskflowOrganizationId: orgOid } : {}).select('taskflowOrganizationId country countryCode').lean();
  const out = new Map<string, string>();
  for (const s of rows) {
    const code = s.countryCode || resolveCountry(s.country)?.iso2;
    if (code) out.set(String(s.taskflowOrganizationId), code);
  }
  return out;
}

export type PhoneConversion = Record<PhoneKind, { converted: number; left: number }>;

/** Add international forms where they are missing and can be worked out for certain. */
export async function convertPhoneNumbers(orgOid?: Oid): Promise<PhoneConversion> {
  const companies = await companyCountries(orgOid);
  const out = {} as PhoneConversion;
  for (const src of SOURCES) {
    let converted = 0;
    let left = 0;
    const ops: mongoose.AnyBulkWriteOperation[] = [];
    const select = ['taskflowOrganizationId', src.phone, src.country, src.kind === 'lead' ? 'additionalContacts' : ''].filter(Boolean).join(' ');
    const filter = { ...(orgOid ? { taskflowOrganizationId: orgOid } : {}), ...missing(src.phone, src.e164) };
    for await (const d of src.model.find(filter).select(select).lean().cursor()) {
      const doc = d as Record<string, unknown>;
      const country = (src.country && (doc[src.country] as string)) || companies.get(String(doc.taskflowOrganizationId));
      const e164 = country ? phoneE164(doc[src.phone], country) : undefined;
      const set: Record<string, string> = {};
      if (e164) set[src.e164] = e164;
      // The lead's extra contacts, each with its own number.
      const extra = (doc.additionalContacts as Array<{ phone?: string; phoneE164?: string }> | undefined) ?? [];
      extra.forEach((c, i) => {
        const v = c.phone && !c.phoneE164 && country ? phoneE164(c.phone, country) : undefined;
        if (v) set[`additionalContacts.${i}.phoneE164`] = v;
      });
      if (e164) converted++;
      else left++;
      // Straight to the collection: the typed number is not touched and no save rules run.
      if (Object.keys(set).length) ops.push({ updateOne: { filter: { _id: doc._id }, update: { $set: set } } });
      if (ops.length >= 500) await src.model.collection.bulkWrite(ops.splice(0) as never);
    }
    if (ops.length) await src.model.collection.bulkWrite(ops as never);
    out[src.kind] = { converted, left };
  }
  return out;
}

/** Once per server, at start-up. Safe to run again. */
export async function migratePhoneNumbersIfNeeded(): Promise<void> {
  const done = mongoose.connection.collection<{ _id: string; at: Date; result?: unknown }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return;
  const result = await convertPhoneNumbers();
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), result } }, { upsert: true });
  const converted = Object.values(result).reduce((n, r) => n + r.converted, 0);
  const left = Object.values(result).reduce((n, r) => n + r.left, 0);
  if (converted || left) console.log(`[migrate] phone numbers: ${converted} saved in international form, ${left} left as typed (no country or not readable)`);
}

/** Phone numbers in this workspace with no international form, per kind of record. */
export async function unconvertedPhones(orgOid: Oid): Promise<Record<PhoneKind, number>> {
  const counts = await Promise.all(SOURCES.map((s) => s.model.countDocuments({ taskflowOrganizationId: orgOid, ...missing(s.phone, s.e164) })));
  return Object.fromEntries(SOURCES.map((s, i) => [s.kind, counts[i]])) as Record<PhoneKind, number>;
}
