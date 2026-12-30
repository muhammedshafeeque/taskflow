/**
 * Offboarding after a lost renewal (AUT-299). When the renewal deal is lost, the contract gets the day support
 * ends (its end date) and an offboarding checklist as one-off obligations we owe, with due dates up to that day,
 * so they get the usual reminders and missed alerts. The customer's open tickets are flagged with the day support
 * ends and get an internal note. Reopening the renewal deal (AUT-298) cancels what is still open and clears the
 * flags.
 */
import mongoose from 'mongoose';
import { CrmContract, type ICrmContract, type ICrmContractObligation } from '../models/crmContract.model';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { startOfUtcDay } from './contractLifecycle.service';

const DAY = 24 * 60 * 60 * 1000;
const MAX_OBLIGATIONS = 50;
const OPEN_TICKET = ['open', 'pending', 'in_progress'];
const fmt = (d: Date) => d.toISOString().slice(0, 10);

type ContractLike = Pick<ICrmContract, 'title' | 'endDate' | 'accountId' | 'customerOrgId' | 'renewalOwnerId' | 'obligations' | 'taskflowOrganizationId'> & {
  _id: mongoose.Types.ObjectId;
};

/** The checklist for a contract whose support ends on `ends`, with due dates no earlier than today. */
export function offboardingChecklist(ends: Date, openTickets: number, now = new Date()): Array<{ title: string; dueDate: Date }> {
  const today = startOfUtcDay(now).getTime();
  const end = startOfUtcDay(ends).getTime();
  const at = (t: number) => new Date(Math.max(today, t));
  return [
    { title: `Tell the customer that support ends on ${fmt(new Date(end))}`, dueDate: at(Math.min(end - 30 * DAY, today + 7 * DAY)) },
    { title: 'Hand over documentation, credentials and work in progress', dueDate: at(end - 7 * DAY) },
    { title: openTickets ? `Resolve or hand over the ${openTickets} open ticket${openTickets === 1 ? '' : 's'}` : 'Resolve or hand over open tickets', dueDate: at(end) },
    { title: 'Send the final invoice', dueDate: at(end) },
    { title: 'Remove the customer’s portal and system access', dueDate: at(end + DAY) },
  ];
}

function ticketFilter(c: ContractLike) {
  const or: Record<string, unknown>[] = [{ contractId: c._id }];
  if (c.accountId) or.push({ accountId: c.accountId });
  if (c.customerOrgId) or.push({ customerOrgId: c.customerOrgId });
  return { taskflowOrganizationId: c.taskflowOrganizationId, status: { $in: OPEN_TICKET }, $or: or };
}

/** Starts offboarding once; a second call for the same contract does nothing. */
export async function startOffboarding(c: ContractLike, opts: { dealId?: unknown; now?: Date } = {}): Promise<{ tasks: number; ticketsFlagged: number; supportEndsOn: Date }> {
  const now = opts.now ?? new Date();
  const supportEndsOn = startOfUtcDay(c.endDate ? new Date(c.endDate) : now);
  const filter = ticketFilter(c);
  const tickets = await ServiceTicket.find(filter).select('_id').limit(500).lean();
  const room = Math.max(0, MAX_OBLIGATIONS - (c.obligations ?? []).length);
  const items: ICrmContractObligation[] = offboardingChecklist(supportEndsOn, tickets.length, now)
    .slice(0, room)
    .map((x) => ({
      _id: new mongoose.Types.ObjectId(),
      title: x.title,
      party: 'us',
      kind: 'offboarding',
      recurrence: 'once',
      dueDate: x.dueDate,
      ownerId: c.renewalOwnerId ?? undefined,
      status: 'open',
      history: [],
    }));
  const set = await CrmContract.updateOne(
    { _id: c._id, offboarding: { $exists: false } },
    {
      $set: {
        offboarding: {
          supportEndsOn,
          dealId: opts.dealId && mongoose.isValidObjectId(String(opts.dealId)) ? new mongoose.Types.ObjectId(String(opts.dealId)) : undefined,
          startedAt: now,
          ticketsFlagged: tickets.length,
        },
      },
      ...(items.length ? { $push: { obligations: { $each: items } } } : {}),
    }
  );
  if (!set.modifiedCount) return { tasks: 0, ticketsFlagged: 0, supportEndsOn };
  if (tickets.length) {
    await ServiceTicket.updateMany(
      { _id: { $in: tickets.map((t) => t._id) } },
      {
        $set: { supportEndsOn, supportEndsContractId: c._id },
        $push: {
          comments: {
            authorName: 'Contract renewals',
            internal: true,
            body: `Support for this customer ends on ${fmt(supportEndsOn)}: the renewal of "${c.title}" was lost. Resolve or hand over this ticket before then; it loses its SLA once the contract expires.`,
            createdAt: now,
          },
        },
      }
    );
  }
  return { tasks: items.length, ticketsFlagged: tickets.length, supportEndsOn };
}

/** Undoes offboarding when the renewal deal is reopened: open checklist items are cancelled and flags cleared. */
export async function stopOffboarding(contractId: mongoose.Types.ObjectId | string, now = new Date()): Promise<void> {
  const id = new mongoose.Types.ObjectId(String(contractId));
  const c = await CrmContract.findById(id).select('title offboarding obligations').lean();
  if (!c?.offboarding) return;
  const obligations = (c.obligations ?? []).map((o) => (o.kind === 'offboarding' && o.status === 'open' ? { ...o, status: 'cancelled' as const } : o));
  await CrmContract.updateOne({ _id: id }, { $set: { obligations }, $unset: { offboarding: 1 } });
  await ServiceTicket.updateMany(
    { supportEndsContractId: id, status: { $in: OPEN_TICKET } },
    {
      $unset: { supportEndsOn: 1, supportEndsContractId: 1 },
      $push: { comments: { authorName: 'Contract renewals', internal: true, body: `Support no longer ends: the renewal deal of "${c.title}" was reopened.`, createdAt: now } },
    }
  );
  await ServiceTicket.updateMany({ supportEndsContractId: id }, { $unset: { supportEndsOn: 1, supportEndsContractId: 1 } });
}
