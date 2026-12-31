/**
 * AUT-324: SAML 2.0 for workspace single sign-on, for providers that don't offer OpenID Connect (some ADFS and older
 * enterprise setups). Signatures, audience, recipient, time window, InResponseTo and replay are checked by
 * @node-saml/node-saml; its request and assertion ids live in MongoDB so every server sees them.
 */
import crypto from 'crypto';
import { SAML, ValidateInResponseTo, type CacheProvider, type CacheItem, type Profile } from '@node-saml/node-saml';
import { ApiError } from '../../../utils/ApiError';
import { AuthOneTime, hashKey } from '../authOneTime.model';

const REQUEST_TTL_MS = 10 * 60_000;

/** node-saml's cache of sign-in requests and seen assertions, shared by every server. */
export const mongoSamlCache: CacheProvider = {
  async saveAsync(key: string, value: string): Promise<CacheItem | null> {
    const createdAt = Date.now();
    await AuthOneTime.updateOne(
      { kind: 'saml_cache', key: hashKey(key) },
      { $set: { data: { value, createdAt }, expiresAt: new Date(createdAt + REQUEST_TTL_MS) } },
      { upsert: true }
    );
    return { value, createdAt };
  },
  async getAsync(key: string) {
    const doc = await AuthOneTime.findOne({ kind: 'saml_cache', key: hashKey(key), expiresAt: { $gt: new Date() } }).lean();
    return doc ? String((doc.data as { value?: unknown }).value ?? '') : null;
  },
  async removeAsync(key: string | null) {
    if (!key) return null;
    const doc = await AuthOneTime.findOneAndDelete({ kind: 'saml_cache', key: hashKey(key) }).lean();
    return doc ? String((doc.data as { value?: unknown }).value ?? '') : null;
  },
  async consumeAsync(key: string) {
    const doc = await AuthOneTime.findOneAndDelete({ kind: 'saml_cache', key: hashKey(key), expiresAt: { $gt: new Date() } }).lean();
    return doc ? String((doc.data as { value?: unknown }).value ?? '') : null;
  },
  async saveIfAbsentAsync(key: string, value: string, expiresAtMs: number) {
    const k = hashKey(key);
    const expiresAt = new Date(Math.max(expiresAtMs, Date.now() + 60_000));
    try {
      await AuthOneTime.create({ kind: 'saml_cache', key: k, data: { value }, expiresAt });
      return true;
    } catch (err) {
      if ((err as { code?: number }).code !== 11000) throw err;
      // A record that has run out but not yet been swept may be taken over.
      const r = await AuthOneTime.updateOne({ kind: 'saml_cache', key: k, expiresAt: { $lte: new Date() } }, { $set: { data: { value }, expiresAt } });
      return r.modifiedCount === 1;
    }
  },
};

/** A PEM or bare base64 certificate, checked to be one, as bare base64 (what node-saml and metadata use). */
export function cleanCertificate(input: unknown): string {
  const raw = String(input ?? '')
    .replace(/-----(BEGIN|END) CERTIFICATE-----/g, '')
    .replace(/\s+/g, '');
  if (!raw) throw new ApiError(400, "Paste the provider's signing certificate");
  try {
    new crypto.X509Certificate(Buffer.from(raw, 'base64'));
  } catch {
    throw new ApiError(400, "The signing certificate can't be read. Paste it as it is in the provider's metadata");
  }
  return raw;
}

/** The entry point and signing certificates from an IdP metadata document. */
export function readIdpMetadata(xml: unknown): { entryPoint?: string; certs: string[]; entityId?: string } {
  const text = String(xml ?? '');
  if (!/EntityDescriptor/.test(text)) throw new ApiError(400, "That isn't SAML metadata. Paste the provider's metadata XML");
  const idp = text.match(/<(?:\w+:)?IDPSSODescriptor[\s\S]*?<\/(?:\w+:)?IDPSSODescriptor>/)?.[0] ?? text;
  const sso = [...idp.matchAll(/<(?:\w+:)?SingleSignOnService\b[^>]*>/g)].map((m) => m[0]);
  const pick = (binding: string) => sso.find((t) => t.includes(binding))?.match(/Location="([^"]+)"/)?.[1];
  const entryPoint = pick('HTTP-Redirect') ?? pick('HTTP-POST');
  const keys = [...idp.matchAll(/<(?:\w+:)?KeyDescriptor\b([^>]*)>([\s\S]*?)<\/(?:\w+:)?KeyDescriptor>/g)].filter((m) => !/use="encryption"/.test(m[1]));
  const certs = [...new Set(keys.flatMap((m) => [...m[2].matchAll(/<(?:\w+:)?X509Certificate>([\s\S]*?)<\/(?:\w+:)?X509Certificate>/g)].map((c) => c[1].replace(/\s+/g, ''))))];
  const entityId = text.match(/<(?:\w+:)?EntityDescriptor\b[^>]*entityID="([^"]+)"/)?.[1];
  return { entryPoint, certs, entityId };
}

export type SamlSettings = { entryPoint: string; certs: string[]; idpIssuer?: string | null; spEntityId: string; acsUrl: string };

export function samlClient(c: SamlSettings) {
  return new SAML({
    entryPoint: c.entryPoint,
    idpCert: c.certs,
    idpIssuer: c.idpIssuer || false,
    issuer: c.spEntityId,
    audience: c.spEntityId,
    callbackUrl: c.acsUrl,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    acceptedClockSkewMs: 2 * 60_000,
    maxAssertionAgeMs: 10 * 60_000,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: REQUEST_TTL_MS,
    cacheProvider: mongoSamlCache,
    rejectReplayedAssertions: true,
    identifierFormat: 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
    disableRequestedAuthnContext: true,
    signatureAlgorithm: 'sha256',
  });
}

const EMAIL_ATTRS = ['email', 'mail', 'urn:oid:0.9.2342.19200300.100.1.3', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress'];
const NAME_ATTRS = ['displayName', 'name', 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name', 'urn:oid:2.16.840.1.113730.3.1.241'];
const first = (v: unknown) => (Array.isArray(v) ? v[0] : v);

/** The claims userForClaims works from: the NameID as the subject, the email, the name and the groups attribute. */
export function claimsFromProfile(p: Profile, groupsAttribute: string): Record<string, unknown> {
  const attrs = p as unknown as Record<string, unknown>;
  const emailAttr = EMAIL_ATTRS.map((k) => first(attrs[k])).find((v) => typeof v === 'string' && v.includes('@')) as string | undefined;
  const email = emailAttr ?? (p.nameID?.includes('@') ? p.nameID : undefined);
  const name = NAME_ATTRS.map((k) => first(attrs[k])).find((v) => typeof v === 'string' && v.trim()) as string | undefined;
  const groupsRaw = attrs[groupsAttribute] ?? attrs['http://schemas.microsoft.com/ws/2008/06/identity/claims/groups'];
  return { sub: `saml:${p.nameID}`, email, email_verified: true, name, [groupsAttribute]: Array.isArray(groupsRaw) ? groupsRaw.map(String) : groupsRaw };
}
