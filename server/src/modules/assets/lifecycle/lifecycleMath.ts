/**
 * Rules of the device lifecycle (AUT-211) that need no database, so they can be tested on their own.
 */
import type { DeviceRequestStatus } from './lifecycle.models';

export const DISPOSAL_METHODS = ['sold', 'scrapped', 'recycled', 'donated', 'returned_to_vendor', 'lost', 'stolen'] as const;
export type DisposalMethod = (typeof DISPOSAL_METHODS)[number];
/** A lost or stolen device can't be wiped by us; the record says so instead of carrying a certificate. */
export const methodSkipsWipe = (method: string) => method === 'lost' || method === 'stolen';
/**
 * Disposing of a device that can hold company data needs a data-wipe certificate, unless it was lost or stolen.
 * Whether it can hold data is a property of its category in the workspace's list (AUT-246), not the category's name.
 */
export const needsWipeCertificate = (holdsData: boolean, method: string) => holdsData && !methodSkipsWipe(method);
/** Sold devices bring money in, so they name a buyer. */
export const methodNeedsBuyer = (method: string) => method === 'sold';

/** Which request statuses each step may start from. */
export const REQUEST_FLOW: Record<'decide' | 'fulfil' | 'order' | 'cancel', DeviceRequestStatus[]> = {
  decide: ['pending_approval'],
  fulfil: ['approved', 'ordering'],
  order: ['approved'],
  cancel: ['pending_approval', 'approved', 'ordering'],
};

export function canMove(step: keyof typeof REQUEST_FLOW, from: DeviceRequestStatus): boolean {
  return REQUEST_FLOW[step].includes(from);
}

/** Asset statuses that are out of use for good or for now; disposed devices are kept only for the record. */
export const OUT_OF_USE = ['retired', 'disposed'] as const;

/**
 * What a stock-take found: expected devices seen, expected devices not seen (missing), and devices seen that were not
 * expected here (unexpected, for example at another location), each id once.
 */
export function stockTakeResult(expectedIds: string[], scannedIds: string[]) {
  const expected = new Set(expectedIds);
  const seen = new Set(scannedIds);
  return {
    found: [...expected].filter((id) => seen.has(id)),
    missing: [...expected].filter((id) => !seen.has(id)),
    unexpected: [...seen].filter((id) => !expected.has(id)),
  };
}

/**
 * Read an asset tag from what a label scan gives: the tag itself, or the label's link (…/assets/tag/LAP-0001).
 */
export function tagFromScan(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  const m = s.match(/\/assets\/tag\/([^/?#\s]+)/i);
  const tag = m ? decodeURIComponent(m[1]) : s;
  return tag.trim().slice(0, 100);
}
