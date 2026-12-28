import mongoose, { Schema } from 'mongoose';

const findOne = jest.fn();
jest.mock('./models/coreCompanySettings.model', () => ({
  CoreCompanySettings: { findOne: (...a: unknown[]) => findOne(...a) },
}));

import { baseCurrencyDefault, baseCurrencyOf, cacheBaseCurrencyInTests, clearBaseCurrencyCache, currencyFor, FALLBACK_CURRENCY } from './baseCurrency';

const settings = (code: string | null) => ({ select: () => ({ lean: async () => (code === null ? null : { baseCurrencyCode: code }) }) });
const org = () => new mongoose.Types.ObjectId();

describe('AUT-240 base currency', () => {
  beforeEach(() => {
    findOne.mockReset();
    cacheBaseCurrencyInTests(false);
  });

  it('reads the workspace base currency, and USD only when the workspace has none', async () => {
    findOne.mockReturnValue(settings('inr'));
    expect(await baseCurrencyOf(org())).toBe('INR');
    findOne.mockReturnValue(settings(null));
    expect(await baseCurrencyOf(org())).toBe(FALLBACK_CURRENCY);
    expect(await baseCurrencyOf(undefined)).toBe(FALLBACK_CURRENCY);
  });

  it('prefers what was chosen, then the related record, then the base currency', async () => {
    findOne.mockReturnValue(settings('INR'));
    const o = org();
    expect(await currencyFor(o, 'eur', 'GBP')).toBe('EUR');
    expect(await currencyFor(o, '', 'gbp')).toBe('GBP');
    expect(await currencyFor(o, undefined, null, 'dollars')).toBe('INR');
  });

  it('keeps a chosen base currency for a while and forgets it when the company settings are saved', async () => {
    cacheBaseCurrencyInTests(true);
    const o = org();
    findOne.mockReturnValue(settings('INR'));
    expect(await baseCurrencyOf(o)).toBe('INR');
    findOne.mockReturnValue(settings('EUR'));
    expect(await baseCurrencyOf(o)).toBe('INR');
    clearBaseCurrencyCache(o);
    expect(await baseCurrencyOf(o)).toBe('EUR');
    expect(findOne).toHaveBeenCalledTimes(2);
  });

  it('does not keep the fallback, so a workspace that sets its currency later is seen at once', async () => {
    cacheBaseCurrencyInTests(true);
    const o = org();
    findOne.mockReturnValue(settings(null));
    expect(await baseCurrencyOf(o)).toBe('USD');
    findOne.mockReturnValue(settings('AED'));
    expect(await baseCurrencyOf(o)).toBe('AED');
  });

  describe('schema plugin', () => {
    const schema = new Schema({ taskflowOrganizationId: Schema.Types.ObjectId, currency: { type: String, required: true } });
    schema.plugin(baseCurrencyDefault);
    const Model = mongoose.models.BaseCurrencyProbe ?? mongoose.model('BaseCurrencyProbe', schema);

    it('gives a new record without a currency the base currency', async () => {
      findOne.mockReturnValue(settings('INR'));
      const doc = new Model({ taskflowOrganizationId: org() });
      await doc.validate();
      expect(doc.get('currency')).toBe('INR');
    });

    it('keeps a chosen currency', async () => {
      findOne.mockReturnValue(settings('INR'));
      const doc = new Model({ taskflowOrganizationId: org(), currency: 'EUR' });
      await doc.validate();
      expect(doc.get('currency')).toBe('EUR');
      expect(findOne).not.toHaveBeenCalled();
    });

    it('reads an older record without a currency as USD, never as the base', async () => {
      findOne.mockReturnValue(settings('INR'));
      const doc = Model.hydrate({ _id: new mongoose.Types.ObjectId(), taskflowOrganizationId: org() });
      await doc.validate();
      expect(doc.get('currency')).toBe('USD');
    });
  });
});
