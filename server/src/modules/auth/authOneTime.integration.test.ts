/**
 * AUT-315: Google/Microsoft sign-in codes, the Microsoft state and IDE sign-in sessions live in MongoDB, so a code
 * issued by one API server can be exchanged on another (or after a restart), and each is taken only once.
 */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { AuthOneTime } from './authOneTime.model';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  await AuthOneTime.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const shared = { mongoose, model: jest.requireActual('./authOneTime.model') };

/**
 * A fresh copy of a store module, as another server process would load it: nothing it keeps in memory is shared.
 * Only the database connection (and its models) is the same, as it would be for two servers on one database.
 */
function onAnotherServer<T extends object>(path: string): T {
  let mod: T | undefined;
  jest.isolateModules(() => {
    jest.doMock('mongoose', () => shared.mongoose);
    jest.doMock('./authOneTime.model', () => shared.model);
    mod = jest.requireActual<T>(path);
  });
  return mod!;
}

type CodeStore = typeof import('./oauthCode.store');
type StateStore = typeof import('./microsoftOAuthState');
type IdeStore = typeof import('./ideAuth.session');

describe('Google and Microsoft sign-in code', () => {
  it('is issued on one server, exchanged on another, and refused the second time', async () => {
    const a = onAnotherServer<CodeStore>('./oauthCode.store');
    const b = onAnotherServer<CodeStore>('./oauthCode.store');
    const result = { tokens: { accessToken: 'at', refreshToken: 'rt' } } as never;
    const code = await a.issueOAuthExchangeCode(result, 'taskflow');
    expect(await b.consumeOAuthExchangeCode(code)).toEqual(result);
    expect(await a.consumeOAuthExchangeCode(code)).toBeNull();
    expect(await b.consumeOAuthExchangeCode('not-a-code')).toBeNull();
    // Only a hash of the code is stored.
    expect(await AuthOneTime.countDocuments({ key: code })).toBe(0);
  });

  it('is taken once even when two exchanges arrive at the same moment', async () => {
    const a = onAnotherServer<CodeStore>('./oauthCode.store');
    const code = await a.issueOAuthExchangeCode({ twoFactorRequired: true, challengeToken: 'c' }, 'taskflow');
    const got = await Promise.all(Array.from({ length: 5 }, () => onAnotherServer<CodeStore>('./oauthCode.store').consumeOAuthExchangeCode(code)));
    expect(got.filter(Boolean)).toHaveLength(1);
  });

  it('is refused once it has expired, even before MongoDB removes it', async () => {
    const a = onAnotherServer<CodeStore>('./oauthCode.store');
    const code = await a.issueOAuthExchangeCode({ twoFactorRequired: true, challengeToken: 'c' }, 'taskflow');
    await AuthOneTime.updateMany({ kind: 'oauth_code' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await a.consumeOAuthExchangeCode(code)).toBeNull();
    const ttl = (await AuthOneTime.collection.indexes()).find((i) => i.key.expiresAt === 1);
    expect(ttl?.expireAfterSeconds).toBe(0);
  });
});

describe('Microsoft state', () => {
  it('is checked on another server, once', async () => {
    const a = onAnotherServer<StateStore>('./microsoftOAuthState');
    const b = onAnotherServer<StateStore>('./microsoftOAuthState');
    const state = await a.createMicrosoftOAuthState('https://app.example/login');
    expect(await b.consumeMicrosoftOAuthState(state)).toBe('https://app.example/login');
    expect(await a.consumeMicrosoftOAuthState(state)).toBeNull();
  });
});

describe('IDE sign-in', () => {
  const redirectUri = 'vscode://atrium.atrium-workbench/auth-callback';

  it('starts, is approved and exchanged on three different servers, and the code works once', async () => {
    const start = onAnotherServer<IdeStore>('./ideAuth.session');
    const approve = onAnotherServer<IdeStore>('./ideAuth.session');
    const exchange = onAnotherServer<IdeStore>('./ideAuth.session');
    const session = await start.createIdeSession({ redirectUri, state: 'state-value-123' });
    expect((await approve.getIdeSession(session.sid))?.state).toBe('state-value-123');
    const approved = await approve.approveIdeSession(session.sid, 'user-1');
    expect(approved).toMatchObject({ state: 'state-value-123', redirectUri });
    expect(approved.code.length).toBeGreaterThan(16);
    expect(await exchange.exchangeIdeCode(approved.code, 'state-value-123')).toEqual({ userId: 'user-1' });
    await expect(start.exchangeIdeCode(approved.code, 'state-value-123')).rejects.toThrow('INVALID_CODE');
  });

  it('refuses a wrong state without using up the code, and a code from an earlier approval', async () => {
    const s = onAnotherServer<IdeStore>('./ideAuth.session');
    const session = await s.createIdeSession({ redirectUri, state: 'expected-state' });
    const first = await s.approveIdeSession(session.sid, 'user-2');
    const second = await s.approveIdeSession(session.sid, 'user-2');
    await expect(s.exchangeIdeCode(first.code, 'expected-state')).rejects.toThrow('INVALID_CODE');
    await expect(s.exchangeIdeCode(second.code, 'wrong-state')).rejects.toThrow('STATE_MISMATCH');
    expect(await s.exchangeIdeCode(second.code, 'expected-state')).toEqual({ userId: 'user-2' });
  });

  it('refuses an expired code and an unknown session, and checks the redirect and state', async () => {
    const s = onAnotherServer<IdeStore>('./ideAuth.session');
    await expect(s.createIdeSession({ redirectUri: 'https://evil.example/cb', state: 'state-value-123' })).rejects.toThrow('INVALID_REDIRECT_URI');
    await expect(s.createIdeSession({ redirectUri, state: 'short' })).rejects.toThrow('INVALID_STATE');
    await expect(s.approveIdeSession('nope', 'user-3')).rejects.toThrow('SESSION_NOT_FOUND');
    const session = await s.createIdeSession({ redirectUri, state: 'state-value-456' });
    const approved = await s.approveIdeSession(session.sid, 'user-3');
    await AuthOneTime.updateMany({ kind: 'ide_session' }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(s.exchangeIdeCode(approved.code, 'state-value-456')).rejects.toThrow('EXPIRED');
    expect(await s.getIdeSession(session.sid)).toBeUndefined();
  });
});
