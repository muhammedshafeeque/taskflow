/**
 * AUT-176: passkeys and security keys for staff, and since AUT-323 for customer portal users too. A passkey works as the second step after a password (like an
 * authenticator code), or on its own for passwordless sign-in when it was unlocked with a fingerprint, face or PIN.
 */
import crypto from 'crypto';
import { sendSecurityAlert } from './securityAlerts';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import mongoose, { Schema } from 'mongoose';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import { hitCounter } from '../../middleware/rateLimit';
import { logAudit } from '../auditLogs/logAudit';
import { User } from './user.model';
import { CustomerUser } from '../customer-portal/customer-user/customerUser.model';
import { b64url, newChallenge, rpId, verifyAssertion, verifyRegistration, type StoredKey } from './webauthn';
import { consumeChallenge, readChallenge, checkCurrentCode } from './twoFactor.service';
import { assertNotLocked, assertUserNotLocked } from './loginLockout';
import { PRODUCT_NAME } from '../../config/brand';

const passkeySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    /** Whose account it is: staff (User) or a customer portal user (CustomerUser). Older passkeys have none and are staff's. */
    userType: { type: String, enum: ['user', 'customer'] },
    credentialId: { type: String, required: true, unique: true },
    alg: { type: Number, required: true },
    jwk: { type: Schema.Types.Mixed, required: true },
    signCount: { type: Number, default: 0 },
    transports: { type: [String], default: [] },
    name: { type: String, required: true, trim: true },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true }
);
export const Passkey = mongoose.model('Passkey', passkeySchema);

const TTL = '5m';
const TTL_MS = 5 * 60 * 1000;
const MAX_PASSKEYS = 10;
type Purpose = 'passkey-register' | 'passkey-2fa' | 'passkey-login';
type Token = { purpose: Purpose; challenge: string; sub?: string; cjti?: string; jti?: string; ut?: Who };
export type Who = 'user' | 'customer';
/** The passkeys of one kind of account. */
const mine = (userId: string, who: Who) => (who === 'customer' ? { userId, userType: 'customer' } : { userId, userType: { $ne: 'customer' } });
const whoOf = (p: { userType?: string | null }): Who => (p.userType === 'customer' ? 'customer' : 'user');
async function assertNotLockedAs(userId: string, who: Who) {
  if (who === 'user') return assertUserNotLocked(userId);
  if (!mongoose.Types.ObjectId.isValid(userId)) return;
  const u = await CustomerUser.findById(userId).select('+lockedUntil status').lean();
  if (!u || u.status !== 'active') throw new ApiError(401, 'This account is not active');
  assertNotLocked(u as { lockedUntil?: Date | null });
}

function sign(payload: Omit<Token, 'jti'>) {
  return jwt.sign(payload, env.jwtSecret, { expiresIn: TTL, jwtid: crypto.randomBytes(12).toString('hex') });
}
function read(token: unknown, purpose: Purpose): Token {
  let t: Token;
  try {
    t = jwt.verify(String(token ?? ''), env.jwtSecret) as Token;
  } catch {
    throw new ApiError(401, 'That passkey request has expired. Try again');
  }
  if (t.purpose !== purpose || !t.challenge) throw new ApiError(401, 'That passkey request is for another step');
  return t;
}
/** Each request answers once. */
async function useOnce(t: Token) {
  const { count } = await hitCounter(`passkey:${t.jti}`, TTL_MS);
  if (count > 1) throw new ApiError(401, 'That passkey request was already used. Try again');
}

type Credential = { id?: string; rawId?: string; type?: string; response?: Record<string, string>; transports?: string[] };
// A portal user's handle is marked, so a staff and a portal account can never answer for each other.
const userHandle = (userId: string, who: Who = 'user') => b64url.encode(Buffer.from(who === 'customer' ? `c:${userId}` : userId, 'utf8'));
const pub = (p: { _id: unknown; name: string; createdAt?: Date; lastUsedAt?: Date | null; transports?: string[] }) => ({
  id: String(p._id),
  name: p.name,
  createdAt: p.createdAt,
  lastUsedAt: p.lastUsedAt ?? null,
  transports: p.transports ?? [],
});

async function syncCount(userId: string, who: Who = 'user') {
  const passkeyCount = await Passkey.countDocuments(mine(userId, who));
  if (who === 'customer') await CustomerUser.updateOne({ _id: userId }, { $set: { passkeyCount } });
  else await User.updateOne({ _id: userId }, { $set: { passkeyCount } });
}

export async function listPasskeys(userId: string, who: Who = 'user') {
  return (await Passkey.find(mine(userId, who)).sort({ createdAt: 1 }).lean()).map(pub);
}

/**
 * Adding a passkey can sign in without a password later, so the person proves it is them first: their password,
 * or an authenticator code when two-factor is on. Someone with only Google or Microsoft sign-in and no two-factor
 * has neither, and their open session is the proof.
 */
async function assertProof(userId: string, proof: { password?: unknown; code?: unknown }, who: Who = 'user') {
  const user = (who === 'customer'
    ? await CustomerUser.findById(userId).select('+password twoFactorEnabled').lean()
    : await User.findById(userId).select('+password twoFactorEnabled').lean()) as { password?: string | null; twoFactorEnabled?: boolean } | null;
  if (!user) throw new ApiError(401, 'User not found');
  if (proof.code && user.twoFactorEnabled && (await checkCurrentCode(userId, String(proof.code), who))) return;
  if (proof.password && user.password && (await bcrypt.compare(String(proof.password), user.password))) return;
  if (!user.password && !user.twoFactorEnabled) return;
  throw new ApiError(401, user.twoFactorEnabled ? 'Enter your password or a code from your authenticator app' : 'Enter your password');
}

export async function registrationOptions(userId: string, who: Who = 'user') {
  const user = (who === 'customer' ? await CustomerUser.findById(userId).select('email name').lean() : await User.findById(userId).select('email name').lean()) as { email: string; name: string } | null;
  if (!user) throw new ApiError(401, 'User not found');
  const existing = await Passkey.find(mine(userId, who)).select('credentialId transports').lean();
  if (existing.length >= MAX_PASSKEYS) throw new ApiError(400, `You can have at most ${MAX_PASSKEYS} passkeys. Remove one first`);
  const challenge = newChallenge();
  return {
    token: sign({ purpose: 'passkey-register', challenge, sub: userId, ...(who === 'customer' ? { ut: who } : {}) }),
    options: {
      challenge,
      rp: { id: rpId(), name: `${PRODUCT_NAME}` },
      user: { id: userHandle(userId, who), name: user.email, displayName: user.name },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      timeout: TTL_MS,
      attestation: 'none',
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' },
      excludeCredentials: existing.map((p) => ({ type: 'public-key', id: p.credentialId, transports: p.transports })),
    },
  };
}

export async function registerPasskey(userId: string, input: { token?: unknown; name?: unknown; credential?: Credential; password?: unknown; code?: unknown }, ip?: string, who: Who = 'user') {
  const t = read(input.token, 'passkey-register');
  if (t.sub !== userId || (t.ut ?? 'user') !== who) throw new ApiError(401, 'That passkey request is for someone else');
  await assertProof(userId, input, who);
  await useOnce(t);
  const r = verifyRegistration(input.credential?.response ?? {}, t.challenge);
  if (input.credential?.id && input.credential.id !== r.credentialId) throw new ApiError(400, 'The passkey answer is not valid');
  if (await Passkey.exists({ credentialId: r.credentialId })) throw new ApiError(409, 'This passkey is already added');
  if ((await Passkey.countDocuments(mine(userId, who))) >= MAX_PASSKEYS) throw new ApiError(400, `You can have at most ${MAX_PASSKEYS} passkeys. Remove one first`);
  const name = String(input.name ?? '').trim().slice(0, 60) || 'Passkey';
  const transports = (input.credential?.transports ?? []).filter((x) => ['usb', 'nfc', 'ble', 'internal', 'hybrid'].includes(x));
  const doc = await Passkey.create({ userId, ...(who === 'customer' ? { userType: who } : {}), credentialId: r.credentialId, alg: r.key.alg, jwk: r.key.jwk, signCount: r.signCount, transports, name });
  await syncCount(userId, who);
  void sendSecurityAlert(userId, 'passkey_added', who === 'customer' ? 'customer' : 'taskflow');
  logAudit({ userId, action: who === 'customer' ? 'portal.passkey.added' : 'auth.passkey.added', resourceType: who === 'customer' ? 'customer_user' : 'auth', resourceId: userId, meta: { passkey: String(doc._id), name }, ip });
  return pub(doc.toObject());
}

export async function renamePasskey(userId: string, id: string, name: unknown, who: Who = 'user') {
  const clean = String(name ?? '').trim().slice(0, 60);
  if (!clean) throw new ApiError(400, 'Give the passkey a name');
  const doc = await Passkey.findOneAndUpdate({ _id: mongoose.isValidObjectId(id) ? id : null, ...mine(userId, who) }, { $set: { name: clean } }, { new: true }).lean();
  if (!doc) throw new ApiError(404, 'Passkey not found');
  return pub(doc);
}

/** keepOne: refuse to remove the last passkey (the portal's two-factor requirement met by passkeys alone, AUT-323). */
export async function removePasskey(userId: string, id: string, ip?: string, who: Who = 'user', keepOne?: string) {
  const filter = { _id: mongoose.isValidObjectId(id) ? id : null, ...mine(userId, who) };
  if (keepOne && (await Passkey.exists(filter)) && (await Passkey.countDocuments(mine(userId, who))) <= 1) throw new ApiError(403, keepOne);
  const doc = await Passkey.findOneAndDelete(filter).lean();
  if (!doc) throw new ApiError(404, 'Passkey not found');
  await syncCount(userId, who);
  logAudit({ userId, action: who === 'customer' ? 'portal.passkey.removed' : 'auth.passkey.removed', resourceType: who === 'customer' ? 'customer_user' : 'auth', resourceId: userId, meta: { passkey: id, name: doc.name }, ip });
  return { removed: true };
}

/** Everyone's passkeys go when an admin resets someone's two-factor. */
export async function removeAllPasskeys(userId: string, who: Who = 'user') {
  await Passkey.deleteMany(mine(userId, who));
  await syncCount(userId, who);
}

async function check(passkey: { _id: unknown; alg: number; jwk: unknown; signCount: number }, credential: Credential | undefined, challenge: string, requireUserVerification: boolean) {
  const r = verifyAssertion(credential?.response ?? {}, challenge, { alg: passkey.alg as StoredKey['alg'], jwk: passkey.jwk as StoredKey['jwk'], signCount: passkey.signCount }, { requireUserVerification });
  await Passkey.updateOne({ _id: passkey._id }, { $set: { signCount: r.signCount, lastUsedAt: new Date() } });
}

/** Second step after a password: the person's own passkeys may answer the sign-in challenge. */
export async function twoFactorOptions(challengeToken: string, who: Who = 'user') {
  const c = readChallenge(challengeToken, who);
  const keys = await Passkey.find(mine(c.sub, who)).select('credentialId transports').lean();
  if (!keys.length) throw new ApiError(400, 'No passkey is set up for this account. Use your authenticator app');
  const challenge = newChallenge();
  return {
    token: sign({ purpose: 'passkey-2fa', challenge, sub: c.sub, cjti: c.jti }),
    options: { challenge, rpId: rpId(), timeout: TTL_MS, userVerification: 'preferred', allowCredentials: keys.map((k) => ({ type: 'public-key', id: k.credentialId, transports: k.transports })) },
  };
}

export async function verifyTwoFactorPasskey(input: { challengeToken?: unknown; token?: unknown; credential?: Credential }, who: Who = 'user') {
  const c = readChallenge(String(input.challengeToken ?? ''), who);
  const t = read(input.token, 'passkey-2fa');
  if (t.sub !== c.sub || t.cjti !== c.jti) throw new ApiError(401, 'That passkey request is for another sign-in');
  await useOnce(t);
  await assertNotLockedAs(c.sub, who);
  const passkey = await Passkey.findOne({ ...mine(c.sub, who), credentialId: String(input.credential?.id ?? '') }).lean();
  if (!passkey) throw new ApiError(401, 'This passkey is not set up for this account');
  await check(passkey, input.credential, t.challenge, false);
  await consumeChallenge(c);
  logAudit({ userId: c.sub, action: 'auth.passkey.used', resourceType: 'auth', resourceId: c.sub, meta: { step: 'second_factor', passkey: String(passkey._id) } });
  return c.sub;
}

/** Passwordless sign-in: any of this site's passkeys, chosen on the device. */
export function loginOptions() {
  const challenge = newChallenge();
  return { token: sign({ purpose: 'passkey-login', challenge }), options: { challenge, rpId: rpId(), timeout: TTL_MS, userVerification: 'required', allowCredentials: [] } };
}

/**
 * Checks a passwordless sign-in and returns the user. The passkey must have been unlocked with a fingerprint, face or
 * PIN, which counts as both steps, so no authenticator code is asked for afterwards.
 */
export async function verifyPasskeyLogin(input: { token?: unknown; credential?: Credential }) {
  const r = await verifyPasskeySignIn(input);
  if (r.who !== 'user') throw new ApiError(401, 'This passkey is not set up here. Sign in with your password');
  return r.userId;
}

/** Passwordless sign-in for staff or a portal user: whose passkey it is decides which (AUT-323). */
export async function verifyPasskeySignIn(input: { token?: unknown; credential?: Credential }): Promise<{ userId: string; who: Who }> {
  const t = read(input.token, 'passkey-login');
  await useOnce(t);
  const passkey = await Passkey.findOne({ credentialId: String(input.credential?.id ?? '') }).lean();
  if (!passkey) throw new ApiError(401, 'This passkey is not set up here. Sign in with your password');
  const handle = input.credential?.response?.userHandle;
  const who = whoOf(passkey);
  if (handle && handle !== userHandle(String(passkey.userId), who)) throw new ApiError(401, 'The passkey could not be verified');
  await assertNotLockedAs(String(passkey.userId), who);
  await check(passkey, input.credential, t.challenge, true);
  logAudit({ userId: String(passkey.userId), action: 'auth.passkey.used', resourceType: who === 'customer' ? 'customer_user' : 'auth', resourceId: String(passkey.userId), meta: { step: 'passwordless', passkey: String(passkey._id), userType: who } });
  return { userId: String(passkey.userId), who };
}
