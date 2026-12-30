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
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { ApprovalRequest } from '../../approvals/approval.models';
import { assertChangeApprovedOrSubmit, submitForApproval } from '../../approvals/approvals.service';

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
    // Chain steps can be limited to contract kinds, e.g. legal approves every MSA (AUT-302).
    kind: terms.kind ?? 'other',
  });
}

/** Where the contract's current terms stand with the chain, for the "Submit for approval" button (AUT-302). */
export async function contractApprovalState(orgId: string, c: { _id: unknown; value?: number | null; currency?: string | null; endDate?: Date | string | null; kind?: string | null }) {
  const { changeApprovalState } = await import('../../approvals/approvals.service');
  const terms = { value: c.value, currency: c.currency, endDate: c.endDate, kind: c.kind };
  return changeApprovalState(orgId, 'contract', String(c._id), { contentKey: termsKey(terms), amount: Number(c.value) || 0, kind: c.kind ?? 'other' });
}

/**
 * Sends the contract's current terms to the chain before anyone tries to activate or send it (AUT-302). Refused
 * when no step applies or they are already approved or waiting.
 */
export async function submitContractForApproval(orgId: string, c: { _id: unknown; status?: string; value?: number | null; currency?: string | null; endDate?: Date | string | null; kind?: string | null }, actorUserId: string) {
  const state = await contractApprovalState(orgId, c);
  if (!state.needed) throw new ApiError(400, 'No step of the contract approval chain applies to this contract');
  if (state.state === 'approved') throw new ApiError(409, 'These terms are already approved');
  if (state.state === 'pending') throw new ApiError(409, 'These terms are already waiting for approval');
  const terms = { value: c.value, currency: c.currency, endDate: c.endDate, kind: c.kind };
  const currency = String(c.currency || 'USD').toUpperCase();
  await submitForApproval(orgId, 'contract', String(c._id), actorUserId, {
    contentKey: termsKey(terms),
    amount: Number(c.value) || 0,
    titleNote: `${c.status === 'active' ? 'approve the terms' : 'activate the contract'}: ${money(Number(c.value) || 0, currency)}${c.endDate ? `, until ${dayOf(c.endDate)}` : ''}`,
    kind: c.kind ?? 'other',
  });
  return contractApprovalState(orgId, c);
}

/**
 * Red flags (AUT-144): when the workspace names red-flag approvers and the latest AI review of the current agreement
 * has red flags, one of those approvers approves that review before the agreement is sent for signature or the
 * contract is activated. A new version, or a new review without red flags, needs nothing.
 */
export async function assertRedFlagsCleared(
  orgId: string,
  c: { _id: unknown; currentDocumentId?: unknown; value?: number | null },
  actorUserId: string | undefined,
  action: string
): Promise<void> {
  // Loaded lazily: the review service pulls in the AI layer.
  const { latestReviewOfCurrent, redFlagApproversOf } = await import('./contractReview.service');
  if (!(await redFlagApproversOf(orgId)).length) return;
  const review = await latestReviewOfCurrent(c as never);
  const red = (review?.flags ?? []).filter((f) => f.level === 'red');
  if (!review || !red.length) return;
  const contentKey = `redflags:${String(review._id)}`;
  const latest = await ApprovalRequest.findOne({ taskflowOrganizationId: new mongoose.Types.ObjectId(orgId), recordType: 'contract', recordId: new mongoose.Types.ObjectId(String(c._id)), contentKey })
    .sort({ createdAt: -1 })
    .lean();
  if (latest?.status === 'approved') return;
  if (latest?.status === 'pending') throw new ApiError(409, `Waiting for red-flag approval (${red.length} red flag${red.length === 1 ? '' : 's'}). You can ${action} once it is approved.`);
  if (latest?.status === 'rejected') throw new ApiError(409, `The red flags were rejected. Change the agreement, upload the new version and review it again before you ${action}.`);
  if (!actorUserId) throw new ApiError(409, `The red flags need approval before you can ${action}.`);
  await submitForApproval(orgId, 'contract', String(c._id), actorUserId, {
    source: 'built_in',
    contentKey,
    amount: Number(c.value) || 0,
    titleNote: `${red.length} red flag${red.length === 1 ? '' : 's'}: ${red.map((f) => f.ruleTitle).join(', ')}`.slice(0, 300),
  });
  throw new ApiError(409, `The agreement has ${red.length} red flag${red.length === 1 ? '' : 's'}, so it was sent for approval. You can ${action} once it is approved; follow it in Approvals.`);
}
