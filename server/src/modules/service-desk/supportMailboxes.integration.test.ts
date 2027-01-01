/**
 * AUT-250: support mailboxes per workspace and queue. Each mailbox opens tickets in its own workspace and queue,
 * reads a message once, never adds to another workspace's ticket, sends replies from itself, and a broken
 * mailbox doesn't stop the others.
 */
import { Readable } from 'stream';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../organizations/organization.model';
import { ServiceTicket } from './models/serviceTicket.model';
import { SupportMailbox } from './models/supportMailbox.model';
import { emailTicketReply, pollAllMailboxes, PAUSE_AFTER } from './emailInbound';
import { listMailboxes, saveMailbox } from './supportMailboxes.service';
import { notifyUser } from '../notifications/notificationDispatch.service';

type Mail = { uid: number; messageId: string; from: string; subject: string; text: string };
const inboxes: Record<string, Mail[]> = {};
const sent: Array<{ host: string; from: string; to: string; subject: string }> = [];

jest.mock('imapflow', () => ({
  ImapFlow: class {
    host: string;
    pass: string;
    mailbox = { uidValidity: BigInt(7) };
    constructor(opts: { host: string; auth: { pass: string } }) {
      this.host = opts.host;
      this.pass = opts.auth.pass;
    }
    async connect() {
      if (this.pass !== 'right') throw new Error('Authentication failed');
    }
    async getMailboxLock() {
      return { release: () => undefined };
    }
    async search(q: { uid?: string; seen?: boolean }) {
      const from = q.uid ? Number(q.uid.split(':')[0]) : 0;
      return (inboxes[this.host] ?? []).filter((m) => m.uid >= from).map((m) => m.uid);
    }
    async fetchOne(uid: string) {
      const m = (inboxes[this.host] ?? []).find((x) => String(x.uid) === uid);
      return m && { envelope: { messageId: m.messageId, subject: m.subject, from: [{ address: m.from, name: 'Pat Doe' }] }, bodyStructure: { type: 'text/plain', part: '1' }, headers: Buffer.from('') };
    }
    async download(uid: string) {
      const m = (inboxes[this.host] ?? []).find((x) => String(x.uid) === uid)!;
      return { content: Readable.from([Buffer.from(m.text)]) };
    }
    async messageFlagsAdd() {
      return true;
    }
    async logout() {
      return undefined;
    }
  },
}));
jest.mock('nodemailer', () => ({
  __esModule: true,
  default: {
    createTransport: (o: { host: string }) => ({
      sendMail: async (m: { from: string; to: string; subject: string }) => sent.push({ host: o.host, from: m.from, to: m.to, subject: m.subject }),
      verify: async () => true,
    }),
  },
}));
jest.mock('../../services/email.service', () => ({
  __esModule: true,
  applyEmailBrand: (h: string) => h,
  sendCustomerEmail: jest.fn(async (to: string, subject: string) => sent.push({ host: 'server', from: 'server', to, subject })),
}));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../auth/usersWithPermission', () => ({ usersWithPermission: jest.fn().mockResolvedValue(['mail-admin']) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let orgA = '';
let orgB = '';
const userId = String(new mongoose.Types.ObjectId());
const imap = (host: string) => ({ host, port: 993 });

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  orgA = String((await Organization.create({ name: 'Alpha', slug: 'aut250a', createdBy: new mongoose.Types.ObjectId() }))._id);
  orgB = String((await Organization.create({ name: 'Beta', slug: 'aut250b', createdBy: new mongoose.Types.ObjectId() }))._id);
  await saveMailbox(orgA, userId, { name: 'Support', address: 'support@alpha.test', imap: imap('imap.alpha'), password: 'right' });
  await saveMailbox(orgA, userId, { name: 'Billing', address: 'billing@alpha.test', imap: imap('imap.alpha-billing'), smtp: { host: 'smtp.alpha', port: 465 }, password: 'right', defaultQueue: 'billing', defaultPriority: 'high' });
  await saveMailbox(orgB, userId, { name: 'Help', address: 'help@beta.test', imap: imap('imap.beta'), password: 'right' });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

// Tickets from two mailboxes can be created in the same millisecond, so no check below relies on their order (AUT-396).
const ticketsOf = (org: string) => ServiceTicket.find({ taskflowOrganizationId: org }).sort({ createdAt: 1, _id: 1 }).lean();

it('never sends a password back, and one address belongs to one workspace', async () => {
  const shown = JSON.stringify(await listMailboxes(orgA));
  expect(shown).not.toContain('right');
  expect(shown).toContain('"hasPassword":true');
  await expect(saveMailbox(orgB, userId, { address: 'support@alpha.test', imap: imap('imap.x'), password: 'p' })).rejects.toThrow(/already set up/);
});

it('opens tickets in each mailbox’s own workspace and queue, and reads a message once', async () => {
  inboxes['imap.alpha'] = [{ uid: 1, messageId: '<a1@x>', from: 'pat@customer.test', subject: 'Printer broken', text: 'It jams.' }];
  inboxes['imap.alpha-billing'] = [{ uid: 1, messageId: '<b1@x>', from: 'pat@customer.test', subject: 'Invoice question', text: 'Wrong amount.' }];
  inboxes['imap.beta'] = [{ uid: 1, messageId: '<c1@x>', from: 'sam@other.test', subject: 'Login issue', text: 'Can’t sign in.' }];
  expect(await pollAllMailboxes(new Date())).toBe(3);
  const a = await ticketsOf(orgA);
  // The two mailboxes are read side by side, so which ticket lands first can vary.
  expect(a.map((t) => [t.subject, t.queue, t.priority]).sort((x, y) => y[0].localeCompare(x[0]))).toEqual([
    ['Printer broken', 'email', 'medium'],
    ['Invoice question', 'billing', 'high'],
  ]);
  expect((await ticketsOf(orgB)).map((t) => t.subject)).toEqual(['Login issue']);
  // The billing mailbox acknowledges from itself; the others from the server's sender.
  expect(sent).toEqual(expect.arrayContaining([expect.objectContaining({ host: 'smtp.alpha', from: expect.stringContaining('billing@alpha.test'), to: 'pat@customer.test' })]));

  // Same message again under a new number, and a second check: nothing new.
  inboxes['imap.alpha'].push({ uid: 2, messageId: '<a1@x>', from: 'pat@customer.test', subject: 'Printer broken', text: 'It jams.' });
  await SupportMailbox.updateMany({}, { $set: { lastCheckAt: null } });
  expect(await pollAllMailboxes(new Date())).toBe(0);
  expect(await ServiceTicket.countDocuments({ taskflowOrganizationId: orgA })).toBe(2);
});

it('adds a reply only to a ticket of the mailbox’s own workspace', async () => {
  const betaTicket = (await ticketsOf(orgB))[0];
  const alphaTicket = (await ticketsOf(orgA)).find((t) => t.subject === 'Printer broken')!;
  inboxes['imap.alpha'].push(
    { uid: 3, messageId: '<a3@x>', from: 'sam@other.test', subject: `Re: Login issue [TKT-${betaTicket.emailRef}]`, text: 'Still broken' },
    { uid: 4, messageId: '<a4@x>', from: 'pat@customer.test', subject: `Re: Printer broken [TKT-${alphaTicket.emailRef}]`, text: 'More detail\n\nOn Mon, someone wrote:\n> old' }
  );
  await SupportMailbox.updateMany({}, { $set: { lastCheckAt: null } });
  await pollAllMailboxes(new Date());
  expect((await ServiceTicket.findById(betaTicket._id).lean())?.comments ?? []).toHaveLength(0);
  expect(await ServiceTicket.countDocuments({ taskflowOrganizationId: orgA, subject: /Login issue/ })).toBe(1);
  const comments = (await ServiceTicket.findById(alphaTicket._id).lean())?.comments ?? [];
  expect(comments.map((c) => c.body)).toEqual(['More detail']);
});

it('sends agent replies from the mailbox the ticket came in on', async () => {
  const billing = (await ServiceTicket.findOne({ taskflowOrganizationId: orgA, queue: 'billing' }))!;
  sent.length = 0;
  await emailTicketReply(billing, 'We fixed the amount.', 'Alex');
  expect(sent).toEqual([expect.objectContaining({ host: 'smtp.alpha', from: expect.stringContaining('billing@alpha.test'), to: 'pat@customer.test', subject: expect.stringContaining(`[TKT-${billing.emailRef}]`) })]);
});

it('records a wrong password, keeps checking the others, and pauses after repeated failures', async () => {
  const bad = await saveMailbox(orgB, userId, { name: 'Sales', address: 'sales@beta.test', imap: imap('imap.beta-sales'), password: 'wrong' });
  inboxes['imap.beta'].push({ uid: 2, messageId: '<c2@x>', from: 'sam@other.test', subject: 'Another', text: 'x' });
  for (let i = 0; i < PAUSE_AFTER; i++) {
    await SupportMailbox.updateMany({}, { $set: { lastCheckAt: null } });
    await pollAllMailboxes(new Date());
  }
  expect(await ServiceTicket.countDocuments({ taskflowOrganizationId: orgB, subject: 'Another' })).toBe(1);
  const row = (await listMailboxes(orgB)).find((m) => m.id === bad.id)!;
  expect(row).toMatchObject({ paused: true, failures: PAUSE_AFTER, lastError: 'Authentication failed' });
  expect(notifyUser).toHaveBeenCalledWith(expect.objectContaining({ userId: 'mail-admin', title: expect.stringContaining('sales@beta.test') }));
  // Saving it again resumes it.
  expect(await saveMailbox(orgB, userId, { password: 'right' }, bad.id)).toMatchObject({ paused: false, failures: 0 });
});
