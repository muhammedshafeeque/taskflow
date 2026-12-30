/**
 * AUT-301: a customer admin can give a non-admin Quotations, Requirements and Agreements through a portal role,
 * and staff can grant or revoke them on one member; the permissions the portal reads and the API enforces agree.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { env } from '../../config/env';
import { errorHandler } from '../../middleware/errorHandler';
import { customerQuoteRoutes } from '../crm/quotes/customerQuotes';
import { customerRequirementRoutes } from '../requirements/requirements.routes';
import { Organization } from '../organizations/organization.model';
import { CustomerOrg } from './customer-org/customerOrg.model';
import { CustomerRole } from './customer-role/customerRole.model';
import { CustomerUser } from './customer-user/customerUser.model';
import { completeCustomerLogin } from '../auth/auth.service';
import { effectiveCustomerPermissions, userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { CUSTOMER_PERMISSIONS } from '../../shared/constants/permissions';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';
const tokens: Record<string, string> = {};
const ids: Record<string, string> = {};

async function status(who: string, path: string): Promise<number> {
  const res = await fetch(`${base}/api/customer${path}`, { headers: { Authorization: `Bearer ${tokens[who]}` } });
  return res.status;
}

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/customer/quotes', customerQuoteRoutes);
  app.use('/api/customer/requirements', customerRequirementRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const owner = new mongoose.Types.ObjectId();
  const org = await Organization.create({ name: 'Studio', slug: 'aut301', createdBy: owner });
  const acme = await CustomerOrg.create({ name: 'Acme', slug: 'acme301', contactEmail: 'ops@acme.test', createdBy: owner, taskflowOrganizationId: org._id });
  const [buyer, productOwner, member] = await CustomerRole.create([
    { customerOrgId: acme._id, name: 'Buyer', permissions: ['quotes:respond'] },
    { customerOrgId: acme._id, name: 'Product owner', permissions: ['requirements:approve', 'contracts:view'] },
    { customerOrgId: acme._id, name: 'Member', permissions: ['requests:create'] },
  ]);
  const people: Array<[string, mongoose.Types.ObjectId, Record<string, unknown>?]> = [
    ['bea', buyer._id],
    ['pia', productOwner._id],
    ['max', member._id],
    ['gil', member._id, { granted: ['quotes:view'], revoked: [] }],
    ['rex', buyer._id, { granted: [], revoked: ['quotes:respond'] }],
  ];
  for (const [name, roleId, permissionOverrides] of people) {
    const cu = await CustomerUser.create({
      customerOrgId: acme._id,
      name,
      email: `${name}@acme.test`,
      password: 'Passw0rd!x',
      roleId,
      status: 'active',
      mustChangePassword: false,
      ...(permissionOverrides ? { permissionOverrides } : {}),
    });
    ids[name] = String(cu._id);
    tokens[name] = jwt.sign({ sub: String(cu._id), userType: 'customer', type: 'access' }, env.jwtSecret, { expiresIn: '1h' });
  }
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await mongoose.disconnect();
  await mongo.stop();
});

describe('portal role permissions (AUT-301)', () => {
  it('maps the role editor codes, and acting on something includes seeing it', () => {
    const buyer = effectiveCustomerPermissions(['quotes:respond']);
    expect(userHasPermission(buyer, CUSTOMER_PERMISSIONS.QUOTE.QUOTE.RESPOND)).toBe(true);
    expect(userHasPermission(buyer, CUSTOMER_PERMISSIONS.QUOTE.QUOTE.LIST)).toBe(true);
    expect(userHasPermission(['requirements:view'], CUSTOMER_PERMISSIONS.REQUIREMENT.REQUIREMENT.LIST)).toBe(true);
    expect(userHasPermission(['requirements:view'], CUSTOMER_PERMISSIONS.REQUIREMENT.REQUIREMENT.APPROVE)).toBe(false);
    expect(userHasPermission(['contracts:request'], CUSTOMER_PERMISSIONS.CONTRACT.CONTRACT.VIEW)).toBe(true);
    // A revoked code is taken away even though the role holds it under another spelling.
    expect(effectiveCustomerPermissions(['quotes:view', 'requests:create'], { revoked: ['quotes:view'] })).not.toContain(CUSTOMER_PERMISSIONS.QUOTE.QUOTE.LIST);
  });

  it('a non-admin given Quotations or Requirements reaches those pages, others are refused', async () => {
    expect(await status('bea', '/quotes')).toBe(200);
    expect(await status('bea', '/requirements')).toBe(403);
    expect(await status('pia', '/requirements')).toBe(200);
    expect(await status('pia', '/quotes')).toBe(403);
    expect(await status('max', '/quotes')).toBe(403);
    expect(await status('max', '/requirements')).toBe(403);
  });

  it('staff grants and revokes on one member count, in the API and in what the portal is told at sign-in', async () => {
    expect(await status('gil', '/quotes')).toBe(200);
    const gil = (await completeCustomerLogin(ids.gil)).user as { customerPermissions: string[] };
    expect(userHasPermission(gil.customerPermissions, CUSTOMER_PERMISSIONS.QUOTE.QUOTE.LIST)).toBe(true);
    // Responding was revoked: Rex can still see the quotations but not accept or decline them.
    const rex = (await completeCustomerLogin(ids.rex)).user as { customerPermissions: string[] };
    expect(userHasPermission(rex.customerPermissions, CUSTOMER_PERMISSIONS.QUOTE.QUOTE.RESPOND)).toBe(false);
    expect(userHasPermission(rex.customerPermissions, CUSTOMER_PERMISSIONS.QUOTE.QUOTE.LIST)).toBe(true);
    expect(await status('rex', '/quotes')).toBe(200);
  });
});
