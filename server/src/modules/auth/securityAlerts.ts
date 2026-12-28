/**
 * AUT-178: telling people about their account's security.
 *
 * - A sign-in from a browser or device not seen before on the account gets an email (the very first one doesn't).
 * - Password and two-factor changes get an email.
 * - Each email has an "It wasn't me" link that ends every session on the account.
 */
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import mongoose, { Schema } from 'mongoose';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';
import { requestFacts } from '../../utils/requestContext';
import { logAudit } from '../auditLogs/logAudit';
import { hitCounter } from '../../middleware/rateLimit';
import { sendSecurityAlertEmail } from '../../services/email.service';
import { revokeAllSessions } from './authSession.service';
import { User } from './user.model';
import { CustomerUser } from '../customer-portal/customer-user/customerUser.model';
import { PRODUCT_NAME } from '../../config/brand';

type Who = 'taskflow' | 'customer';

const knownDeviceSchema = new Schema(
  {
    userId: { type: Schema.Types.ObjectId, required: true },
    userType: { type: String, enum: ['taskflow', 'customer'], default: 'taskflow' },
    /** A hash of the browser and system, not the full user agent, so a browser update is still the same device. */
    key: { type: String, required: true },
    label: { type: String, default: 'Unknown browser' },
    lastIp: { type: String, default: null },
    lastSeenAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);
knownDeviceSchema.index({ userId: 1, key: 1 }, { unique: true });
export const KnownDevice = mongoose.model('KnownDevice', knownDeviceSchema);

/** "Chrome on Windows", from a user agent; the version is left out. */
export function deviceLabel(userAgent: string | undefined): string {
  const ua = userAgent ?? '';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\/|Opera/.test(ua)
      ? 'Opera'
      : /Firefox\//.test(ua)
        ? 'Firefox'
        : /Chrome\/|CriOS\//.test(ua)
          ? 'Chrome'
          : /Safari\//.test(ua)
            ? 'Safari'
            : // The mobile app's user agent names it; this matches the app, not a name shown to anyone.
              /Atrium|okhttp|Dart|Expo/i.test(ua)
              ? `the ${PRODUCT_NAME} app`
              : ua
                ? 'another browser'
                : 'an unknown browser';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /iPhone|iPad|iOS/.test(ua)
      ? 'iOS'
      : /Android/.test(ua)
        ? 'Android'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} on ${os}` : browser;
}

const appBase = () => (env.frontendUrl || env.appUrl).replace(/\/$/, '');

/** A link that ends all of the account's sessions, valid for 7 days, usable once. */
export function notMeLink(userId: string, userType: Who): string {
  const token = jwt.sign({ sub: userId, purpose: 'not-me', ut: userType, n: crypto.randomBytes(6).toString('hex') }, env.jwtSecret, { expiresIn: '7d' });
  return `${appBase()}/not-me?token=${encodeURIComponent(token)}`;
}

async function contactOf(userId: string, userType: Who) {
  const M = (userType === 'customer' ? CustomerUser : User) as unknown as mongoose.Model<{ email?: string; name?: string }>;
  return M.findById(userId).select('email name').lean();
}

export type SecurityAlertKind = 'new_device' | 'password_changed' | 'password_reset' | 'two_factor_on' | 'two_factor_off' | 'passkey_added';

const WHAT: Record<SecurityAlertKind, string> = {
  new_device: `New sign-in to your ${PRODUCT_NAME} account`,
  password_changed: `Your ${PRODUCT_NAME} password was changed`,
  password_reset: `Your ${PRODUCT_NAME} password was reset`,
  two_factor_on: 'Two-factor authentication was turned on',
  two_factor_off: 'Two-factor authentication was turned off',
  passkey_added: `A passkey was added to your ${PRODUCT_NAME} account`,
};

/** Emails the person about a change to their account. Never throws: an email that fails is logged only. */
export async function sendSecurityAlert(userId: string, kind: SecurityAlertKind, userType: Who = 'taskflow', device?: string) {
  try {
    const who = await contactOf(userId, userType);
    const to = String(who?.email ?? '').trim();
    if (!to) return;
    const facts = requestFacts();
    await sendSecurityAlertEmail(to, {
      subject: WHAT[kind],
      name: String(who?.name ?? ''),
      what: WHAT[kind],
      device: device ?? deviceLabel(facts.userAgent),
      ip: facts.ip ?? '',
      when: new Date(),
      notMeUrl: notMeLink(userId, userType),
    });
    logAudit({ userId: userType === 'taskflow' ? userId : undefined, action: 'auth.security_alert_sent', resourceType: 'auth', resourceId: userId, meta: { kind, userType } });
  } catch (err) {
    console.error('[auth] security alert email failed', { userId, kind, err: (err as Error)?.message });
  }
}

/**
 * After a successful sign-in: remembers the browser and, when the account has signed in before from somewhere else,
 * emails the person about the new one. Does nothing outside a request (no browser to go by).
 */
export async function noteSignIn(userId: string, userType: Who = 'taskflow') {
  const facts = requestFacts();
  if (!facts.userAgent || !mongoose.isValidObjectId(userId)) return;
  const label = deviceLabel(facts.userAgent);
  const key = crypto.createHash('sha256').update(`${userType}:${label}`).digest('hex');
  try {
    const before = await KnownDevice.countDocuments({ userId });
    const res = await KnownDevice.updateOne(
      { userId, key },
      { $set: { lastSeenAt: new Date(), lastIp: facts.ip ?? null, label }, $setOnInsert: { userType } },
      { upsert: true }
    );
    if (res.upsertedCount && before > 0) {
      logAudit({ userId: userType === 'taskflow' ? userId : undefined, action: 'auth.new_device', resourceType: 'auth', resourceId: userId, meta: { device: label, userType } });
      void sendSecurityAlert(userId, 'new_device', userType, label);
    }
  } catch (err) {
    console.error('[auth] could not record the sign-in device', { userId, err: (err as Error)?.message });
  }
}

/** "It wasn't me": ends every session on the account. The link works once. */
export async function notMe(token: unknown): Promise<{ signedOutSessions: number; userType: Who }> {
  let payload: { sub?: string; purpose?: string; ut?: string; n?: string; exp?: number };
  try {
    payload = jwt.verify(String(token ?? ''), env.jwtSecret) as typeof payload;
  } catch {
    throw new ApiError(400, 'This link has expired or is not valid. Sign in and change your password, or ask your admin for help.');
  }
  if (payload.purpose !== 'not-me' || !payload.sub) throw new ApiError(400, 'This link is not valid');
  const { count } = await hitCounter(`not-me:${payload.sub}:${payload.n ?? ''}`, 8 * 86_400_000);
  if (count > 1) throw new ApiError(409, 'This link was already used. Every session was signed out then.');
  const userType: Who = payload.ut === 'customer' ? 'customer' : 'taskflow';
  const signedOutSessions = await revokeAllSessions(payload.sub);
  logAudit({ userId: userType === 'taskflow' ? payload.sub : undefined, action: 'auth.not_me', resourceType: 'auth', resourceId: payload.sub, meta: { signedOutSessions, userType } });
  return { signedOutSessions, userType };
}
