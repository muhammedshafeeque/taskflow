/**
 * AUT-195: how dates and numbers are written for the person signed in: the workspace's defaults, or their own
 * choice. Set once after sign-in; the shared date and money helpers read it.
 */
export type Regional = { dateFormat: string; numberFormat: string; weekStart: number; language: string };

export const REGIONAL_DEFAULTS: Regional = { dateFormat: 'DD/MM/YYYY', numberFormat: '1,234,567.89', weekStart: 1, language: 'en' };

let current: Regional = { ...REGIONAL_DEFAULTS };

export function setRegional(next: Partial<Regional> | null | undefined) {
  current = { ...REGIONAL_DEFAULTS, ...(next ?? {}) };
}
export const regional = () => current;

/** The number style each format stands for, as an Intl locale. */
const NUMBER_LOCALES: Record<string, string> = {
  '1,234,567.89': 'en-US',
  '12,34,567.89': 'en-IN',
  '1.234.567,89': 'de-DE',
  '1 234 567,89': 'fr-FR',
  "1'234'567.89": 'de-CH',
};
export const numberLocale = (r: Regional = current) => NUMBER_LOCALES[r.numberFormat] ?? 'en-US';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A calendar date in the chosen format. */
export function formatDateAs(d: Date, format: string = current.dateFormat): string {
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const y = d.getFullYear();
  switch (format) {
    case 'MM/DD/YYYY':
      return `${mm}/${dd}/${y}`;
    case 'YYYY-MM-DD':
      return `${y}-${mm}-${dd}`;
    case 'DD.MM.YYYY':
      return `${dd}.${mm}.${y}`;
    case 'D MMM YYYY':
      return `${d.getDate()} ${MONTHS[d.getMonth()]} ${y}`;
    default:
      return `${dd}/${mm}/${y}`;
  }
}

/** A number in the chosen style. */
export function formatNumber(n: number, opts: Intl.NumberFormatOptions = {}, r: Regional = current): string {
  return new Intl.NumberFormat(numberLocale(r), opts).format(n);
}
