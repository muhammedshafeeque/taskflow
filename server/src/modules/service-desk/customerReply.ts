import type mongoose from 'mongoose';
import type { IServiceTicket } from './models/serviceTicket.model';
import { emitWorkspaceEvent } from '../webhooks/workspaceEvents';
import { notifyUser } from '../notifications/notificationDispatch.service';

export interface CustomerReply {
  body: string;
  authorName: string;
  /** Who it came from, as the webhook event names them (an email address, or the portal user's name). */
  author: string;
  authorId?: mongoose.Types.ObjectId;
}

/**
 * A customer answered a ticket, by email or in the portal (AUT-228). The reply is kept, a ticket waiting on
 * them (pending) or already resolved opens again, webhooks get `ticket.commented`, and the assignee is told.
 */
export async function recordCustomerReply(ticket: IServiceTicket, reply: CustomerReply): Promise<void> {
  ticket.comments.push({
    ...(reply.authorId ? { authorId: reply.authorId } : {}),
    authorName: reply.authorName,
    body: reply.body,
    internal: false,
    createdAt: new Date(),
  });
  if (ticket.status === 'resolved' || ticket.status === 'pending') ticket.status = 'open';
  await ticket.save();
  emitWorkspaceEvent(String(ticket.taskflowOrganizationId), 'ticket.commented', {
    ticketId: String(ticket._id),
    subject: ticket.subject,
    author: reply.author,
    body: reply.body,
  });
  if (ticket.assigneeId) {
    void notifyUser({
      userId: String(ticket.assigneeId),
      eventKey: 'system_alert',
      title: `Customer replied: ${ticket.subject}`,
      body: reply.body.slice(0, 200),
      link: `/service/tickets?ticket=${ticket._id}`,
    }).catch(() => undefined);
  }
}
