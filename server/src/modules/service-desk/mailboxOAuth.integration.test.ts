/**
 * AUT-358: a support mailbox signed in with Microsoft 365 or Google. The admin is sent to the provider, the callback
 * makes the mailbox with that provider's servers, mail is read and replies sent with an access token (XOAUTH2), and a
 * revoked sign-in counts as a failed check that pauses the mailbox like a wrong password.
 */
import { Readable } from 'stream';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../config/env';
import { Organization } from '../organizations/organization.model';
import { ServiceTicket } from './models/serviceTicket.model';
import { SupportMailbox } from './models/supportMailbox.model';
import { emailTicketReply, pollAllMailboxes, PAUSE_AFTER } from './emailInbound';
import { listMailboxes, saveMailbox } from './supportMailboxes.service';
import { finishMailboxOAuth, forgetMailboxToken, mailboxOAuthProviders, startMailboxOAuth } from './mailboxOAuth';

const imapAuth: Array<Record<string, unknown>> = [];
const smtpAuth: Array<Record<string, unknown>> = [];
const inbox = [{ uid: 1, messageId: '<m1@x>', from: 'pat@client.test', subject: 'Printer broken', text: 'It does not print' }];
let tokenValid = true;

jest.mock('imapflow', () => ({
  ImapFlow: class {
    auth: Record<string, unknown>;
    mailbox = { uidValidity: BigInt(3) };
    constructor(opts: { auth: Record<string, unknown> }) {
      this.auth = opts.auth;
      imapAuth.push(opts.auth);
    }
    async connect() {
      if (this.auth.accessToken !== 'access-1' && this.auth.accessToken !== 'access-2') throw new Error('AUTHENTICATE failed');
    }
    async getMailboxLock() {
      return { release: () => undefined };
    }
    async search() {
      return inbox.map((m) => m.uid);
    }
    async fetchOne(uid: string) {
      const m = inbox.find((x) => String(x.uid) === uid)!;
      return { envelope: { messageId: m.messageId, subject: m.subject, from: [{ address: m.from, name: 'Pat' }] }, bodyStructure: { type: 'text/plain', part: '1' }, headers: Buffer.from('') };
    }
    async download(uid: string) {
      return { content: Readable.from([Buffer.from(inbox.find((x) => String(x.uid) === uid)!.text)]) };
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
  default: { createTransport: (o: { auth: Record<string, unknown> }) => ({ sendMail: async () => smtpAuth.push(o.auth), verify: async () => true }) },
}));
jest.mock('../../services/email.service', () => ({ __esModule: true, applyEmailBrand: (h: string) => h, sendCustomerEmail: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../auth/usersWithPermission', () => ({ usersWithPermission: jest.fn().mockResolvedValue(['mail-admin']) }));
jest.setTimeout(120_000);

const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;
const tokenRequests: Array<Record<string, string>> = [];
const realFetch = global.fetch;
let mongo: MongoMemoryServer;
let org = '';
const userId = String(new mongoose.Types.ObjectId());
let clock = Date.now();
const later = () => new Date((clock += 5 * 60_000));

beforeAll(async () => {
  Object.assign(env, { azureAdClientId: 'ms-app', azureAdClientSecret: 'ms-secret', googleClientId: '', googleClientSecret: '' });
  global.fetch = jest.fn(async (_url: unknown, init?: { body?: string }) => {
    const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
    tokenRequests.push(body);
    if (body.grant_type === 'authorization_code') {
      return new Response(JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, id_token: idToken('Support@Alpha.test') }), { status: 200 });
    }
    if (!tokenValid) return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'AADSTS70000: consent revoked' }), { status: 400 });
    return new Response(JSON.stringify({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }), { status: 200 });
  }) as never;
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  org = String((await Organization.create({ name: 'Alpha', slug: 'aut358', createdBy: new mongoose.Types.ObjectId() }))._id);
});
afterAll(async () => {
  global.fetch = realFetch;
  await mongoose.disconnect();
  await mongo?.stop();
});

it('offers only the sign-ins this server is set up for', () => {
  expect(mailboxOAuthProviders().map((p) => [p.provider, p.available])).toEqual([['microsoft', true], ['google', false]]);
});

it('connects a Microsoft 365 mailbox with no password, reads mail into tickets and replies from it with a token', async () => {
  const url = new URL(await startMailboxOAuth(org, userId, 'microsoft'));
  expect(url.pathname).toMatch(/\/oauth2\/v2\.0\/authorize$/);
  expect(url.searchParams.get('scope')).toContain('IMAP.AccessAsUser.All');
  expect(url.searchParams.get('redirect_uri')).toBe(`${env.apiPublicUrl}/api/service/mailboxes/oauth/microsoft/callback`);
  const state = url.searchParams.get('state')!;

  // A state that was never issued, or the wrong provider, does nothing.
  expect((await finishMailboxOAuth('microsoft', 'code', 'made-up')).ok).toBe(false);
  expect((await finishMailboxOAuth('google', 'code', state)).ok).toBe(false);
  // That state was used up by the wrong-provider try, so start again.
  const state2 = new URL(await startMailboxOAuth(org, userId, 'microsoft')).searchParams.get('state')!;
  const done = await finishMailboxOAuth('microsoft', 'the-code', state2);
  expect(done).toMatchObject({ ok: true, message: 'support@alpha.test is connected with Microsoft 365.' });
  expect(tokenRequests.at(-1)).toMatchObject({ grant_type: 'authorization_code', code: 'the-code', client_id: 'ms-app' });
  expect(tokenRequests.at(-1)!.code_verifier).toBeTruthy();

  const [m] = await listMailboxes(org);
  expect(m).toMatchObject({ address: 'support@alpha.test', authType: 'oauth', oauthProvider: 'microsoft', oauthAccount: 'support@alpha.test', hasPassword: false, imap: { host: 'outlook.office365.com', port: 993 }, smtp: { host: 'smtp.office365.com', port: 587, secure: false } });
  const stored = await SupportMailbox.findById(m.id).select('+oauthRefreshEnc').lean();
  expect(stored?.oauthRefreshEnc).toBeTruthy();
  expect(stored?.oauthRefreshEnc).not.toContain('refresh-1');
  // The usual settings can still be changed without a password, but the servers stay Microsoft's.
  await saveMailbox(org, userId, { defaultQueue: 'it', imap: { host: 'imap.elsewhere.test' } }, m.id);
  expect((await listMailboxes(org))[0]).toMatchObject({ defaultQueue: 'it', imap: { host: 'outlook.office365.com' } });
  await expect(saveMailbox(org, userId, { password: 'p' }, m.id)).rejects.toThrow(/takes no password/);

  await pollAllMailboxes();
  expect(imapAuth.at(-1)).toEqual({ user: 'support@alpha.test', accessToken: 'access-1' });
  const [ticket] = await ServiceTicket.find({ taskflowOrganizationId: org }).lean();
  expect(ticket).toMatchObject({ subject: 'Printer broken', requesterEmail: 'pat@client.test' });

  await emailTicketReply(ticket as never, 'Fixed it', 'Agent');
  expect(smtpAuth.at(-1)).toEqual({ type: 'OAuth2', user: 'support@alpha.test', accessToken: 'access-1' });
});

it('refreshes the token, keeps a new refresh token, and pauses the mailbox once access is taken back', async () => {
  const m = (await SupportMailbox.findOne({ address: 'support@alpha.test' }).select('+oauthRefreshEnc').lean())!;
  forgetMailboxToken(m._id);
  await pollAllMailboxes(later());
  expect(tokenRequests.at(-1)).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'refresh-1' });
  expect(imapAuth.at(-1)).toMatchObject({ accessToken: 'access-2' });
  const after = (await SupportMailbox.findById(m._id).select('+oauthRefreshEnc').lean())!;
  expect(after.oauthRefreshEnc).not.toBe(m.oauthRefreshEnc);

  tokenValid = false;
  for (let i = 0; i < PAUSE_AFTER; i++) {
    forgetMailboxToken(m._id);
    await pollAllMailboxes(later());
  }
  const [state] = await listMailboxes(org);
  expect(state.lastError).toMatch(/Microsoft 365 access for support@alpha.test has expired or was taken back/);
  expect(state.paused).toBe(true);
});
