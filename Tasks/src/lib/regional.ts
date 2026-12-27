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
    case 'DD-MMM-YYYY':
      return `${dd}-${MONTHS[d.getMonth()]}-${y}`;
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

/**
 * AUT-214: read a date typed in the chosen format (or as YYYY-MM-DD) and give `YYYY-MM-DD`, or null when it is not a
 * real day. Separators may be / - . or spaces; month names (Dec) are read in DD-MMM-YYYY and D MMM YYYY.
 */
export function parseDateAs(text: string, format: string = current.dateFormat): string | null {
  const s = text.trim();
  if (!s) return null;
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  let y: number, m: number, d: number;
  if (iso) [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
  else {
    const parts = s.split(/[\s/.\-,]+/).filter(Boolean);
    if (parts.length !== 3) return null;
    const month = (p: string) => (/^\d+$/.test(p) ? Number(p) : MONTHS.findIndex((n) => n.toLowerCase() === p.slice(0, 3).toLowerCase()) + 1);
    if (format === 'MM/DD/YYYY') [m, d, y] = [month(parts[0]), Number(parts[1]), Number(parts[2])];
    else if (format === 'YYYY-MM-DD') [y, m, d] = [Number(parts[0]), month(parts[1]), Number(parts[2])];
    else [d, m, y] = [Number(parts[0]), month(parts[1]), Number(parts[2])];
  }
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d) || y < 1000 || y > 9999) return null;
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** A calendar day stored at 00:00 UTC, written in the chosen format without any time zone moving the day. */
export function formatUtcDayAs(input: Date | string, format: string = current.dateFormat): string {
  const u = new Date(input);
  if (Number.isNaN(u.getTime())) return '';
  return formatDateAs(new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate()), format);
}
