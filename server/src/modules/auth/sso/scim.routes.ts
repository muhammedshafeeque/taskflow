/**
 * AUT-177: SCIM 2.0 user provisioning, so the identity provider adds people and removes leavers' access.
 * Authenticated with the connection's bearer token (Core → Security → SSO → SCIM token). Mounted at /api/scim/v2.
 * Only people of the connection's workspace are seen. Deactivating someone ends their membership and sessions, and
 * disables the account if they belong to no other workspace.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import mongoose from 'mongoose';
import { logAudit } from '../../auditLogs/logAudit';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { assertUserSeatAvailable, assertWorkspaceSeat } from '../../users/userSeats';
import { defaultRoleAssignment } from '../../platformSettings/platformSettings.service';
import { revokeAllSessions } from '../authSession.service';
import { AuthProvider, User, UserType } from '../user.model';
import { connectionForScimToken } from './sso.service';
import type { ISsoConnection } from './ssoConnection.model';

const USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const PATCH = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';

type ScimReq = Request & { scim?: ISsoConnection };
const router = Router();

function send(res: Response, status: number, body: unknown) {
  res.status(status).type('application/scim+json').send(JSON.stringify(body));
}
const fail = (res: Response, status: number, detail: string, scimType?: string) => send(res, status, { schemas: [ERROR], status: String(status), detail, ...(scimType ? { scimType } : {}) });

router.use(async (req: ScimReq, res: Response, next: NextFunction) => {
  const auth = req.headers.authorization ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  const c = token ? await connectionForScimToken(token).catch(() => null) : null;
  if (!c) return fail(res, 401, 'A valid SCIM token is required');
  req.scim = c as ISsoConnection;
  next();
});

const wrap = (fn: (req: ScimReq, res: Response) => Promise<void>) => (req: ScimReq, res: Response) => {
  fn(req, res).catch((err) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    fail(res, status, status === 500 ? 'Something went wrong' : String((err as Error).message));
  });
};

const base = (req: Request) => `${req.protocol}://${req.get('host')}${req.baseUrl}`;

type U = { _id: unknown; email: string; name?: string; enabled?: boolean; createdAt?: Date; updatedAt?: Date };
function toScim(req: Request, u: U, active: boolean) {
  const [givenName, ...rest] = String(u.name ?? '').split(' ');
  return {
    schemas: [USER],
    id: String(u._id),
    userName: u.email,
    name: { formatted: u.name ?? '', givenName: givenName ?? '', familyName: rest.join(' ') },
    displayName: u.name ?? '',
    emails: [{ value: u.email, primary: true, type: 'work' }],
    active,
    meta: { resourceType: 'User', created: u.createdAt, lastModified: u.updatedAt, location: `${base(req)}/Users/${String(u._id)}` },
  };
}

async function memberOf(c: ISsoConnection, userId: unknown) {
  return OrganizationMember.findOne({ organization: c.taskflowOrganizationId, user: userId }).lean();
}
async function scimUser(req: ScimReq, id: string) {
  if (!mongoose.isValidObjectId(id)) return null;
  const u = await User.findById(id).lean();
  if (!u) return null;
  const m = await memberOf(req.scim!, u._id);
  // Someone this connection deactivated stays visible to it (inactive), so the provider can turn them back on.
  const provisioned = (u.ssoIdentities ?? []).some((i) => String(i.connectionId) === String(req.scim!._id));
  if (!m && !provisioned) return null;
  return { u, active: Boolean(m && m.status === 'active' && u.enabled !== false) };
}

const emailOf = (body: Record<string, any>) =>
  String(body.userName || (Array.isArray(body.emails) ? (body.emails.find((e: any) => e.primary) ?? body.emails[0])?.value : '') || '').trim().toLowerCase();
const nameOf = (body: Record<string, any>, email: string) =>
  String(body.displayName || body.name?.formatted || [body.name?.givenName, body.name?.familyName].filter(Boolean).join(' ') || email.split('@')[0]).trim().slice(0, 120);

async function setActive(c: ISsoConnection, userId: mongoose.Types.ObjectId, active: boolean) {
  if (active) {
    await OrganizationMember.updateOne({ organization: c.taskflowOrganizationId, user: userId }, { $set: { status: 'active' }, $setOnInsert: { role: 'org_member' } }, { upsert: true });
    const was = await User.findOneAndUpdate({ _id: userId }, { $set: { enabled: true } }).select('enabled').lean();
    if (was?.enabled === false) {
      const { syncManagerTasksForAccount } = await import('../../hrms/employeeTasks');
      await syncManagerTasksForAccount(userId);
    }
    logAudit({ action: 'auth.scim.user_activated', actorType: 'system', actorLabel: `SCIM ${c.slug}`, resourceType: 'user', resourceId: String(userId) });
    return;
  }
  await OrganizationMember.deleteOne({ organization: c.taskflowOrganizationId, user: userId });
  const elsewhere = await OrganizationMember.exists({ user: userId, status: 'active' });
  if (!elsewhere) {
    await User.updateOne({ _id: userId }, { $set: { enabled: false } });
    // Their reports' manager tasks move on, as when an admin disables the account (AUT-354).
    const { syncManagerTasksForAccount } = await import('../../hrms/employeeTasks');
    await syncManagerTasksForAccount(userId);
  }
  const signedOut = await revokeAllSessions(String(userId));
  logAudit({ action: 'auth.scim.user_deactivated', actorType: 'system', actorLabel: `SCIM ${c.slug}`, resourceType: 'user', resourceId: String(userId), meta: { accountDisabled: !elsewhere, signedOut } });
}

router.get('/ServiceProviderConfig', (_req, res) =>
  send(res, 200, {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'The SCIM token from Core → Security → SSO' }],
  })
);
router.get('/ResourceTypes', (_req, res) => send(res, 200, { schemas: [LIST], totalResults: 1, Resources: [{ id: 'User', name: 'User', endpoint: '/Users', schema: USER }] }));

router.get(
  '/Users',
  wrap(async (req, res) => {
    const c = req.scim!;
    const filter = String(req.query.filter ?? '');
    const m = filter.match(/^\s*(userName|emails(?:\.value)?|externalId)\s+eq\s+"([^"]+)"\s*$/i);
    if (filter && !m) return fail(res, 400, 'Only "userName eq" filters are supported', 'invalidFilter');
    const startIndex = Math.max(1, Number(req.query.startIndex) || 1);
    const count = Math.min(200, Math.max(0, Number(req.query.count ?? 100) || 0));
    const members = await OrganizationMember.find({ organization: c.taskflowOrganizationId }).select('user status').lean();
    const statusOf = new Map(members.map((x) => [String(x.user), x.status]));
    const ids = [...statusOf.keys()];
    const q: Record<string, unknown> = { $or: [{ _id: { $in: ids } }, { 'ssoIdentities.connectionId': c._id }], userType: { $ne: 'customer' } };
    if (m) q.email = m[2].trim().toLowerCase();
    const total = await User.countDocuments(q);
    const users = await User.find(q).sort({ createdAt: 1 }).skip(startIndex - 1).limit(count).lean();
    send(res, 200, {
      schemas: [LIST],
      totalResults: total,
      startIndex,
      itemsPerPage: users.length,
      Resources: users.map((u) => toScim(req, u as never, statusOf.get(String(u._id)) === 'active' && u.enabled !== false)),
    });
  })
);

router.get(
  '/Users/:id',
  wrap(async (req, res) => {
    const found = await scimUser(req, req.params.id);
    if (!found) return fail(res, 404, 'User not found');
    send(res, 200, toScim(req, found.u as never, found.active));
  })
);

router.post(
  '/Users',
  wrap(async (req, res) => {
    const c = req.scim!;
    const body = (req.body ?? {}) as Record<string, any>;
    const email = emailOf(body);
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) return fail(res, 400, 'userName must be an email address', 'invalidValue');
    if (c.allowedDomains.length && !c.allowedDomains.includes(email.split('@')[1])) return fail(res, 400, `Email addresses at ${email.split('@')[1]} aren't allowed for this workspace`, 'invalidValue');
    const existing = await User.findOne({ email }).lean();
    if (existing) {
      if (await memberOf(c, existing._id)) return fail(res, 409, 'This person is already in the workspace', 'uniqueness');
      // An account from elsewhere joins the workspace; it isn't taken over.
      await setActive(c, existing._id as mongoose.Types.ObjectId, body.active !== false);
      const again = await scimUser(req, String(existing._id));
      return send(res, 201, toScim(req, existing as never, Boolean(again?.active)));
    }
    await assertUserSeatAvailable('User limit reached. Cannot add more users.');
    await assertWorkspaceSeat(String(c.taskflowOrganizationId));
    const fallback = await defaultRoleAssignment(String(c.taskflowOrganizationId));
    const created = await User.create({
      email,
      name: nameOf(body, email),
      password: null,
      provider: AuthProvider.SSO,
      providerEmail: email,
      ssoIdentities: [{ connectionId: c._id, subject: `scim:${email}` }],
      roleId: c.defaultRoleId ?? fallback.roleId,
      permissions: c.defaultRoleId ? [] : fallback.permissions,
      role: 'user',
      userType: UserType.TASKFLOW,
      mustChangePassword: false,
      enabled: body.active !== false,
    });
    if (body.active !== false) await OrganizationMember.create({ organization: c.taskflowOrganizationId, user: created._id, role: 'org_member', status: 'active' });
    logAudit({ action: 'auth.scim.user_created', actorType: 'system', actorLabel: `SCIM ${c.slug}`, resourceType: 'user', resourceId: String(created._id), meta: { email } });
    send(res, 201, toScim(req, created.toObject() as never, body.active !== false));
  })
);

async function applyChanges(req: ScimReq, res: Response, changes: { active?: boolean; name?: string }) {
  const found = await scimUser(req, req.params.id);
  if (!found) return fail(res, 404, 'User not found');
  if (changes.name) await User.updateOne({ _id: found.u._id }, { $set: { name: changes.name } });
  if (typeof changes.active === 'boolean' && changes.active !== found.active) await setActive(req.scim!, found.u._id as mongoose.Types.ObjectId, changes.active);
  const after = await scimUser(req, req.params.id);
  send(res, 200, toScim(req, (after?.u ?? found.u) as never, Boolean(after?.active)));
}

router.put(
  '/Users/:id',
  wrap(async (req, res) => {
    const body = (req.body ?? {}) as Record<string, any>;
    const hasName = body.name || body.displayName;
    await applyChanges(req, res, { active: typeof body.active === 'boolean' ? body.active : undefined, name: hasName ? nameOf(body, '') : undefined });
  })
);

router.patch(
  '/Users/:id',
  wrap(async (req, res) => {
    const body = (req.body ?? {}) as { schemas?: string[]; Operations?: Array<{ op?: string; path?: string; value?: any }> };
    if (!Array.isArray(body.Operations)) return fail(res, 400, `Send a ${PATCH} with Operations`, 'invalidSyntax');
    const changes: { active?: boolean; name?: string } = {};
    const bool = (v: unknown) => (typeof v === 'string' ? v.toLowerCase() === 'true' : Boolean(v));
    for (const op of body.Operations) {
      if (!['replace', 'add'].includes(String(op.op ?? '').toLowerCase())) continue;
      const path = String(op.path ?? '').toLowerCase();
      if (path === 'active') changes.active = bool(op.value);
      else if (!path && op.value && typeof op.value === 'object') {
        if ('active' in op.value) changes.active = bool(op.value.active);
        if (op.value.displayName || op.value.name) changes.name = nameOf(op.value, '');
      } else if (path === 'displayname' || path === 'name.formatted') changes.name = String(op.value ?? '').trim().slice(0, 120);
    }
    await applyChanges(req, res, changes);
  })
);

router.delete(
  '/Users/:id',
  wrap(async (req, res) => {
    const found = await scimUser(req, req.params.id);
    if (!found) return fail(res, 404, 'User not found');
    if (found.active) await setActive(req.scim!, found.u._id as mongoose.Types.ObjectId, false);
    res.status(204).end();
  })
);

export const scimRoutes = router;
