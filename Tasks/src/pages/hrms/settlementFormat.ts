/** Helpers for the full and final settlement screens (AUT-182). */

export const SETTLEMENT_TONE = { draft: 'amber', approved: 'blue', paid: 'green', cancelled: 'slate' } as const;

/** What the net means: paid to them, or owed by them. */
export const netText = (net: number) => (net >= 0 ? 'Net payable to them' : 'Net they owe');

/** Open printable HTML (a letter) in a new tab. */
export function openHtml(html: string) {
  const w = window.open('', '_blank');
  if (!w) return;
  w.document.write(html);
  w.document.close();
}
