/** AUT-172: shared rate limits, account lock after wrong passwords, a cap on two-factor codes, no code reuse. */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import crypto from 'crypto';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../config/env';
import { User } from './user.model';
import * as authService from './auth.service';
import * as twoFactor from './twoFactor.service';
import { hotp, generateSecret } from '../../services/totp';
import { encryptSecret } from '../../utils/secretCrypto';
import { hitCounter, rateLimit } from '../../middleware/rateLimit';
import { RateLimitCounter } from '../../middleware/rateLimitCounter.model';
import { updatePlatformSettings } from '../platformSettings/platformSettings.service';
import { AuditLog } from '../auditLogs/auditLog.model';
import { sendAccountLockedEmail } from '../../services/email.service';
import { failedSignInDelayMs } from './loginLockout';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/email.service', () => ({
  ...jest.requireActual('../../services/email.service'),
  sendAccountLockedEmail: jest.fn().mockResolvedValue(undefined),
}));
jest.setTimeout(180_000);

let mongo: MongoMemoryServer;
let userId = '';
let secret = '';
const admin = { id: new mongoose.Types.ObjectId().toString(), permissions: [] } as never;
const PASSWORD = 'Passw0rd!x';
let wasPasswordAuth: boolean;

const step = () => Math.floor(Date.now() / 1000 / 30);
const login = (password: string) => authService.login({ email: 'ana@example.com', password } as never);
const codeOf = (err: unknown) => (err as { statusCode?: number }).statusCode;
async function loginStatus(password: string): Promise<number> {
  try {
    await login(password);
    return 200;
  } catch (err) {
    return codeOf(err) ?? 500;
  }
}
async function auditCount(action: string, expected: number) {
  for (let i = 0; i < 40; i++) {
    const n = await AuditLog.countDocuments({ action });
    if (n >= expected) return n;
    await new Promise((r) => setTimeout(r, 25));
  }
  return AuditLog.countDocuments({ action });
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  wasPasswordAuth = env.isEmailPasswordAuthEnabled;
  (env as { isEmailPasswordAuthEnabled: boolean }).isEmailPasswordAuthEnabled = true;
});
afterAll(async () => {
  (env as { isEmailPasswordAuthEnabled: boolean }).isEmailPasswordAuthEnabled = wasPasswordAuth;
  await mongoose.disconnect();
  await mongo?.stop();
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await RateLimitCounter.syncIndexes();
  (sendAccountLockedEmail as jest.Mock).mockClear();
  await updatePlatformSettings({ loginLockoutAttempts: 3, loginLockoutMinutes: 15 }, admin);
  secret = generateSecret();
  const u = await User.create({ email: 'ana@example.com', name: 'Ana', password: PASSWORD, mustChangePassword: false, role: 'user' });
  userId = String(u._id);
});

describe('shared rate limits (AUT-172)', () => {
  it('counts in the database, so every server instance sees the same number', async () => {
    await hitCounter('rl:test:a', 60_000);
    await hitCounter('rl:test:a', 60_000);
    const b = await hitCounter('rl:test:a', 60_000);
    expect(b.count).toBe(3);
    expect((await RateLimitCounter.findById('rl:test:a').lean())?.count).toBe(3);
  });

  it('starts a new window once the old one has ended', async () => {
    await RateLimitCounter.create({ _id: 'rl:test:b', count: 50, resetAt: new Date(Date.now() - 1000) });
    expect((await hitCounter('rl:test:b', 60_000)).count).toBe(1);
  });

  it('counts first hits that arrive together correctly', async () => {
    const all = await Promise.all(Array.from({ length: 8 }, () => hitCounter('rl:test:c', 60_000)));
    expect(all.map((b) => b.count).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('a shared limiter refuses past its limit', async () => {
    const app = express();
    app.use(express.json());
    app.post('/x', rateLimit('aut172_test', { max: 2, windowSec: 60 }, () => 'same', { shared: true }), (_req, res) => {
      res.json({ ok: true });
    });
    const server: Server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) statuses.push((await fetch(`${base}/x`, { method: 'POST' })).status);
      expect(statuses).toEqual([200, 200, 429]);
    } finally {
      server.close();
    }
  });
});

describe('account lock after wrong passwords (AUT-172)', () => {
  it('locks after the set number of wrong passwords, refuses the right one while locked, and emails the person', async () => {
    expect(await loginStatus('wrong-1')).toBe(401);
    expect(await loginStatus('wrong-2')).toBe(401);
    expect(await loginStatus('wrong-3')).toBe(429);
    expect(await loginStatus(PASSWORD)).toBe(429);
    expect(sendAccountLockedEmail).toHaveBeenCalledTimes(1);
    expect((sendAccountLockedEmail as jest.Mock).mock.calls[0][0]).toBe('ana@example.com');
    expect(await auditCount('auth.login_failed', 3)).toBe(3);
    expect(await auditCount('auth.account_locked', 1)).toBe(1);
  });

  it('unlocks when the lock time has passed', async () => {
    for (const p of ['a', 'b', 'c']) await loginStatus(p);
    await User.updateOne({ _id: userId }, { $set: { lockedUntil: new Date(Date.now() - 1000) } });
    expect(await loginStatus(PASSWORD)).toBe(200);
  });

  it('a password reset ends the lock', async () => {
    for (const p of ['a', 'b', 'c']) await loginStatus(p);
    const hash = crypto.createHash('sha256').update('reset-172').digest('hex');
    await User.updateOne({ _id: userId }, { $set: { passwordResetToken: hash, passwordResetExpires: new Date(Date.now() + 60_000) } });
    await authService.resetPassword('reset-172', 'N3w-Passw0rd!x');
    expect(await loginStatus('N3w-Passw0rd!x')).toBe(200);
  });

  it('a successful sign-in clears the count', async () => {
    expect(await loginStatus('a')).toBe(401);
    expect(await loginStatus('b')).toBe(401);
    expect(await loginStatus(PASSWORD)).toBe(200);
    expect(await loginStatus('c')).toBe(401);
    expect(await loginStatus('d')).toBe(401);
    expect(await loginStatus(PASSWORD)).toBe(200);
  });

  it('0 turns locking off', async () => {
    await updatePlatformSettings({ loginLockoutAttempts: 0 }, admin);
    for (let i = 0; i < 6; i++) expect(await loginStatus(`bad-${i}`)).toBe(401);
    expect(await loginStatus(PASSWORD)).toBe(200);
  });

  it('rejects lock settings out of range', async () => {
    await expect(updatePlatformSettings({ loginLockoutAttempts: 101 }, admin)).rejects.toThrow(/0 \(off\) to 100/);
    await expect(updatePlatformSettings({ loginLockoutMinutes: 0 }, admin)).rejects.toThrow(/1 to 1440/);
  });

  it('slows replies to wrong guesses after a few', () => {
    expect(failedSignInDelayMs(3)).toBe(0);
    expect(failedSignInDelayMs(5)).toBe(500);
    expect(failedSignInDelayMs(50)).toBe(2000);
  });
});

describe('two-factor codes (AUT-172)', () => {
  beforeEach(async () => {
    await updatePlatformSettings({ loginLockoutAttempts: 100 }, admin);
    await User.updateOne(
      { _id: userId },
      { $set: { twoFactorEnabled: true, twoFactorSecret: encryptSecret(secret), twoFactorRecoveryHashes: [crypto.createHash('sha256').update('rec0very01').digest('hex')] } }
    );
  });
  const verify = async (challenge: string, code: string) => {
    try {
      return { ok: true, userId: await twoFactor.verifyChallenge(challenge, code) };
    } catch (err) {
      return { ok: false, status: codeOf(err), message: (err as Error).message };
    }
  };

  it('a challenge takes at most 5 codes, then even the right one is refused', async () => {
    const challenge = twoFactor.issueChallenge(userId);
    for (let i = 0; i < 4; i++) expect((await verify(challenge, '000000')).message).toBe('Invalid code');
    expect((await verify(challenge, '000000')).message).toMatch(/Too many wrong codes/);
    const right = await verify(challenge, hotp(secret, step()));
    expect(right.ok).toBe(false);
    expect(right.message).toMatch(/Too many wrong codes/);
  });

  it('a new challenge (password entered again) can be answered', async () => {
    const first = twoFactor.issueChallenge(userId);
    for (let i = 0; i < 5; i++) await verify(first, '000000');
    expect((await verify(twoFactor.issueChallenge(userId), hotp(secret, step()))).ok).toBe(true);
  });

  it('a challenge works once', async () => {
    const challenge = twoFactor.issueChallenge(userId);
    expect((await verify(challenge, hotp(secret, step()))).ok).toBe(true);
    expect((await verify(challenge, hotp(secret, step() + 1))).ok).toBe(false);
  });

  it('an authenticator code cannot be used twice, nor an older one after a newer one', async () => {
    const now = hotp(secret, step());
    expect((await verify(twoFactor.issueChallenge(userId), now)).ok).toBe(true);
    expect((await verify(twoFactor.issueChallenge(userId), now)).ok).toBe(false);
    expect((await verify(twoFactor.issueChallenge(userId), hotp(secret, step() - 1))).ok).toBe(false);
    expect((await verify(twoFactor.issueChallenge(userId), hotp(secret, step() + 1))).ok).toBe(true);
  });

  it('a recovery code works once', async () => {
    expect((await verify(twoFactor.issueChallenge(userId), 'rec0very01')).ok).toBe(true);
    expect((await verify(twoFactor.issueChallenge(userId), 'rec0very01')).ok).toBe(false);
  });

  it('wrong codes count toward the account lock', async () => {
    await updatePlatformSettings({ loginLockoutAttempts: 3 }, admin);
    const challenge = twoFactor.issueChallenge(userId);
    await verify(challenge, '000000');
    await verify(challenge, '000000');
    expect((await verify(challenge, '000000')).status).toBe(429);
    expect(await loginStatus(PASSWORD)).toBe(429);
  });

  it('the code that switched two-factor on cannot then be used to sign in', async () => {
    await User.updateOne({ _id: userId }, { $set: { twoFactorEnabled: false, twoFactorLastStep: null } });
    const setup = await twoFactor.beginSetup(userId);
    const code = hotp(setup.secret, step());
    await twoFactor.confirmSetup(userId, code);
    expect((await verify(twoFactor.issueChallenge(userId), code)).ok).toBe(false);
  });
});
