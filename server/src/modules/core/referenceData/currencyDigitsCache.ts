/**
 * AUT-368: money rounds with the decimal places of currencies added by hand, read from the Currency rows (codes in
 * the shipped ISO list keep their own). Loaded at start, again when a currency is added, and every ten minutes so other server instances pick it up.
 */
import { Currency } from '../models/currency.model';
import { setAddedCurrencyDigits } from '../../../shared/money';

export async function loadAddedCurrencyDigits(): Promise<void> {
  const rows = await Currency.find({}).select('code decimalDigits').lean();
  setAddedCurrencyDigits(rows as Array<{ code: string; decimalDigits?: number }>);
}

let timer: NodeJS.Timeout | null = null;
export function keepAddedCurrencyDigitsFresh(): void {
  if (timer) return;
  timer = setInterval(() => void loadAddedCurrencyDigits().catch(() => undefined), 10 * 60_000);
  timer.unref();
}
