/**
 * AUT-414: a person's own mail sync mailbox signed in with Microsoft 365 or Google instead of a password. The callback
 * makes the account with the provider's servers, mail is read and sent with an access token (XOAUTH2), and a revoked
 * sign-in shows as the account's error instead of failing in silence.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../config/env';
import { Organization } from '../organizations/organization.model';
import { MailAccount } from './models/mail.models';
import { mailOAuthProviders } from './mailOAuth';
import { finishMailAccountOAuth, forgetMailAccountToken, publicAccount, sendFromAccount, startMailAccountOAuth, syncAccount, updateAccount } from './mailSync.service';

const imapAuth: Array<Record<string, unknown>> = [];
const smtpAuth: Array<Record<string, unknown>> = [];
let tokenValid = true;

jest.mock('imapflow', () => ({
  ImapFlow: class {
    auth: Record<string, unknown>;
    mailbox = { uidValidity: BigInt(7) };
    constructor(opts: { auth: Record<string, unknown> }) {
      this.auth = opts.auth;
      imapAuth.push(opts.auth);
    }
    async connect() {
      if (!this.auth.accessToken) throw new Error('AUTHENTICATE failed');
    }
    async list() {
      return [{ path: 'INBOX' }];
    }
    async getMailboxLock() {
      return { release: () => undefined };
    }
    async search() {
      return [];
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
jest.setTimeout(120_000);

const idToken = (email: string) => `x.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.y`;
const tokenRequests: Array<Record<string, string>> = [];
const realFetch = global.fetch;
let signedInAs = 'Kim@Alpha.test';
let mongo: MongoMemoryServer;
let org = '';
const kim = String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  Object.assign(env, { azureAdClientId: 'ms-app', azureAdClientSecret: 'ms-secret', googleClientId: '', googleClientSecret: '' });
  global.fetch = jest.fn(async (_url: unknown, init?: { body?: string }) => {
    const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
    tokenRequests.push(body);
    if (body.grant_type === 'authorization_code') {
      return new Response(JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, id_token: idToken(signedInAs) }), { status: 200 });
    }
    if (!tokenValid) return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'consent revoked' }), { status: 400 });
    return new Response(JSON.stringify({ access_token: 'access-2', expires_in: 3600 }), { status: 200 });
  }) as never;
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  org = String((await Organization.create({ name: 'Alpha', slug: 'aut414', createdBy: new mongoose.Types.ObjectId() }))._id);
});
afterAll(async () => {
  global.fetch = realFetch;
  await mongoose.disconnect();
  await mongo?.stop();
});

const stateOf = async (accountId?: string) => new URL(await startMailAccountOAuth(org, kim, 'microsoft', accountId)).searchParams.get('state')!;

it('offers only the sign-ins this server is set up for', async () => {
  expect(mailOAuthProviders().map((p) => [p.provider, p.available])).toEqual([['microsoft', true], ['google', false]]);
  await expect(startMailAccountOAuth(org, kim, 'google')).rejects.toThrow('Google sign-in is not set up on this server');
});

it('connects a mailbox with no password, then syncs and sends with a token', async () => {
  const url = new URL(await startMailAccountOAuth(org, kim, 'microsoft'));
  expect(url.searchParams.get('scope')).toContain('IMAP.AccessAsUser.All');
  expect(url.searchParams.get('redirect_uri')).toBe(`${env.apiPublicUrl}/api/mail/accounts/oauth/microsoft/callback`);
  expect((await finishMailAccountOAuth('microsoft', 'code', 'made-up')).ok).toBe(false);

  const done = await finishMailAccountOAuth('microsoft', 'the-code', url.searchParams.get('state'));
  expect(done).toMatchObject({ ok: true, message: 'kim@alpha.test is connected with Microsoft 365.' });
  expect(tokenRequests.at(-1)).toMatchObject({ grant_type: 'authorization_code', code: 'the-code', client_id: 'ms-app' });
  expect(tokenRequests.at(-1)!.code_verifier).toBeTruthy();
  // The state is used once.
  expect((await finishMailAccountOAuth('microsoft', 'the-code', url.searchParams.get('state'))).ok).toBe(false);

  const stored = await MailAccount.findById(done.accountId).select('+oauthRefreshEnc +credentials').lean();
  expect(stored).toMatchObject({ emailAddress: 'kim@alpha.test', authType: 'oauth', oauthProvider: 'microsoft', imap: { host: 'outlook.office365.com' }, smtp: { host: 'smtp.office365.com' } });
  expect(stored?.credentials).toBeFalsy();
  expect(stored?.oauthRefreshEnc).toBeTruthy();
  expect(stored?.oauthRefreshEnc).not.toContain('refresh-1');
  expect(publicAccount(stored as unknown as Record<string, unknown>)).not.toHaveProperty('oauthRefreshEnc');

  await syncAccount(done.accountId!);
  expect(imapAuth.at(-1)).toEqual({ user: 'kim@alpha.test', accessToken: 'access-1' });
  expect((await MailAccount.findById(done.accountId).lean())?.lastError).toBeUndefined();
  await sendFromAccount(done.accountId!, { to: ['pat@client.test'], subject: 'Hello', body: 'Hi Pat' });
  expect(smtpAuth.at(-1)).toMatchObject({ type: 'OAuth2', user: 'kim@alpha.test', accessToken: 'access-1' });

  // Settings still change, but a password or other servers are refused.
  await updateAccount(done.accountId!, { label: 'Work' } as never);
  await expect(updateAccount(done.accountId!, { imap: { host: 'imap.elsewhere.test' } } as never)).rejects.toThrow('signs in with Microsoft or Google');
});

it('shows a revoked sign-in on the account, and signing in again with the same account fixes it', async () => {
  const acc = await MailAccount.findOne({ emailAddress: 'kim@alpha.test' }).lean();
  const id = String(acc!._id);
  forgetMailAccountToken(id);
  tokenValid = false;
  await syncAccount(id);
  expect((await MailAccount.findById(id).lean())?.lastError).toBe('Microsoft 365 access for kim@alpha.test has expired or was taken back. Sign in again in Email sync.');

  // Signing the mailbox in as another account is refused.
  signedInAs = 'someone@else.test';
  expect(await finishMailAccountOAuth('microsoft', 'c2', await stateOf(id))).toMatchObject({ ok: false, message: 'Sign in with kim@alpha.test to connect that mailbox. You signed in as someone@else.test.' });
  // Someone else's mailbox can't be signed in again.
  await expect(startMailAccountOAuth(org, String(new mongoose.Types.ObjectId()), 'microsoft', id)).rejects.toThrow('Mailbox not found');

  signedInAs = 'kim@alpha.test';
  tokenValid = true;
  expect((await finishMailAccountOAuth('microsoft', 'c3', await stateOf(id))).ok).toBe(true);
  expect((await MailAccount.findById(id).lean())?.lastError).toBeUndefined();
  expect(await MailAccount.countDocuments({ emailAddress: 'kim@alpha.test' })).toBe(1);
  await syncAccount(id);
  expect((await MailAccount.findById(id).lean())?.lastError).toBeUndefined();
});
