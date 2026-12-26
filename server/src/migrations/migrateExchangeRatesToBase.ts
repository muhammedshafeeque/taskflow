import mongoose from 'mongoose';
import { CurrencyExchangeRate } from '../modules/core/models/currencyExchangeRate.model';
import { CoreCompanySettings } from '../modules/core/models/coreCompanySettings.model';
import { rateToBaseFrom } from '../modules/core/fxMath';

const MARKER = 'exchange-rates-to-base-aut194';

/**
 * AUT-194, once: rates used to be stored as "rate to USD". Each workspace's rows are rewritten against its base
 * currency, at the rate the old rows gave on each row's own day. A row that can't be linked to the base that day
 * (no rate for the base yet) is left as a rate against USD, which the conversion service still reads.
 */
export async function migrateExchangeRatesToBaseIfNeeded(): Promise<{ rows: number; left: number }> {
  const done = mongoose.connection.collection<{ _id: string; at: Date }>('appmigrations');
  if (await done.findOne({ _id: MARKER })) return { rows: 0, left: 0 };
  let rows = 0;
  let left = 0;
  const orgs = await CurrencyExchangeRate.distinct('taskflowOrganizationId', { rate: { $exists: false } });
  for (const org of orgs) {
    const company = await CoreCompanySettings.findOne({ taskflowOrganizationId: org }).select('baseCurrencyCode').lean();
    const base = String(company?.baseCurrencyCode || 'USD').toUpperCase();
    const all = await CurrencyExchangeRate.find({ taskflowOrganizationId: org }).lean();
    const toBase = rateToBaseFrom(all as never, base);
    for (const r of all) {
      if (r.rate != null || r.rateToUsd == null) continue;
      if (base === 'USD') {
        await CurrencyExchangeRate.updateOne({ _id: r._id }, { $set: { rate: r.rateToUsd, baseCurrencyCode: 'USD' } });
        rows++;
        continue;
      }
      // The base's own rows stay as they are: they are what links the old rows to the base.
      if (r.currencyCode === base) continue;
      const v = toBase(r.currencyCode, new Date(r.effectiveFrom));
      if (v === null) {
        left++;
        continue;
      }
      await CurrencyExchangeRate.updateOne({ _id: r._id }, { $set: { rate: v, baseCurrencyCode: base } });
      rows++;
    }
  }
  await done.updateOne({ _id: MARKER }, { $set: { at: new Date(), rows, left } }, { upsert: true });
  if (rows || left) console.log(`[migrate] exchange rates: ${rows} row(s) now against the base currency, ${left} left as rates to USD`);
  return { rows, left };
}
