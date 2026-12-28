/**
 * AUT-176: passkeys and security keys for staff. A passkey works as the second step after a password (like an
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
import { b64url, newChallenge, rpId, verifyAssertion, verifyRegistration, type StoredKey } from './webauthn';
import { consumeChallenge, readChallenge, checkCurrentCode } from './twoFactor.service';
import { assertUserNotLocked } from './loginLockout';
import { PRODUCT_NAME } from '../../config/brand';

const passkeySchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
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
type Token = { purpose: Purpose; challenge: string; sub?: string; cjti?: string; jti?: string };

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
const userHandle = (userId: string) => b64url.encode(Buffer.from(userId, 'utf8'));
const pub = (p: { _id: unknown; name: string; createdAt?: Date; lastUsedAt?: Date | null; transports?: string[] }) => ({
  id: String(p._id),
  name: p.name,
  createdAt: p.createdAt,
  lastUsedAt: p.lastUsedAt ?? null,
  transports: p.transports ?? [],
});

async function syncCount(userId: string) {
  await User.updateOne({ _id: userId }, { $set: { passkeyCount: await Passkey.countDocuments({ userId }) } });
}

export async function listPasskeys(userId: string) {
  return (await Passkey.find({ userId }).sort({ createdAt: 1 }).lean()).map(pub);
}

/**
 * Adding a passkey can sign in without a password later, so the person proves it is them first: their password,
 * or an authenticator code when two-factor is on. Someone with only Google or Microsoft sign-in and no two-factor
 * has neither, and their open session is the proof.
 */
async function assertProof(userId: string, proof: { password?: unknown; code?: unknown }) {
  const user = await User.findById(userId).select('+password twoFactorEnabled').lean();
  if (!user) throw new ApiError(401, 'User not found');
  if (proof.code && user.twoFactorEnabled && (await checkCurrentCode(userId, String(proof.code)))) return;
  if (proof.password && user.password && (await bcrypt.compare(String(proof.password), user.password))) return;
  if (!user.password && !user.twoFactorEnabled) return;
  throw new ApiError(401, user.twoFactorEnabled ? 'Enter your password or a code from your authenticator app' : 'Enter your password');
}

export async function registrationOptions(userId: string) {
  const user = await User.findById(userId).select('email name').lean();
  if (!user) throw new ApiError(401, 'User not found');
  const existing = await Passkey.find({ userId }).select('credentialId transports').lean();
  if (existing.length >= MAX_PASSKEYS) throw new ApiError(400, `You can have at most ${MAX_PASSKEYS} passkeys. Remove one first`);
  const challenge = newChallenge();
  return {
    token: sign({ purpose: 'passkey-register', challenge, sub: userId }),
    options: {
      challenge,
      rp: { id: rpId(), name: `${PRODUCT_NAME}` },
      user: { id: userHandle(userId), name: user.email, displayName: user.name },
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

export async function registerPasskey(userId: string, input: { token?: unknown; name?: unknown; credential?: Credential; password?: unknown; code?: unknown }, ip?: string) {
  const t = read(input.token, 'passkey-register');
  if (t.sub !== userId) throw new ApiError(401, 'That passkey request is for someone else');
  await assertProof(userId, input);
  await useOnce(t);
  const r = verifyRegistration(input.credential?.response ?? {}, t.challenge);
  if (input.credential?.id && input.credential.id !== r.credentialId) throw new ApiError(400, 'The passkey answer is not valid');
  if (await Passkey.exists({ credentialId: r.credentialId })) throw new ApiError(409, 'This passkey is already added');
  if ((await Passkey.countDocuments({ userId })) >= MAX_PASSKEYS) throw new ApiError(400, `You can have at most ${MAX_PASSKEYS} passkeys. Remove one first`);
  const name = String(input.name ?? '').trim().slice(0, 60) || 'Passkey';
  const transports = (input.credential?.transports ?? []).filter((x) => ['usb', 'nfc', 'ble', 'internal', 'hybrid'].includes(x));
  const doc = await Passkey.create({ userId, credentialId: r.credentialId, alg: r.key.alg, jwk: r.key.jwk, signCount: r.signCount, transports, name });
  await syncCount(userId);
  void sendSecurityAlert(userId, 'passkey_added');
  logAudit({ userId, action: 'auth.passkey.added', resourceType: 'auth', resourceId: userId, meta: { passkey: String(doc._id), name }, ip });
  return pub(doc.toObject());
}

export async function renamePasskey(userId: string, id: string, name: unknown) {
  const clean = String(name ?? '').trim().slice(0, 60);
  if (!clean) throw new ApiError(400, 'Give the passkey a name');
  const doc = await Passkey.findOneAndUpdate({ _id: mongoose.isValidObjectId(id) ? id : null, userId }, { $set: { name: clean } }, { new: true }).lean();
  if (!doc) throw new ApiError(404, 'Passkey not found');
  return pub(doc);
}

export async function removePasskey(userId: string, id: string, ip?: string) {
  const doc = await Passkey.findOneAndDelete({ _id: mongoose.isValidObjectId(id) ? id : null, userId }).lean();
  if (!doc) throw new ApiError(404, 'Passkey not found');
  await syncCount(userId);
  logAudit({ userId, action: 'auth.passkey.removed', resourceType: 'auth', resourceId: userId, meta: { passkey: id, name: doc.name }, ip });
  return { removed: true };
}

/** Everyone's passkeys go when an admin resets someone's two-factor. */
export async function removeAllPasskeys(userId: string) {
  await Passkey.deleteMany({ userId });
  await syncCount(userId);
}

async function check(passkey: { _id: unknown; alg: number; jwk: unknown; signCount: number }, credential: Credential | undefined, challenge: string, requireUserVerification: boolean) {
  const r = verifyAssertion(credential?.response ?? {}, challenge, { alg: passkey.alg as StoredKey['alg'], jwk: passkey.jwk as StoredKey['jwk'], signCount: passkey.signCount }, { requireUserVerification });
  await Passkey.updateOne({ _id: passkey._id }, { $set: { signCount: r.signCount, lastUsedAt: new Date() } });
}

/** Second step after a password: the person's own passkeys may answer the sign-in challenge. */
export async function twoFactorOptions(challengeToken: string) {
  const c = readChallenge(challengeToken);
  const keys = await Passkey.find({ userId: c.sub }).select('credentialId transports').lean();
  if (!keys.length) throw new ApiError(400, 'No passkey is set up for this account. Use your authenticator app');
  const challenge = newChallenge();
  return {
    token: sign({ purpose: 'passkey-2fa', challenge, sub: c.sub, cjti: c.jti }),
    options: { challenge, rpId: rpId(), timeout: TTL_MS, userVerification: 'preferred', allowCredentials: keys.map((k) => ({ type: 'public-key', id: k.credentialId, transports: k.transports })) },
  };
}

export async function verifyTwoFactorPasskey(input: { challengeToken?: unknown; token?: unknown; credential?: Credential }) {
  const c = readChallenge(String(input.challengeToken ?? ''));
  const t = read(input.token, 'passkey-2fa');
  if (t.sub !== c.sub || t.cjti !== c.jti) throw new ApiError(401, 'That passkey request is for another sign-in');
  await useOnce(t);
  await assertUserNotLocked(c.sub);
  const passkey = await Passkey.findOne({ userId: c.sub, credentialId: String(input.credential?.id ?? '') }).lean();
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
  const t = read(input.token, 'passkey-login');
  await useOnce(t);
  const passkey = await Passkey.findOne({ credentialId: String(input.credential?.id ?? '') }).lean();
  if (!passkey) throw new ApiError(401, 'This passkey is not set up here. Sign in with your password');
  const handle = input.credential?.response?.userHandle;
  if (handle && handle !== userHandle(String(passkey.userId))) throw new ApiError(401, 'The passkey could not be verified');
  await assertUserNotLocked(String(passkey.userId));
  await check(passkey, input.credential, t.challenge, true);
  logAudit({ userId: String(passkey.userId), action: 'auth.passkey.used', resourceType: 'auth', resourceId: String(passkey.userId), meta: { step: 'passwordless', passkey: String(passkey._id) } });
  return String(passkey.userId);
}
