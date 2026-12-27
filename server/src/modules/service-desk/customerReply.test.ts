import mongoose from 'mongoose';
import { recordCustomerReply } from './customerReply';
import { emitWorkspaceEvent } from '../webhooks/workspaceEvents';
import { notifyUser } from '../notifications/notificationDispatch.service';
import type { IServiceTicket } from './models/serviceTicket.model';

jest.mock('../webhooks/workspaceEvents', () => ({ emitWorkspaceEvent: jest.fn() }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));

const org = new mongoose.Types.ObjectId();
const agent = new mongoose.Types.ObjectId();

function ticket(status: string, assigneeId?: mongoose.Types.ObjectId) {
  const t: { status: string; comments: unknown[]; save: jest.Mock; [k: string]: unknown } = {
    _id: new mongoose.Types.ObjectId(),
    taskflowOrganizationId: org,
    subject: 'Printer offline',
    status,
    assigneeId,
    comments: [] as unknown[],
    save: jest.fn(async (): Promise<unknown> => t),
  };
  return t;
}

describe('a customer reply on a ticket (AUT-228)', () => {
  beforeEach(() => jest.clearAllMocks());

  it.each(['pending', 'resolved'])('reopens a %s ticket, tells the assignee and sends ticket.commented', async (status) => {
    const t = ticket(status, agent);
    const customer = new mongoose.Types.ObjectId();
    await recordCustomerReply(t as unknown as IServiceTicket, { authorId: customer, authorName: 'Dana', author: 'Dana', body: 'Still broken' });

    expect(t.status).toBe('open');
    expect(t.save).toHaveBeenCalledTimes(1);
    expect(t.comments).toEqual([expect.objectContaining({ authorId: customer, authorName: 'Dana', body: 'Still broken', internal: false })]);
    expect(emitWorkspaceEvent).toHaveBeenCalledWith(String(org), 'ticket.commented', { ticketId: String(t._id), subject: 'Printer offline', author: 'Dana', body: 'Still broken' });
    expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ userId: String(agent), title: 'Customer replied: Printer offline', link: `/service/tickets?ticket=${t._id}` }));
  });

  it('leaves a ticket in progress as it is, and tells nobody when it has no assignee', async () => {
    const t = ticket('in_progress');
    await recordCustomerReply(t as unknown as IServiceTicket, { authorName: 'dana@x.test', author: 'dana@x.test', body: 'Any news?' });
    expect(t.status).toBe('in_progress');
    expect(t.comments[0]).not.toHaveProperty('authorId');
    expect(emitWorkspaceEvent).toHaveBeenCalledWith(String(org), 'ticket.commented', expect.objectContaining({ author: 'dana@x.test' }));
    expect(notifyUser).not.toHaveBeenCalled();
  });
});
