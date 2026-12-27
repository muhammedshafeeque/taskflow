import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Organization } from '../../organizations/organization.model';
import { User } from '../../auth/user.model';
import { Asset } from '../models/asset.model';
import { AssetLicense } from '../models/assetLicense.model';
import { DiscoveryItem } from './discovery.models';
import { acceptItem, commitImport, createKey, ingestReport, licenseCompliance, previewImport, revokeKey, staleAssets } from './discovery.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let ws = '';
let orgOid: mongoose.Types.ObjectId;
let userId = '';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  orgOid = org._id as mongoose.Types.ObjectId;
  ws = String(org._id);
  userId = String((await User.create({ email: 'it@example.com', name: 'IT', password: 'Passw0rd!x', mustChangePassword: false }))._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('keeping the inventory current (AUT-210)', () => {
  it('imports a 200-row CSV with a preview and per-row problems', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => `Laptop ${i},laptop,SN${i},${i === 7 ? 'abc' : '1200'}`);
    const csv = ['Name,Category,Serial,Cost', ...rows].join('\n');
    const p = await previewImport(ws, { target: 'asset', csv });
    expect(p.summary).toEqual({ rows: 200, create: 199, update: 0, skip: 1 });
    expect(p.plans[7].errors[0]).toMatch(/Purchase cost/);
    const r = await commitImport(ws, { target: 'asset', csv }, userId);
    expect(r).toEqual({ created: 199, updated: 0, failed: [{ row: 9, error: expect.stringMatching(/Purchase cost/) }] });
    // The same file again finds them all, and changes nothing unless update is on.
    expect((await previewImport(ws, { target: 'asset', csv })).summary.skip).toBe(200);
    expect((await previewImport(ws, { target: 'asset', csv, updateIfExists: true })).summary.update).toBe(199);
  });

  it('updates web-01 from a report without a duplicate, queues an unknown laptop, and counts installed copies', async () => {
    await Asset.create({ taskflowOrganizationId: orgOid, assetTag: 'AST-0001', name: 'web-01', category: 'server', hostname: 'web-01', serialNumber: 'SRV1' });
    await AssetLicense.create({ taskflowOrganizationId: orgOid, name: 'Figma', seatsTotal: 1, softwareMatch: 'figma' });
    const { key, _id } = await createKey(ws, 'agents', userId);

    const out = await ingestReport(key, { hostname: 'WEB-01', serial: 'SRV1', os: 'Ubuntu 24.04', ips: ['10.0.0.9'], software: ['Figma Desktop'] });
    expect(out.results[0]).toEqual(expect.objectContaining({ result: 'updated', assetTag: 'AST-0001', matchedOn: 'serial' }));
    const web = await Asset.findOne({ assetTag: 'AST-0001' }).lean();
    expect(web?.ipAddress).toBe('10.0.0.9');
    expect(web?.discovered?.os).toBe('Ubuntu 24.04');
    expect(await Asset.countDocuments({})).toBe(1);

    await ingestReport(key, [{ hostname: 'lia-laptop', serial: 'LP9', software: ['Figma'] }, { hostname: 'lia-laptop', serial: 'LP9' }]);
    const queued = await DiscoveryItem.find({ status: 'open' }).lean();
    expect(queued).toHaveLength(1);
    expect(queued[0].seenCount).toBe(2);
    expect(await Asset.countDocuments({})).toBe(1);

    const accepted = await acceptItem(ws, String(queued[0]._id), { category: 'laptop' }, userId);
    expect(accepted.resolution).toMatch(/^Added as AST-/);
    expect(await licenseCompliance(ws)).toEqual([expect.objectContaining({ name: 'Figma', installed: 1, over: 0 })]);

    await Asset.updateOne({ assetTag: 'AST-0001' }, { $set: { 'discovered.lastSeenAt': new Date(Date.now() - 40 * 86400000) } });
    expect((await staleAssets(ws)).assets.map((a) => a.assetTag)).toEqual(['AST-0001']);

    await revokeKey(ws, _id, userId);
    await expect(ingestReport(key, { hostname: 'x' })).rejects.toThrow('revoked');
  });
});
