import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { User } from '../auth/user.model';
import { Organization } from '../organizations/organization.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { flushAuditLogs } from '../auditLogs/logAudit';
import { ensureDefaultPipeline } from './pipelines/pipelines.service';
import { checkLeadDuplicates, createLead } from './leads/leads.service';
import { emailDomainStats, isDisposableEmail, isFreeDomain, saveEmailDomainSettings, domainRulesFor } from './emailDomains';
import { emailDomain } from './leads/leadDuplicates';
import { CrmLead } from './models/crmLead.model';

jest.mock('../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let ws = '';
let sara = '';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});
beforeEach(async () => {
  await flushAuditLogs();
  await mongoose.connection.dropDatabase();
  const user = await User.create({ email: 'sara@example.com', name: 'Sara', password: 'Passw0rd!x', mustChangePassword: false });
  sara = String(user._id);
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: user._id });
  ws = String(org._id);
  await OrganizationMember.create({ organization: org._id, user: user._id, role: 'org_admin', status: 'active' });
  await ensureDefaultPipeline(ws);
});
afterAll(async () => {
  await flushAuditLogs();
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('free and throwaway email domains (AUT-273)', () => {
  it('ships both lists, with the old short list kept', () => {
    const stats = emailDomainStats();
    expect(stats.free).toBeGreaterThan(50_000);
    expect(stats.disposable).toBeGreaterThan(5_000);
    for (const d of ['gmail.com', 'rediffmail.com', 'zohomail.com', 'gmx.de', 'web.de']) expect(isFreeDomain(d)).toBe(true);
    expect(isFreeDomain('acme.io')).toBe(false);
    expect(isDisposableEmail('x@mailinator.com')).toBe(true);
    expect(isDisposableEmail('x@gmail.com')).toBe(false);
    // A provider that was not in the old list no longer makes strangers look like colleagues.
    expect(emailDomain('anna@web.de')).toBeUndefined();
    expect(emailDomain('ceo@acme.io')).toBe('acme.io');
  });

  it('does not report two people at the same free provider as the same company', async () => {
    await createLead(ws, { title: 'Anna', contactName: 'Anna', contactEmail: 'anna@web.de' }, sara);
    const check = await checkLeadDuplicates(ws, { title: 'Ben', contactName: 'Ben', contactEmail: 'ben@web.de' });
    expect(check.leads).toEqual([]);
    await createLead(ws, { title: 'Acme', contactName: 'Cara', contactEmail: 'cara@acme.io' }, sara);
    const colleague = await checkLeadDuplicates(ws, { title: 'Acme 2', contactName: 'Dev', contactEmail: 'dev@acme.io' });
    expect(colleague.leads.map((l) => l.reasons)).toEqual([['domain']]);
  });

  it('marks a throwaway address on the lead and still saves it', async () => {
    const lead = (await createLead(ws, { title: 'Spam?', contactName: 'X', contactEmail: 'x@mailinator.com' }, sara)) as { _id: unknown };
    expect((await CrmLead.findById(lead._id).lean())?.throwawayEmail).toBe(true);
    expect((await checkLeadDuplicates(ws, { title: 'Y', contactEmail: 'y@mailinator.com' })).throwawayEmail).toBe(true);
    const fine = (await createLead(ws, { title: 'Real', contactName: 'R', contactEmail: 'r@acme.io' }, sara)) as { _id: unknown };
    expect((await CrmLead.findById(fine._id).lean())?.throwawayEmail).toBe(false);
  });

  it('lets a company add a free provider or a throwaway domain, and allow a domain', async () => {
    await saveEmailDomainSettings(ws, { free: ['localmail.in'], disposable: ['@trash.example'], allowed: ['MAILINATOR.com', 'web.de'] }, sara);
    const rules = await domainRulesFor(ws);
    expect(isFreeDomain('localmail.in', rules)).toBe(true);
    expect(isDisposableEmail('a@trash.example', rules)).toBe(true);
    expect(isDisposableEmail('a@mailinator.com', rules)).toBe(false);
    expect(emailDomain('anna@web.de', rules)).toBe('web.de');

    await createLead(ws, { title: 'Anna', contactName: 'Anna', contactEmail: 'anna@web.de' }, sara);
    expect((await checkLeadDuplicates(ws, { title: 'Ben', contactEmail: 'ben@web.de' })).leads.map((l) => l.reasons)).toEqual([['domain']]);
    await expect(saveEmailDomainSettings(ws, { allowed: ['x.com'], free: ['x.com'] }, sara)).rejects.toMatchObject({ statusCode: 400 });
    await expect(saveEmailDomainSettings(ws, { free: ['not a domain'] }, sara)).rejects.toMatchObject({ statusCode: 400 });
  });
});
