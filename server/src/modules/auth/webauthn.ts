/**
 * AUT-176: passkeys and security keys (WebAuthn), checked here with Node's crypto and no extra package.
 *
 * Registration reads the authenticator's public key from the attestation object ("none" attestation: the key is
 * trusted because the signed-in person registered it). Sign-in checks the signature over the authenticator data and
 * the hash of the client data. ES256 (P-256) and RS256 keys are supported, which covers platform passkeys and security
 * keys. The browser's challenge, origin and the relying party's id are always checked.
 */
import crypto from 'crypto';
import { env } from '../../config/env';
import { ApiError } from '../../utils/ApiError';

export const b64url = {
  encode: (buf: Buffer | Uint8Array) => Buffer.from(buf).toString('base64url'),
  decode: (s: string) => {
    if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*={0,2}$/.test(s)) throw new ApiError(400, 'The passkey answer is not valid');
    return Buffer.from(s, 'base64url');
  },
};

// ── CBOR (only what attestation objects and COSE keys use) ────────────────

type Cbor = number | bigint | string | Buffer | boolean | null | undefined | Cbor[] | Map<Cbor, Cbor>;

export function decodeCbor(buf: Buffer): { value: Cbor; length: number } {
  let pos = 0;
  const need = (n: number) => {
    if (pos + n > buf.length) throw new ApiError(400, 'The passkey answer is cut short');
  };
  const readLength = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) {
      need(1);
      return buf[pos++];
    }
    if (info === 25) {
      need(2);
      pos += 2;
      return buf.readUInt16BE(pos - 2);
    }
    if (info === 26) {
      need(4);
      pos += 4;
      return buf.readUInt32BE(pos - 4);
    }
    if (info === 27) {
      need(8);
      const v = buf.readBigUInt64BE(pos);
      pos += 8;
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ApiError(400, 'The passkey answer has a number too large');
      return Number(v);
    }
    throw new ApiError(400, 'The passkey answer uses an unsupported encoding');
  };
  const item = (depth: number): Cbor => {
    if (depth > 16) throw new ApiError(400, 'The passkey answer is nested too deeply');
    need(1);
    const first = buf[pos++];
    const major = first >> 5;
    const info = first & 31;
    switch (major) {
      case 0:
        return readLength(info);
      case 1:
        return -1 - readLength(info);
      case 2: {
        const n = readLength(info);
        need(n);
        pos += n;
        return buf.subarray(pos - n, pos);
      }
      case 3: {
        const n = readLength(info);
        need(n);
        pos += n;
        return buf.subarray(pos - n, pos).toString('utf8');
      }
      case 4: {
        const n = readLength(info);
        if (n > 1000) throw new ApiError(400, 'The passkey answer is too large');
        return Array.from({ length: n }, () => item(depth + 1));
      }
      case 5: {
        const n = readLength(info);
        if (n > 1000) throw new ApiError(400, 'The passkey answer is too large');
        const m = new Map<Cbor, Cbor>();
        for (let i = 0; i < n; i++) {
          const k = item(depth + 1);
          m.set(k, item(depth + 1));
        }
        return m;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        throw new ApiError(400, 'The passkey answer uses an unsupported value');
      default:
        throw new ApiError(400, 'The passkey answer uses an unsupported encoding');
    }
  };
  const value = item(0);
  return { value, length: pos };
}

// ── Keys ──────────────────────────────────────────────────────────────────

export type StoredKey = { alg: -7 | -257; jwk: crypto.JsonWebKey };

/** A COSE public key (from registration) as a JWK Node can verify with. */
export function coseToJwk(cose: Cbor): StoredKey {
  if (!(cose instanceof Map)) throw new ApiError(400, 'The passkey did not send a public key');
  const kty = cose.get(1);
  const alg = cose.get(3);
  if (kty === 2 && alg === -7) {
    const crv = cose.get(-1);
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) throw new ApiError(400, 'Only P-256 passkeys are supported');
    return { alg: -7, jwk: { kty: 'EC', crv: 'P-256', x: b64url.encode(x), y: b64url.encode(y) } };
  }
  if (kty === 3 && alg === -257) {
    const n = cose.get(-1);
    const e = cose.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 256) throw new ApiError(400, 'The security key sent an RSA key that is too short');
    return { alg: -257, jwk: { kty: 'RSA', n: b64url.encode(n), e: b64url.encode(e) } };
  }
  throw new ApiError(400, 'This passkey uses a kind of key that is not supported yet');
}

// ── Relying party ─────────────────────────────────────────────────────────

/** The site's id for passkeys: WEBAUTHN_RP_ID, or the host of the app's address. */
export function rpId(): string {
  return (process.env.WEBAUTHN_RP_ID || new URL(env.frontendUrl).hostname).toLowerCase();
}

/** Addresses the browser may report: the app's own, and any in WEBAUTHN_ORIGINS. */
export function allowedOrigins(): string[] {
  const list = [new URL(env.frontendUrl).origin, ...(process.env.WEBAUTHN_ORIGINS || '').split(',').map((o) => o.trim()).filter(Boolean)];
  return [...new Set(list.map((o) => o.replace(/\/$/, '')))];
}

export const newChallenge = () => b64url.encode(crypto.randomBytes(32));

// ── Authenticator data ────────────────────────────────────────────────────

export type AuthData = { rpIdHash: Buffer; flags: { up: boolean; uv: boolean; at: boolean }; signCount: number; credentialId?: Buffer; publicKey?: Cbor };

export function parseAuthData(data: Buffer): AuthData {
  if (data.length < 37) throw new ApiError(400, 'The passkey answer is cut short');
  const flagsByte = data[32];
  const out: AuthData = {
    rpIdHash: data.subarray(0, 32),
    flags: { up: Boolean(flagsByte & 0x01), uv: Boolean(flagsByte & 0x04), at: Boolean(flagsByte & 0x40) },
    signCount: data.readUInt32BE(33),
  };
  if (out.flags.at) {
    if (data.length < 55) throw new ApiError(400, 'The passkey answer is cut short');
    const idLen = data.readUInt16BE(53);
    if (idLen > 1023 || data.length < 55 + idLen) throw new ApiError(400, 'The passkey answer is cut short');
    out.credentialId = data.subarray(55, 55 + idLen);
    out.publicKey = decodeCbor(data.subarray(55 + idLen)).value;
  }
  return out;
}

type ClientData = { type?: string; challenge?: string; origin?: string; crossOrigin?: boolean };

function checkClientData(raw: Buffer, type: 'webauthn.create' | 'webauthn.get', challenge: string): ClientData {
  let c: ClientData;
  try {
    c = JSON.parse(raw.toString('utf8')) as ClientData;
  } catch {
    throw new ApiError(400, 'The passkey answer is not valid');
  }
  if (c.type !== type) throw new ApiError(400, 'The passkey answer is for another step');
  // Compare the challenge as bytes, whatever padding the browser used.
  if (!c.challenge || !crypto.timingSafeEqual(Buffer.from(b64url.encode(b64url.decode(c.challenge))), Buffer.from(challenge))) {
    throw new ApiError(400, 'The passkey answer is for another sign-in. Try again');
  }
  if (!c.origin || !allowedOrigins().includes(c.origin.replace(/\/$/, ''))) throw new ApiError(400, 'The passkey answer came from another site');
  return c;
}

function checkRp(auth: AuthData) {
  const expected = crypto.createHash('sha256').update(rpId()).digest();
  if (!crypto.timingSafeEqual(auth.rpIdHash, expected)) throw new ApiError(400, 'The passkey belongs to another site');
  if (!auth.flags.up) throw new ApiError(400, 'Touch or confirm on your passkey to continue');
}

/** Registration: the new credential's id and public key. */
export function verifyRegistration(
  response: { clientDataJSON?: string; attestationObject?: string },
  challenge: string,
  opts: { requireUserVerification?: boolean } = {}
): { credentialId: string; key: StoredKey; signCount: number; userVerified: boolean } {
  const clientData = b64url.decode(String(response?.clientDataJSON ?? ''));
  checkClientData(clientData, 'webauthn.create', challenge);
  const att = decodeCbor(b64url.decode(String(response?.attestationObject ?? ''))).value;
  if (!(att instanceof Map) || !Buffer.isBuffer(att.get('authData'))) throw new ApiError(400, 'The passkey answer is not valid');
  const auth = parseAuthData(att.get('authData') as Buffer);
  checkRp(auth);
  if (opts.requireUserVerification && !auth.flags.uv) throw new ApiError(400, 'Unlock your passkey with your fingerprint, face or PIN to continue');
  if (!auth.credentialId || auth.publicKey === undefined) throw new ApiError(400, 'The passkey did not send a public key');
  return { credentialId: b64url.encode(auth.credentialId), key: coseToJwk(auth.publicKey), signCount: auth.signCount, userVerified: auth.flags.uv };
}

/** Sign-in: checks the signature with the stored key, and that the counter moved on when the key keeps one. */
export function verifyAssertion(
  response: { clientDataJSON?: string; authenticatorData?: string; signature?: string },
  challenge: string,
  stored: StoredKey & { signCount: number },
  opts: { requireUserVerification?: boolean } = {}
): { signCount: number; userVerified: boolean } {
  const clientData = b64url.decode(String(response?.clientDataJSON ?? ''));
  checkClientData(clientData, 'webauthn.get', challenge);
  const authData = b64url.decode(String(response?.authenticatorData ?? ''));
  const auth = parseAuthData(authData);
  checkRp(auth);
  if (opts.requireUserVerification && !auth.flags.uv) throw new ApiError(400, 'Unlock your passkey with your fingerprint, face or PIN to continue');
  const signed = Buffer.concat([authData, crypto.createHash('sha256').update(clientData).digest()]);
  const key = crypto.createPublicKey({ key: stored.jwk, format: 'jwk' });
  const signature = b64url.decode(String(response?.signature ?? ''));
  const ok =
    stored.alg === -7
      ? crypto.verify('sha256', signed, { key, dsaEncoding: 'der' }, signature)
      : crypto.verify('sha256', signed, { key, padding: crypto.constants.RSA_PKCS1_PADDING }, signature);
  if (!ok) throw new ApiError(401, 'The passkey could not be verified');
  // A counter that doesn't move forward suggests a copied key. Keys that don't count send 0 every time.
  if ((auth.signCount || stored.signCount) && auth.signCount <= stored.signCount) throw new ApiError(401, 'This passkey looks copied. Remove it and add it again');
  return { signCount: auth.signCount, userVerified: auth.flags.uv };
}
