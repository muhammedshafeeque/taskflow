import type { TaxBand, TaxItem } from '../../lib/api';

/** Helpers for tax planning (AUT-186). */
export const ITEM_STATE: Record<TaxItem['status'], string> = { declared: 'Declared', submitted: 'Proof sent', verified: 'Verified', rejected: 'Rejected' };
export const ITEM_TONE: Record<TaxItem['status'], 'slate' | 'amber' | 'green' | 'red'> = { declared: 'slate', submitted: 'amber', verified: 'green', rejected: 'red' };

/** Bands as text, one per line: "from-to: rate", with the last "from-: rate" open-ended. */
export function bandsToText(bands: TaxBand[]): string {
  return bands.map((b) => `${b.from}-${b.to ?? ''}: ${b.rate}`).join('\n');
}

export function textToBands(text: string): { bands: TaxBand[]; error?: string } {
  const bands: TaxBand[] = [];
  for (const [i, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)?\s*:\s*(\d+(?:\.\d+)?)\s*%?$/.exec(line.replace(/,/g, ''));
    if (!m) return { bands, error: `Line ${i + 1}: write it as from-to: rate, like 250000-500000: 5` };
    bands.push({ from: Number(m[1]), to: m[2] ? Number(m[2]) : null, rate: Number(m[3]) });
  }
  if (!bands.length) return { bands, error: 'Add at least one band' };
  return { bands };
}

/** The window as words: "1 Apr to 30 Apr", "from 1 Apr", or "not set". */
export function windowText(from?: string | null, to?: string | null): string {
  const d = (v: string) => new Date(v).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  if (from && to) return `${d(from)} to ${d(to)}`;
  if (from) return `from ${d(from)}`;
  if (to) return `until ${d(to)}`;
  return 'not set';
}

/** Shows server HTML (a statement) in a new tab. */
export function showHtml(html: string) {
  const w = window.open('', '_blank');
  if (w) {
    w.document.write(html);
    w.document.close();
  }
}
