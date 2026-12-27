import mongoose from 'mongoose';
import { ServiceTicket } from '../../service-desk/models/serviceTicket.model';
import { recordCustomerReply } from '../../service-desk/customerReply';
import { CustomerRequest } from '../customer-request/customerRequest.model';
import { contactIdsOfPortalUser } from '../../crm/contacts/contacts.service';
import { CrmAccount } from '../../crm/models/crmAccount.model';
import { userHasPermission } from '../../../shared/constants/legacyPermissionMap';
import { ApiError } from '../../../utils/ApiError';

function publicTicketShape(ticket: {
  _id: unknown;
  subject: string;
  description?: string;
  status: string;
  priority: string;
  workClassification?: string;
  comments?: Array<{ body: string; authorName?: string; internal?: boolean; createdAt: Date }>;
  customerRequestId?: unknown;
  createdAt?: Date;
  updatedAt?: Date;
}) {
  return {
    _id: ticket._id,
    subject: ticket.subject,
    description: ticket.description,
    status: ticket.status,
    priority: ticket.priority,
    workClassification: ticket.workClassification,
    customerRequestId: ticket.customerRequestId,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
    comments: (ticket.comments ?? [])
      .filter((c) => !c.internal)
      .map((c) => ({
        body: c.body,
        authorName: c.authorName,
        createdAt: c.createdAt,
      })),
  };
}

/** The tickets a portal user may open. */
export async function orgTicketFilter(orgId: string, userId: string, permissions: string[]) {
  const account = await CrmAccount.findOne({ customerOrgId: orgId }).select('_id').lean();
  const requestFilter: Record<string, unknown> = { customerOrgId: orgId };
  if (!userHasPermission(permissions, 'requests:view_all')) {
    requestFilter.createdBy = userId;
  }
  const requestIds = await CustomerRequest.find(requestFilter).distinct('_id');
  const or: Record<string, unknown>[] = [{ customerRequestId: { $in: requestIds } }];
  if (account && userHasPermission(permissions, 'requests:view_all')) {
    or.push({ accountId: account._id });
  }
  // Tickets support logged with this person as the contact: by phone, email or WhatsApp (AUT-101).
  const contactIds = await contactIdsOfPortalUser(orgId, userId);
  if (contactIds.length) or.push({ contactId: { $in: contactIds } });
  return { $or: or, customerVisible: { $ne: false } };
}

export async function listTickets(orgId: string, userId: string, permissions: string[]) {
  const filter = await orgTicketFilter(orgId, userId, permissions);
  const tickets = await ServiceTicket.find(filter)
    .select('subject status priority workClassification customerRequestId createdAt updatedAt')
    .sort({ createdAt: -1 })
    .lean();
  return { tickets: tickets.map((t) => publicTicketShape(t)) };
}

export async function getTicket(orgId: string, ticketId: string, userId: string, permissions: string[]) {
  const filter = await orgTicketFilter(orgId, userId, permissions);
  const ticket = await ServiceTicket.findOne({ _id: ticketId, ...filter }).lean();
  if (!ticket) throw new ApiError(404, 'Ticket not found');
  return publicTicketShape(ticket);
}

export async function addCustomerComment(
  orgId: string,
  ticketId: string,
  userId: string,
  authorName: string,
  body: string,
  permissions: string[]
) {
  const filter = await orgTicketFilter(orgId, userId, permissions);
  const ticket = await ServiceTicket.findOne({ _id: ticketId, ...filter });
  if (!ticket) throw new ApiError(404, 'Ticket not found');
  // The same as a reply by email: reopens a pending or resolved ticket and tells the assignee (AUT-228).
  await recordCustomerReply(ticket, {
    authorId: mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : undefined,
    authorName,
    author: authorName,
    body: body.trim(),
  });
  return publicTicketShape(ticket.toObject());
}
