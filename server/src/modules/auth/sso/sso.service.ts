/**
 * AUT-177: each workspace's own single sign-on.
 *
 * - Core → Security sets up an OpenID Connect provider: its issuer, client id and secret, allowed email domains and
 *   Entra directories, provider group → role mapping, and optionally "SSO only" for staff with break-glass people.
 * - Sign-in goes /api/auth/sso/<slug>/start → the provider → /callback, then the same last step as every sign-in
 *   (disabled accounts refused, two-factor asked for where it is on).
 * - SCIM 2.0 (scim.routes.ts) creates, updates and disables people from the provider.
 * The server-wide Google and Microsoft settings stay as the fallback for self-hosted installs.
 */
import crypto from 'crypto';
import mongoose from 'mongoose';
import { env } from '../../../config/env';
import { ApiError } from '../../../utils/ApiError';
import { encryptSecret, decryptSecret } from '../../../utils/secretCrypto';
import { hitCounter } from '../../../middleware/rateLimit';
import { logAudit } from '../../auditLogs/logAudit';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { Organization } from '../../organizations/organization.model';
import { Role } from '../../roles/role.model';
import { assertUserSeatAvailable, assertWorkspaceSeat } from '../../users/userSeats';
import { defaultRoleAssignment } from '../../platformSettings/platformSettings.service';
import { assertCanAssignRole, type GrantActor } from '../grantGuard';
import { roleTreePermissions } from '../accessProfile';
import { AuthProvider, User, UserType } from '../user.model';
import { SsoConnection, type ISsoConnection } from './ssoConnection.model';
import { authorizeUrl, discover, exchangeCode, pkcePair, verifyIdToken, type IdClaims } from './oidc';
import { claimsFromProfile, cleanCertificate, readIdpMetadata, samlClient } from './saml';

const SLUG = /^[a-z0-9][a-z0-9-]{1,40}$/;
const DOMAIN = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const STATE_TTL_MS = 10 * 60_000;
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

/** Where providers send people back: the API's own address (from the Google callback setting) plus the path. */
export function callbackUrl(slug: string): string {
  const base = process.env.SSO_CALLBACK_BASE || new URL(env.googleCallbackUrl).origin;
  return `${base.replace(/\/$/, '')}/api/auth/sso/${encodeURIComponent(slug)}/callback`;
}

/** SAML (AUT-324): this connection's service provider entity id, which is also its metadata address. */
export function spEntityId(slug: string): string {
  return callbackUrl(slug).replace(/\/callback$/, '/metadata');
}

/** What admins see: everything but the secrets. */
export function publicConnection(c: ISsoConnection & { clientSecret?: string | null }) {
  const { clientSecret: _s, scimTokenHash: _t, ...rest } = c as ISsoConnection & { clientSecret?: string | null; scimTokenHash?: string | null };
  void _s;
  void _t;
  const saml = c.protocol === 'saml' ? { spEntityId: spEntityId(c.slug), acsUrl: callbackUrl(c.slug), samlCertCount: (c.samlCerts ?? []).length } : {};
  return { ...rest, ...saml, hasClientSecret: Boolean(c.clientSecret), redirectUri: callbackUrl(c.slug), scimEnabled: Boolean(c.scimTokenHint) };
}

const cleanList = (v: unknown, test?: RegExp) =>
  Array.isArray(v) ? [...new Set(v.map((x) => String(x).trim().toLowerCase()).filter((x) => x && (!test || test.test(x))))].slice(0, 50) : undefined;

async function checkInput(orgOid: mongoose.Types.ObjectId, input: Record<string, unknown>, actor: GrantActor, creating: boolean, protocol: 'oidc' | 'saml' = 'oidc') {
  const set: Record<string, unknown> = {};
  if (creating) set.protocol = protocol;
  if (creating || input.slug !== undefined) {
    const slug = String(input.slug ?? '').trim().toLowerCase();
    if (!SLUG.test(slug)) throw new ApiError(400, 'The sign-in name must be 2 to 41 lowercase letters, numbers or dashes');
    set.slug = slug;
  }
  if (creating || input.name !== undefined) {
    const name = String(input.name ?? '').trim().slice(0, 80);
    if (!name) throw new ApiError(400, 'Give the connection a name, such as Okta');
    set.name = name;
  }
  if (protocol === 'saml') Object.assign(set, checkSaml(input, creating));
  if (protocol === 'oidc' && (creating || input.issuer !== undefined)) {
    let url: URL;
    try {
      url = new URL(String(input.issuer ?? ''));
    } catch {
      throw new ApiError(400, 'The issuer must be a web address, such as https://example.okta.com');
    }
    if (url.protocol !== 'https:' && !(process.env.NODE_ENV === 'test' && url.protocol === 'http:')) throw new ApiError(400, 'The issuer must use https');
    set.issuer = url.toString().replace(/\/$/, '');
  }
  if (protocol === 'oidc' && (creating || input.clientId !== undefined)) {
    const id = String(input.clientId ?? '').trim();
    if (!id) throw new ApiError(400, 'Enter the client id from your provider');
    set.clientId = id.slice(0, 200);
  }
  if (input.clientSecret !== undefined && input.clientSecret !== '') set.clientSecret = encryptSecret(String(input.clientSecret).slice(0, 500));
  if (input.clientSecret === null) set.clientSecret = null;
  const scopes = cleanList(input.scopes, /^[a-z0-9_.:-]+$/);
  if (scopes) set.scopes = [...new Set(['openid', ...scopes])];
  const domains = cleanList(input.allowedDomains);
  if (domains) {
    const bad = domains.find((d) => !DOMAIN.test(d));
    if (bad) throw new ApiError(400, `"${bad}" is not an email domain`);
    set.allowedDomains = domains;
  }
  const tenants = cleanList(input.allowedTenants);
  if (tenants) set.allowedTenants = tenants;
  for (const k of ['enabled', 'ssoOnly', 'autoCreate'] as const) if (typeof input[k] === 'boolean') set[k] = input[k];
  if (input.groupsClaim !== undefined) set.groupsClaim = String(input.groupsClaim || 'groups').trim().slice(0, 100);
  // Mapping a group to a role hands that role out, so the person setting it must be able to hand it out themselves.
  const roleIds: string[] = [];
  if (Array.isArray(input.groupRoles)) {
    const rows = (input.groupRoles as Array<{ group?: unknown; roleId?: unknown }>)
      .map((r) => ({ group: String(r.group ?? '').trim(), roleId: String(r.roleId ?? '') }))
      .filter((r) => r.group && r.roleId);
    if (rows.some((r) => !mongoose.isValidObjectId(r.roleId))) throw new ApiError(400, 'Choose a role for each group');
    set.groupRoles = rows.slice(0, 100);
    roleIds.push(...rows.map((r) => r.roleId));
  }
  if (input.defaultRoleId !== undefined) {
    if (input.defaultRoleId && !mongoose.isValidObjectId(String(input.defaultRoleId))) throw new ApiError(400, 'Unknown default role');
    set.defaultRoleId = input.defaultRoleId || null;
    if (input.defaultRoleId) roleIds.push(String(input.defaultRoleId));
  }
  for (const id of [...new Set(roleIds)]) {
    const role = await Role.findById(id).select('name permissions').lean();
    if (!role) throw new ApiError(400, 'One of the roles does not exist');
    assertCanAssignRole(actor, { name: role.name, permissions: await roleTreePermissions([role._id]) }, { via: 'sso_group_roles' });
  }
  if (Array.isArray(input.breakGlassUserIds)) {
    const ids = [...new Set((input.breakGlassUserIds as unknown[]).map(String))].filter((x) => mongoose.isValidObjectId(x));
    const members = await OrganizationMember.countDocuments({ organization: orgOid, user: { $in: ids }, status: 'active' });
    if (members !== ids.length) throw new ApiError(400, 'Break-glass people must be active members of this workspace');
    set.breakGlassUserIds = ids;
  }
  return set;
}

export async function listConnections(orgId: string) {
  const rows = await SsoConnection.find({ taskflowOrganizationId: orgId }).select('+clientSecret').sort({ createdAt: 1 }).lean();
  return rows.map((r) => publicConnection(r as never));
}

export async function createConnection(orgId: string, input: Record<string, unknown>, actor: GrantActor) {
  const orgOid = new mongoose.Types.ObjectId(orgId);
  const set = await checkInput(orgOid, input, actor, true, input.protocol === 'saml' ? 'saml' : 'oidc');
  await assertSsoOnlySafe(orgOid, { ...set } as never);
  if (await SsoConnection.exists({ slug: set.slug })) throw new ApiError(409, 'That sign-in name is taken');
  const doc = await SsoConnection.create({ ...set, taskflowOrganizationId: orgOid, createdBy: actor.id });
  logAudit({ userId: actor.id, action: 'auth.sso.connection_created', resourceType: 'sso_connection', resourceId: String(doc._id), meta: { slug: doc.slug, protocol: doc.protocol, issuer: doc.issuer ?? doc.samlEntryPoint } });
  return publicConnection((await SsoConnection.findById(doc._id).select('+clientSecret').lean()) as never);
}

export async function updateConnection(orgId: string, id: string, input: Record<string, unknown>, actor: GrantActor) {
  const orgOid = new mongoose.Types.ObjectId(orgId);
  const current = await SsoConnection.findOne({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: orgOid }).lean();
  if (!current) throw new ApiError(404, 'SSO connection not found');
  const set = await checkInput(orgOid, input, actor, false, current.protocol === 'saml' ? 'saml' : 'oidc');
  await assertSsoOnlySafe(orgOid, { ...current, ...set } as never);
  if (set.slug && set.slug !== current.slug && (await SsoConnection.exists({ slug: set.slug }))) throw new ApiError(409, 'That sign-in name is taken');
  await SsoConnection.updateOne({ _id: current._id }, { $set: set });
  logAudit({ userId: actor.id, action: 'auth.sso.connection_updated', resourceType: 'sso_connection', resourceId: id, meta: { changed: Object.keys(set).filter((k) => k !== 'clientSecret') } });
  return publicConnection((await SsoConnection.findById(current._id).select('+clientSecret').lean()) as never);
}

export async function deleteConnection(orgId: string, id: string, actor: GrantActor) {
  const res = await SsoConnection.deleteOne({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: orgId });
  if (!res.deletedCount) throw new ApiError(404, 'SSO connection not found');
  logAudit({ userId: actor.id, action: 'auth.sso.connection_deleted', resourceType: 'sso_connection', resourceId: id });
  return { deleted: true };
}

/** "SSO only" needs the connection on and someone who can still sign in with a password if the provider is down. */
async function assertSsoOnlySafe(orgOid: mongoose.Types.ObjectId, c: Pick<ISsoConnection, 'ssoOnly' | 'enabled' | 'breakGlassUserIds'>) {
  if (!c.ssoOnly) return;
  if (!c.enabled) throw new ApiError(400, 'Turn the connection on before making it the only way to sign in');
  if (!c.breakGlassUserIds?.length) throw new ApiError(400, 'Choose at least one break-glass person who can still sign in with a password');
  void orgOid;
}

/** A new SCIM token, shown once. The old one stops working. */
export async function rotateScimToken(orgId: string, id: string, actor: GrantActor) {
  const token = `scim_${crypto.randomBytes(32).toString('base64url')}`;
  const res = await SsoConnection.updateOne({ _id: mongoose.isValidObjectId(id) ? id : null, taskflowOrganizationId: orgId }, { $set: { scimTokenHash: sha(token), scimTokenHint: token.slice(-4) } });
  if (!res.matchedCount) throw new ApiError(404, 'SSO connection not found');
  logAudit({ userId: actor.id, action: 'auth.sso.scim_token_rotated', resourceType: 'sso_connection', resourceId: id });
  return { token, baseUrl: `${callbackUrl('x').replace(/\/api\/auth\/sso\/x\/callback$/, '')}/api/scim/v2` };
}

export async function connectionForScimToken(token: string) {
  if (!token.startsWith('scim_')) return null;
  return SsoConnection.findOne({ scimTokenHash: sha(token) }).lean();
}

// ── Sign-in ────────────────────────────────────────────────────────────────

const domainOf = (email: string) => email.split('@')[1]?.toLowerCase() ?? '';

/** The sign-in page asks this with an email: the workspace connection for that email's domain, if any. */
const httpsUrl = (v: unknown, what: string) => {
  let url: URL;
  try {
    url = new URL(String(v ?? ''));
  } catch {
    throw new ApiError(400, `The ${what} must be a web address`);
  }
  if (url.protocol !== 'https:' && !(process.env.NODE_ENV === 'test' && url.protocol === 'http:')) throw new ApiError(400, `The ${what} must use https`);
  return url.toString();
};

/** SAML settings from pasted IdP metadata, or the sign-in address and certificate typed in (AUT-324). */
function checkSaml(input: Record<string, unknown>, creating: boolean): Record<string, unknown> {
  const set: Record<string, unknown> = {};
  let entryPoint = input.samlEntryPoint;
  let certs: unknown[] | undefined = input.samlCertificate !== undefined && input.samlCertificate !== '' ? [input.samlCertificate] : undefined;
  let entityId = input.samlIdpEntityId;
  if (typeof input.samlMetadata === 'string' && input.samlMetadata.trim()) {
    const m = readIdpMetadata(input.samlMetadata);
    entryPoint = entryPoint || m.entryPoint;
    certs = certs ?? m.certs;
    entityId = entityId || m.entityId;
    if (!certs?.length) throw new ApiError(400, 'The metadata has no signing certificate');
  }
  if (creating || entryPoint !== undefined) {
    if (!entryPoint) throw new ApiError(400, "Enter the provider's SAML sign-in address, or paste its metadata");
    set.samlEntryPoint = httpsUrl(entryPoint, 'SAML sign-in address');
  }
  if (creating || certs) {
    if (!certs?.length) throw new ApiError(400, "Paste the provider's signing certificate, or its metadata");
    set.samlCerts = [...new Set(certs.map(cleanCertificate))].slice(0, 5);
  }
  if (entityId !== undefined) set.samlIdpEntityId = entityId ? String(entityId).trim().slice(0, 500) : null;
  return set;
}

export async function discoverByEmail(email: unknown) {
  const domain = domainOf(String(email ?? '').trim().toLowerCase());
  if (!domain) return null;
  const c = await SsoConnection.findOne({ enabled: true, allowedDomains: domain }).select('slug name').lean();
  return c ? { slug: c.slug, name: c.name, startUrl: `/api/auth/sso/${c.slug}/start` } : null;
}

async function enabledConnection(slug: string) {
  const c = await SsoConnection.findOne({ slug: String(slug).toLowerCase(), enabled: true }).select('+clientSecret').lean();
  if (!c) throw new ApiError(404, 'This single sign-on is not set up or is turned off');
  return c;
}

const samlOf = (c: ISsoConnection) =>
  samlClient({ entryPoint: c.samlEntryPoint!, certs: c.samlCerts ?? [], idpIssuer: c.samlIdpEntityId, spEntityId: spEntityId(c.slug), acsUrl: callbackUrl(c.slug) });

/** The service provider metadata a SAML provider is set up from. */
export async function samlMetadata(slug: string) {
  const c = await SsoConnection.findOne({ slug: String(slug).toLowerCase(), protocol: 'saml' }).lean();
  if (!c) throw new ApiError(404, 'This single sign-on is not set up');
  return samlOf(c).generateServiceProviderMetadata(null);
}

export async function startSignIn(slug: string, loginHint?: unknown) {
  const c = await enabledConnection(slug);
  if (c.protocol === 'saml') return samlOf(c).getAuthorizeUrlAsync('', { additionalParams: {} });
  const d = await discover(c.issuer!);
  const { verifier, challenge } = pkcePair();
  const nonce = crypto.randomBytes(16).toString('base64url');
  const jti = crypto.randomBytes(12).toString('hex');
  // The state is encrypted, so the PKCE verifier and nonce never show in the browser.
  const state = Buffer.from(encryptSecret(JSON.stringify({ cid: String(c._id), verifier, nonce, jti, exp: Date.now() + STATE_TTL_MS }))).toString('base64url');
  const hint = typeof loginHint === 'string' && /^[^\s@]+@[^\s@]+$/.test(loginHint) ? loginHint : undefined;
  return authorizeUrl(d, { clientId: c.clientId!, redirectUri: callbackUrl(c.slug), scopes: c.scopes, state, nonce, challenge, loginHint: hint });
}

function readState(state: unknown): { cid: string; verifier: string; nonce: string; jti: string; exp: number } {
  try {
    const s = JSON.parse(decryptSecret(Buffer.from(String(state ?? ''), 'base64url').toString('utf8')));
    if (!s.cid || !s.verifier || !s.nonce || !s.jti || Date.now() > s.exp) throw new Error('old');
    return s;
  } catch {
    throw new ApiError(400, 'This sign-in has expired. Start again.', { code: 'SSO_STATE' });
  }
}

/** The provider sent the person back: checks everything and returns the Atrium user to sign in. */
export async function finishSignIn(slug: string, query: { code?: unknown; state?: unknown; error?: unknown }): Promise<string> {
  if (query.error) throw new ApiError(401, 'The sign-in provider did not sign you in', { code: 'SSO_PROVIDER_ERROR' });
  const c = await enabledConnection(slug);
  const s = readState(query.state);
  if (s.cid !== String(c._id)) throw new ApiError(400, 'This sign-in was started for another connection', { code: 'SSO_STATE' });
  const { count } = await hitCounter(`sso-state:${s.jti}`, STATE_TTL_MS);
  if (count > 1) throw new ApiError(400, 'This sign-in was already used. Start again.', { code: 'SSO_STATE' });
  const d = await discover(c.issuer!);
  const idToken = await exchangeCode(d, {
    clientId: c.clientId!,
    clientSecret: c.clientSecret ? decryptSecret(c.clientSecret) : null,
    redirectUri: callbackUrl(c.slug),
    code: String(query.code ?? ''),
    verifier: s.verifier,
  });
  const claims = await verifyIdToken(idToken, d, { clientId: c.clientId!, nonce: s.nonce });
  return userForClaims(c, claims);
}

/**
 * The SAML provider posted its response back (AUT-324). The assertion must be signed by one of the provider's
 * certificates, for this service provider, to this address, in its time window, answer a request this server sent,
 * and not have been used before; then the same rules as OpenID Connect apply.
 */
export async function finishSamlSignIn(slug: string, body: { SAMLResponse?: unknown; RelayState?: unknown }): Promise<string> {
  const c = await enabledConnection(slug);
  if (c.protocol !== 'saml') throw new ApiError(400, 'This single sign-on does not use SAML', { code: 'SSO_STATE' });
  let profile;
  try {
    const r = await samlOf(c).validatePostResponseAsync({ SAMLResponse: String(body.SAMLResponse ?? ''), RelayState: String(body.RelayState ?? '') });
    profile = r.profile;
  } catch (err) {
    logAudit({ action: 'auth.login_failed', resourceType: 'sso_connection', resourceId: String(c._id), meta: { reason: 'saml_invalid', connection: c.slug, detail: String((err as Error)?.message ?? '').slice(0, 200) } });
    throw new ApiError(401, 'The sign-in provider’s answer could not be verified', { code: 'SSO_SAML_INVALID' });
  }
  if (!profile?.nameID) throw new ApiError(401, 'The sign-in provider did not say who you are', { code: 'SSO_SAML_INVALID' });
  // The bearer confirmation must be for this address: node-saml doesn't check the Recipient itself.
  const assertionXml = profile.getAssertionXml?.() ?? '';
  const recipients = [...assertionXml.matchAll(/<(?:\w+:)?SubjectConfirmationData\b[^>]*\bRecipient="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
  if (!recipients.length || recipients.some((r) => r !== callbackUrl(c.slug))) {
    logAudit({ action: 'auth.login_failed', resourceType: 'sso_connection', resourceId: String(c._id), meta: { reason: 'saml_recipient', connection: c.slug } });
    throw new ApiError(401, 'The sign-in provider’s answer is for another address', { code: 'SSO_SAML_INVALID' });
  }
  return userForClaims(c, claimsFromProfile(profile, c.groupsClaim || 'groups') as IdClaims);
}

function groupsOf(claims: IdClaims, claim: string): string[] {
  const v = claims[claim];
  return Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(/[\s,]+/).filter(Boolean) : [];
}

/** The provider group → role mapping, first match. It applies at every sign-in, so the provider stays in charge. */
function roleForGroups(c: ISsoConnection, groups: string[]): mongoose.Types.ObjectId | null {
  const set = new Set(groups.map((g) => g.toLowerCase()));
  return (c.groupRoles.find((r) => set.has(r.group.toLowerCase()))?.roleId as mongoose.Types.ObjectId | undefined) ?? null;
}

export async function userForClaims(c: ISsoConnection, claims: IdClaims): Promise<string> {
  const email = String(claims.email ?? claims.preferred_username ?? '').trim().toLowerCase();
  const verified = claims.email_verified === undefined ? true : claims.email_verified === true || claims.email_verified === 'true';
  const fail = (message: string, code: string) => {
    logAudit({ action: 'auth.login_failed', resourceType: 'sso_connection', resourceId: String(c._id), meta: { reason: code.toLowerCase(), email, connection: c.slug } });
    return new ApiError(403, message, { code });
  };
  if (c.allowedTenants.length && !c.allowedTenants.includes(String(claims.tid ?? '').toLowerCase())) throw fail('Your organisation’s directory is not allowed to sign in here', 'SSO_TENANT_NOT_ALLOWED');
  if (!email || !/^[^\s@]+@[^\s@]+$/.test(email)) throw fail('The sign-in provider did not send an email address', 'SSO_NO_EMAIL');
  if (c.allowedDomains.length && !c.allowedDomains.includes(domainOf(email))) throw fail(`Email addresses at ${domainOf(email)} can’t sign in here`, 'SSO_DOMAIN_NOT_ALLOWED');

  const groups = groupsOf(claims, c.groupsClaim || 'groups');
  const mappedRole = roleForGroups(c, groups);
  let user = await User.findOne({ ssoIdentities: { $elemMatch: { connectionId: c._id, subject: claims.sub } } });
  if (!user) {
    // An existing account is linked only when its email is in this workspace's domains and the provider verified it,
    // so a provider can't take over accounts outside the domains its admin owns.
    const byEmail = await User.findOne({ email });
    if (byEmail) {
      // People this connection created through SCIM are its own to link.
      const provisioned = (byEmail.ssoIdentities ?? []).some((i) => String(i.connectionId) === String(c._id) && i.subject.startsWith('scim:'));
      if (!verified || !(provisioned || c.allowedDomains.includes(domainOf(email)))) throw fail('This email already has an account that this sign-in can’t take over. Sign in the usual way.', 'SSO_LINK_NOT_ALLOWED');
      await User.updateOne({ _id: byEmail._id }, { $pull: { ssoIdentities: { connectionId: c._id, subject: { $regex: '^scim:' } } } });
      await User.updateOne({ _id: byEmail._id }, { $push: { ssoIdentities: { connectionId: c._id, subject: claims.sub } } });
      user = await User.findById(byEmail._id);
    } else {
      if (!c.autoCreate) throw fail('You don’t have an account here yet. Ask your admin to add you.', 'SSO_NO_ACCOUNT');
      await assertUserSeatAvailable('User limit reached. Cannot create new user via SSO.');
      await assertWorkspaceSeat(String(c.taskflowOrganizationId));
      const fallback = await defaultRoleAssignment(String(c.taskflowOrganizationId));
      user = await User.create({
        email,
        name: String(claims.name ?? '').trim() || email.split('@')[0],
        password: null,
        provider: AuthProvider.SSO,
        providerEmail: email,
        ssoIdentities: [{ connectionId: c._id, subject: claims.sub }],
        // New people: their group's role, else the connection's default role, else the platform default.
        roleId: mappedRole ?? c.defaultRoleId ?? fallback.roleId,
        permissions: mappedRole || c.defaultRoleId ? [] : fallback.permissions,
        role: 'user',
        userType: UserType.TASKFLOW,
        mustChangePassword: false,
      });
      logAudit({ userId: String(user._id), action: 'auth.sso.user_created', resourceType: 'user', resourceId: String(user._id), meta: { connection: c.slug, email } });
    }
  }
  if (!user) throw new ApiError(500, 'Could not sign in');
  if (mappedRole && String(user.roleId ?? '') !== String(mappedRole)) {
    await User.updateOne({ _id: user._id }, { $set: { roleId: mappedRole } });
    logAudit({ userId: String(user._id), action: 'auth.sso.role_from_groups', resourceType: 'user', resourceId: String(user._id), meta: { connection: c.slug, roleId: String(mappedRole), groups: groups.slice(0, 20) } });
  }
  // Signing in here makes them a member of the workspace (or makes an invite active).
  await OrganizationMember.updateOne({ organization: c.taskflowOrganizationId, user: user._id }, { $set: { status: 'active' }, $setOnInsert: { role: 'org_member' } }, { upsert: true });
  return String(user._id);
}

/** "SSO only": a staff password sign-in for a member of such a workspace is refused, unless they are break-glass. */
export async function ssoOnlyConnectionFor(userId: string) {
  const memberships = await OrganizationMember.find({ user: userId, status: 'active' }).select('organization').lean();
  if (!memberships.length) return null;
  const c = await SsoConnection.findOne({ taskflowOrganizationId: { $in: memberships.map((m) => m.organization) }, enabled: true, ssoOnly: true, breakGlassUserIds: { $ne: userId } })
    .select('slug name')
    .lean();
  return c;
}

export async function orgSlug(orgId: string) {
  return (await Organization.findById(orgId).select('slug').lean())?.slug ?? '';
}
