import mongoose from 'mongoose';
import { LEGACY_NO_END_DATE_TEXT } from '../modules/crm/quotes/quotePdf';
import { BillingSettings } from '../modules/billing/models/billingSettings.model';
import { CrmQuote } from '../modules/crm/models/crmQuote.model';

/**
 * AUT-251: a quotation with no end date used to say "Prices are subject to change without notice." on every
 * workspace. New workspaces say nothing unless they choose a wording; workspaces that already had quotations keep
 * the old wording, once, until they change it in CRM settings.
 */
export async function migrateQuoteTemplateIfNeeded(): Promise<number> {
  const db = mongoose.connection;
  const done = db.collection<{ _id: string; at: Date }>('appmigrations');
  const marker = 'quote-template-no-end-date-v1';
  if (await done.findOne({ _id: marker })) return 0;
  const orgs = (await CrmQuote.collection.distinct('taskflowOrganizationId')) as mongoose.Types.ObjectId[];
  let n = 0;
  for (const org of orgs) {
    const r = await BillingSettings.collection.updateOne(
      { taskflowOrganizationId: org, 'quoteTemplate.noEndDateText': { $exists: false } },
      { $set: { 'quoteTemplate.noEndDateText': LEGACY_NO_END_DATE_TEXT } }
    );
    if (r.matchedCount) {
      n += r.modifiedCount;
      continue;
    }
    // No settings yet, or settings with a null quoteTemplate.
    const exists = await BillingSettings.collection.findOne({ taskflowOrganizationId: org }, { projection: { quoteTemplate: 1 } });
    if (!exists) await BillingSettings.collection.insertOne({ taskflowOrganizationId: org, quoteTemplate: { noEndDateText: LEGACY_NO_END_DATE_TEXT }, createdAt: new Date(), updatedAt: new Date() });
    else if (!exists.quoteTemplate) await BillingSettings.collection.updateOne({ _id: exists._id }, { $set: { quoteTemplate: { noEndDateText: LEGACY_NO_END_DATE_TEXT } } });
    else continue;
    n++;
  }
  await done.updateOne({ _id: marker }, { $set: { at: new Date(), workspaces: n } }, { upsert: true });
  return n;
}
