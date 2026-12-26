/**
 * AUT-177: OpenID Connect sign-in, written with Node's crypto and fetch (no new packages).
 * Authorization code flow with PKCE, state and nonce; the ID token's signature is checked against the provider's keys.
 */
import crypto from 'crypto';
import { ApiError } from '../../../utils/ApiError';

export type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string };

const discoveryCache = new Map<string, { at: number; doc: Discovery }>();
const jwksCache = new Map<string, { at: number; keys: Array<crypto.JsonWebKey & { kid?: string; alg?: string; use?: string }> }>();
const TTL = 10 * 60_000;

async function getJson(url: string, init?: RequestInit): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(502, `The sign-in provider answered ${res.status}${(body as { error?: string }).error ? `: ${(body as { error?: string }).error}` : ''}`);
    return body;
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(502, 'The sign-in provider could not be reached');
  } finally {
    clearTimeout(t);
  }
}

/** The provider's settings, from the discovery address or the issuer. */
export async function discover(issuerOrUrl: string): Promise<Discovery> {
  const url = /\/\.well-known\/openid-configuration$/.test(issuerOrUrl) ? issuerOrUrl : `${issuerOrUrl.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const hit = discoveryCache.get(url);
  if (hit && Date.now() - hit.at < TTL) return hit.doc;
  const doc = (await getJson(url)) as Partial<Discovery>;
  if (!doc.issuer || !doc.authorization_endpoint || !doc.token_endpoint || !doc.jwks_uri) throw new ApiError(502, 'The sign-in provider’s settings are incomplete');
  for (const u of [doc.authorization_endpoint, doc.token_endpoint, doc.jwks_uri]) {
    const p = new URL(u);
    if (p.protocol !== 'https:' && !(process.env.NODE_ENV === 'test' && p.protocol === 'http:')) throw new ApiError(502, 'The sign-in provider must use https');
  }
  discoveryCache.set(url, { at: Date.now(), doc: doc as Discovery });
  return doc as Discovery;
}

export function forgetProviderCache() {
  discoveryCache.clear();
  jwksCache.clear();
}

const b64url = (b: Buffer) => b.toString('base64url');
export const pkcePair = () => {
  const verifier = b64url(crypto.randomBytes(32));
  return { verifier, challenge: b64url(crypto.createHash('sha256').update(verifier).digest()) };
};

export function authorizeUrl(d: Discovery, p: { clientId: string; redirectUri: string; scopes: string[]; state: string; nonce: string; challenge: string; loginHint?: string }) {
  const u = new URL(d.authorization_endpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', p.clientId);
  u.searchParams.set('redirect_uri', p.redirectUri);
  u.searchParams.set('scope', [...new Set(['openid', ...p.scopes])].join(' '));
  u.searchParams.set('state', p.state);
  u.searchParams.set('nonce', p.nonce);
  u.searchParams.set('code_challenge', p.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  if (p.loginHint) u.searchParams.set('login_hint', p.loginHint);
  return u.toString();
}

export async function exchangeCode(d: Discovery, p: { clientId: string; clientSecret?: string | null; redirectUri: string; code: string; verifier: string }) {
  const body = new URLSearchParams({ grant_type: 'authorization_code', code: p.code, redirect_uri: p.redirectUri, client_id: p.clientId, code_verifier: p.verifier });
  if (p.clientSecret) body.set('client_secret', p.clientSecret);
  const tokens = (await getJson(d.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body })) as { id_token?: string };
  if (!tokens.id_token) throw new ApiError(502, 'The sign-in provider sent no ID token');
  return tokens.id_token;
}

async function keysFor(jwksUri: string, refresh = false) {
  const hit = jwksCache.get(jwksUri);
  if (hit && !refresh && Date.now() - hit.at < TTL) return hit.keys;
  const doc = (await getJson(jwksUri)) as { keys?: Array<crypto.JsonWebKey & { kid?: string }> };
  const keys = Array.isArray(doc.keys) ? doc.keys : [];
  jwksCache.set(jwksUri, { at: Date.now(), keys });
  return keys;
}

export type IdClaims = Record<string, unknown> & { iss: string; sub: string; aud: string | string[]; exp: number; iat?: number; nonce?: string; email?: string; email_verified?: boolean | string; name?: string; tid?: string };

/** Checks the ID token: signature (RS256 or ES256) with the provider's key, issuer, audience, expiry and nonce. */
export async function verifyIdToken(idToken: string, d: Discovery, p: { clientId: string; nonce: string }): Promise<IdClaims> {
  const parts = String(idToken).split('.');
  if (parts.length !== 3) throw new ApiError(401, 'The ID token is not valid');
  let header: { alg?: string; kid?: string };
  let claims: IdClaims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw new ApiError(401, 'The ID token is not valid');
  }
  if (header.alg !== 'RS256' && header.alg !== 'ES256') throw new ApiError(401, 'The ID token is signed in a way that is not accepted');
  const pick = (keys: Array<crypto.JsonWebKey & { kid?: string; use?: string }>) =>
    keys.find((k) => (header.kid ? k.kid === header.kid : true) && (!k.use || k.use === 'sig') && (header.alg === 'RS256' ? k.kty === 'RSA' : k.kty === 'EC'));
  let jwk = pick(await keysFor(d.jwks_uri));
  // A key the cache doesn't know yet: the provider may have rotated its keys.
  if (!jwk) jwk = pick(await keysFor(d.jwks_uri, true));
  if (!jwk) throw new ApiError(401, 'The ID token was signed with an unknown key');
  const key = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: 'jwk' });
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = Buffer.from(parts[2], 'base64url');
  const ok = header.alg === 'RS256' ? crypto.verify('sha256', signed, key, sig) : crypto.verify('sha256', signed, { key, dsaEncoding: 'ieee-p1363' }, sig);
  if (!ok) throw new ApiError(401, 'The ID token signature is not valid');
  const now = Math.floor(Date.now() / 1000);
  if (claims.iss !== d.issuer) throw new ApiError(401, 'The ID token is from another issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(p.clientId)) throw new ApiError(401, 'The ID token is for another application');
  if (typeof claims.exp !== 'number' || claims.exp < now - 60) throw new ApiError(401, 'The ID token has expired');
  if (claims.iat && claims.iat > now + 300) throw new ApiError(401, 'The ID token is from the future');
  if (!claims.nonce || claims.nonce !== p.nonce) throw new ApiError(401, 'The ID token is for another sign-in');
  if (!claims.sub) throw new ApiError(401, 'The ID token has no subject');
  return claims;
}
