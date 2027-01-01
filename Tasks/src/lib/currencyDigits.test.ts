import { currencyDigits, roundCurrency, setAddedCurrencyDigits } from './currencyDigits';

describe('added currencies (AUT-368)', () => {
  afterEach(() => setAddedCurrencyDigits({}));
  it('uses the decimal places the server gives, and keeps ISO codes', () => {
    setAddedCurrencyDigits({ ZZP: 0, zzt: 3, KWD: 2, BAD: 9 });
    expect(roundCurrency(10.5, 'ZZP')).toBe(11);
    expect(currencyDigits('ZZT')).toBe(3);
    expect(currencyDigits('KWD')).toBe(3);
    expect(currencyDigits('BAD')).toBe(2);
  });
});
