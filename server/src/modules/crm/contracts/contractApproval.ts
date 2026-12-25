/**
 * Contract approval through the shared approval engine (AUT-142). With the workspace's contract chain on,
 * these wait until the chain approves the exact terms:
 * - sending the agreement for signature,
 * - activating a contract (from draft, or an expired one being renewed),
 * - raising an active contract's value or extending its end date, by an edit or an amendment.
 *
 * The chain judges the contract value as it will be after the change, so steps with an `aboveAmount` apply by
 * value (e.g. legal above 50k, the CFO above 200k), and a contract below every step's threshold passes. An
 * approval covers one set of terms (value, currency, end date, kind): approving them for signature also covers
 * the activation that follows, and any later raise or extension needs approval again. Whoever asked can't
 * approve their own request (the engine's rule).
 */
import { assertChangeApprovedOrSubmit } from '../../approvals/approvals.service';

export type ApprovalTerms = {
  value?: number | null;
  currency?: string | null;
  endDate?: Date | string | null;
  kind?: string | null;
};

const dayOf = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : 'open');
const money = (n: number, currency: string) => `${currency} ${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

/** One string per set of terms, so an approval is tied to exactly what was approved. */
export function termsKey(t: ApprovalTerms): string {
  const value = Math.round((Number(t.value) || 0) * 100) / 100;
  return `terms:${value}:${String(t.currency || 'USD').toUpperCase()}:${dayOf(t.endDate)}:${t.kind ?? 'other'}`;
}

/** True when an active contract's change raises its value or extends (or removes) its end date. */
export function raisesTerms(before: ApprovalTerms, after: ApprovalTerms): boolean {
  if ((Number(after.value) || 0) > (Number(before.value) || 0)) return true;
  if (!before.endDate) return false;
  if (!after.endDate) return true;
  return new Date(after.endDate).getTime() > new Date(before.endDate).getTime();
}

export async function assertContractApproved(
  orgId: string,
  contractId: string,
  actorUserId: string | undefined,
  action: string,
  terms: ApprovalTerms,
  previous?: ApprovalTerms
): Promise<void> {
  const currency = String(terms.currency || 'USD').toUpperCase();
  const value = Number(terms.value) || 0;
  const notes: string[] = [];
  if (previous && (Number(previous.value) || 0) !== value) notes.push(`value ${money(Number(previous.value) || 0, currency)} to ${money(value, currency)}`);
  else notes.push(money(value, currency));
  if (previous && dayOf(previous.endDate) !== dayOf(terms.endDate)) notes.push(`end ${dayOf(previous.endDate)} to ${dayOf(terms.endDate)}`);
  else if (terms.endDate) notes.push(`until ${dayOf(terms.endDate)}`);
  await assertChangeApprovedOrSubmit(orgId, 'contract', contractId, actorUserId, action, {
    contentKey: termsKey(terms),
    amount: value,
    titleNote: `${action}: ${notes.join(', ')}`,
  });
}
