/**
 * Each module that uses the approval engine registers one adapter: how to read the record
 * (title, amount, who asked) and, for "decision" types, what to do when the chain finishes.
 *
 * - decision: the chain *is* the approval (leave, expenses, purchase orders). Approve/reject buttons
 *   in the module act on the chain, and the final outcome is written back to the record.
 * - gate: the module's own action (send an invoice or quote, finalize payroll) is held until the
 *   chain approves. The first attempt submits the request.
 */
import type { ApprovalRecordType, IApprovalPolicyStep } from './approval.models';

export interface ApprovalRecordInfo {
  title: string;
  amount: number;
  currency?: string;
  /** Who is asking. Gate types fall back to the person who triggered the action. */
  requesterUserId?: string | null;
  link: string;
  /** Discount in percent of list price, for record types that have one (quotes). */
  discountPercent?: number;
  /** The record's kind, for chain steps limited to some kinds (contract kinds, AUT-302). */
  kind?: string;
}

export interface ApprovalAdapter {
  type: ApprovalRecordType;
  label: string;
  mode: 'decision' | 'gate';
  /** What the amount means, for the policy editor ("Total", "Days"…). */
  amountLabel: string;
  load(orgId: string, recordId: string): Promise<ApprovalRecordInfo | null>;
  onApproved?(orgId: string, recordId: string, actorUserId: string): Promise<void>;
  onRejected?(orgId: string, recordId: string, actorUserId: string, note?: string): Promise<void>;
  /** The requester withdrew the request from the Approvals page. */
  onCancelled?(orgId: string, recordId: string, actorUserId: string): Promise<void>;
  /** For BUILT_IN_TYPES: who approves this record. */
  builtInSteps?(orgId: string, recordId: string): Promise<IApprovalPolicyStep[]>;
  /**
   * The request's amount is the proposed change's (e.g. a contract's new value), not the record's as it stands,
   * so deciding doesn't restart it when the record's amount differs. The gate ties the approval to the change.
   */
  amountFromChange?: boolean;
  /** Extra check on whoever approves, delegates included; throws to refuse. */
  assertCanApprove?(orgId: string, recordId: string, userId: string): Promise<void>;
}

const adapters = new Map<ApprovalRecordType, ApprovalAdapter>();

export function registerApprovalAdapter(adapter: ApprovalAdapter): void {
  adapters.set(adapter.type, adapter);
}

let loaded: Promise<unknown> | null = null;

/** Adapters import module services, which import the engine; loading them lazily avoids an import cycle. */
export async function getApprovalAdapter(type: ApprovalRecordType): Promise<ApprovalAdapter | undefined> {
  if (!adapters.has(type)) {
    loaded ??= import('./approvalAdapters');
    await loaded;
  }
  return adapters.get(type);
}

export async function listApprovalAdapters(): Promise<ApprovalAdapter[]> {
  loaded ??= import('./approvalAdapters');
  await loaded;
  return [...adapters.values()];
}
