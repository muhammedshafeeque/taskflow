import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

jest.mock('../../notifications/notificationDispatch.service', () => ({ notifyUser: jest.fn().mockResolvedValue(undefined) }));

import { Organization } from '../../organizations/organization.model';
import { OrganizationMember } from '../../organizations/organizationMember.model';
import { User } from '../../auth/user.model';
import { HrmsEmployee } from '../../hrms/models/hrmsEmployee.model';
import { CrmAccount } from '../../crm/models/crmAccount.model';
import { AccountExpense } from '../../accounts/models/accountExpense.model';
import { PurchaseOrder } from '../../procurement/models/purchaseOrder.model';
import { ApprovalPolicy, ApprovalRequest } from '../../approvals/approval.models';
import { decide } from '../../approvals/approvals.service';
import { DocumentRecord } from '../../documents/models/documentRecord.model';
import { PolicyAcceptance } from '../../documents/policyAcceptance';
import { Asset } from '../models/asset.model';
import { createAsset, deleteAsset, updateAsset } from '../assets.service';
import { returnItems } from '../../hrms/exit.service';
import * as life from './lifecycle.service';

jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let ws = '';
const id: Record<string, string> = {};

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
});

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  const org = await Organization.create({ name: 'Co', slug: 'co', createdBy: new mongoose.Types.ObjectId() });
  ws = String(org._id);
  for (const name of ['jo', 'mia', 'ivan', 'sam']) {
    const u = await User.create({ email: `${name}@example.com`, name, password: 'Passw0rd!x', mustChangePassword: false });
    id[name] = String(u._id);
    await OrganizationMember.create({ organization: org._id, user: u._id, role: 'org_member', status: 'active' });
  }
  const mia = await HrmsEmployee.create({ taskflowOrganizationId: org._id, userId: id.mia, employeeCode: 'E1', name: 'Mia', joinedDate: new Date('2025-01-01') });
  id.joEmp = String((await HrmsEmployee.create({ taskflowOrganizationId: org._id, userId: id.jo, employeeCode: 'E2', name: 'Jo', joinedDate: new Date('2025-01-01'), managerId: mia._id }))._id);
  id.samEmp = String((await HrmsEmployee.create({ taskflowOrganizationId: org._id, userId: id.sam, employeeCode: 'E3', name: 'Sam', joinedDate: new Date('2025-01-01'), managerId: mia._id }))._id);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

const laptop = (tag: string, extra: Record<string, unknown> = {}) => createAsset(ws, { name: `Laptop ${tag}`, assetTag: tag, category: 'laptop', purchaseCost: 1000, currency: 'INR', ...extra });

describe('device lifecycle (AUT-211)', () => {
  it('Jo requests a laptop, the manager and IT approve, IT hands one over, and Jo signs for it with the policy', async () => {
    // The workspace chain: Jo's manager, then Ivan from IT.
    await ApprovalPolicy.create({ taskflowOrganizationId: ws, recordType: 'device_request', enabled: true, steps: [{ name: 'Manager', kind: 'manager', level: 1 }, { name: 'IT', kind: 'users', userIds: [id.ivan] }] });
    const policy = await DocumentRecord.create({ taskflowOrganizationId: ws, title: 'Acceptable use', kind: 'policy', status: 'approved', version: 3, createdBy: id.ivan });
    await life.updateSettings(ws, { acceptableUsePolicyId: String(policy._id) }, id.ivan);

    await expect(life.requestDevice(ws, id.jo, { category: 'laptop' })).rejects.toThrow('why');
    const r = await life.requestDevice(ws, id.jo, { category: 'laptop', reason: 'Joining the app team', urgency: 'high' });
    expect(r).toMatchObject({ number: 'DR-0001', status: 'pending_approval' });

    const req = (await ApprovalRequest.findOne({ recordType: 'device_request', recordId: r._id }))!;
    await decide(ws, String(req._id), { userId: id.mia }, 'approve');
    expect((await life.getRequest(ws, String(r._id))).status).toBe('pending_approval');
    await decide(ws, String(req._id), { userId: id.ivan }, 'approve');
    expect((await life.getRequest(ws, String(r._id))).status).toBe('approved');

    const a = await laptop('LAP-0001');
    const done = await life.fulfilFromStock(ws, String(r._id), { assetId: String(a._id), condition: 'new' }, id.ivan);
    expect(done.status).toBe('fulfilled');
    expect(await Asset.findById(a._id).lean()).toMatchObject({ status: 'assigned', assignedUserId: new mongoose.Types.ObjectId(id.jo) });

    const mine = await life.myHandovers(ws, id.jo);
    expect(mine.policy).toMatchObject({ title: 'Acceptable use', version: 3 });
    const h = String(mine.handovers[0]._id);
    await expect(life.acknowledgeHandover(ws, h, id.jo, { condition: 'new' })).rejects.toThrow('Acceptable use');
    await expect(life.acknowledgeHandover(ws, h, id.jo, { condition: 'new', acceptPolicy: true, policyVersion: 2 })).rejects.toThrow('version 3');
    await expect(life.acknowledgeHandover(ws, h, id.sam, { condition: 'new', acceptPolicy: true, policyVersion: 3 })).rejects.toThrow('not found');
    const signed = await life.acknowledgeHandover(ws, h, id.jo, { condition: 'good', note: 'Small scratch', acceptPolicy: true, policyVersion: 3, photoUrls: ['/api/uploads/x.jpg', 'javascript:alert(1)'] });
    expect(signed).toMatchObject({ conditionOut: 'new', conditionAcknowledged: 'good', policyVersion: 3, photoUrls: ['/api/uploads/x.jpg'] });
    expect(await PolicyAcceptance.countDocuments({ documentId: policy._id, version: 3 })).toBe(1);
    await expect(life.acknowledgeHandover(ws, h, id.jo, { condition: 'good', acceptPolicy: true, policyVersion: 3 })).rejects.toThrow('already signed');

    // Check-in records the condition it came back in.
    await life.checkIn(ws, String(a._id), { condition: 'fair' }, id.ivan);
    const history = await life.assetHistory(ws, String(a._id));
    expect(history.asset.status).toBe('in_stock');
    expect(history.handovers[0]).toMatchObject({ conditionIn: 'fair' });
  });

  it('uses the manager then IT by default, and IT can order when nothing is in stock', async () => {
    const r = await life.requestDevice(ws, id.jo, { category: 'mobile', reason: 'On call' });
    const req = (await ApprovalRequest.findOne({ recordType: 'device_request', recordId: r._id }).lean())!;
    expect(req.source).toBe('built_in');
    expect(req.steps.map((s) => s.name)).toEqual(['Manager', 'IT']);
    await DeviceRequestApprove(String(r._id));
    const vendor = await CrmAccount.create({ taskflowOrganizationId: ws, name: 'Phone shop', type: 'vendor' });
    const ordered = await life.orderForRequest(ws, String(r._id), { vendorAccountId: String(vendor._id), unitPrice: 30000, currency: 'INR' }, id.ivan);
    expect(ordered.status).toBe('ordering');
    expect(await PurchaseOrder.findById((ordered.purchaseOrderId as { _id: unknown })._id).lean()).toMatchObject({ status: 'draft', total: 30000 });
    // Later the phone is in stock and handed over.
    const phone = await createAsset(ws, { name: 'Phone', assetTag: 'MOB-1', category: 'mobile' });
    expect((await life.fulfilFromStock(ws, String(r._id), { assetId: String(phone._id) }, id.ivan)).status).toBe('fulfilled');
  });

  it('tracks a repair with a loaner, and books its cost as an expense', async () => {
    const own = await laptop('LAP-0001');
    const loaner = await laptop('LAP-0002');
    await life.checkOut(ws, String(own._id), { userId: id.jo }, id.ivan);
    await expect(life.startRepair(ws, String(own._id), {}, id.ivan)).rejects.toThrow('vendor');
    await life.startRepair(ws, String(own._id), { vendorName: 'FixIt', ticketRef: 'T-9', expectedReturn: '2027-01-10', loanerAssetId: String(loaner._id) }, id.ivan);
    expect((await Asset.findById(own._id).lean())!.status).toBe('in_repair');
    expect(await Asset.findById(loaner._id).lean()).toMatchObject({ status: 'assigned', assignedUserId: new mongoose.Types.ObjectId(id.jo) });
    const [repair] = await life.listRepairs(ws, { status: 'open' });
    await life.closeRepair(ws, String(repair._id), { cost: 4500, currency: 'INR', outcome: 'Screen replaced' }, id.ivan);
    await expect(life.closeRepair(ws, String(repair._id), { cost: 4500 }, id.ivan)).rejects.toThrow('already closed');
    expect(await Asset.findById(own._id).lean()).toMatchObject({ status: 'assigned' });
    expect((await Asset.findById(loaner._id).lean())!.status).toBe('in_stock');
    const expense = await AccountExpense.findOne({ taskflowOrganizationId: ws }).lean();
    expect(expense).toMatchObject({ amount: 4500, currency: 'INR', category: 'hardware' });
    expect(expense!.description).toContain('LAP-0001');
  });

  it('closes handovers when Sam hands devices back at exit', async () => {
    const a = await laptop('LAP-0001');
    await life.checkOut(ws, String(a._id), { userId: id.sam }, id.ivan);
    await returnItems(ws, id.samEmp, { assetIds: [String(a._id)] }, { id: id.ivan, permissions: [] });
    const history = await life.assetHistory(ws, String(a._id));
    expect(history.asset.status).toBe('in_stock');
    expect(history.handovers[0].returnedAt).toBeTruthy();
  });

  it('disposes of a laptop only with a wipe certificate and a second person, and keeps it for audit', async () => {
    const a = await laptop('LAP-0001');
    await life.checkOut(ws, String(a._id), { userId: id.jo }, id.ivan);
    await expect(life.requestDisposal(ws, String(a._id), { method: 'scrapped' }, id.ivan)).rejects.toThrow('get it back');
    await life.checkIn(ws, String(a._id), { condition: 'not_working' }, id.ivan);
    await expect(life.requestDisposal(ws, String(a._id), { method: 'scrapped' }, id.ivan)).rejects.toThrow('wipe certificate');
    await expect(life.requestDisposal(ws, String(a._id), { method: 'sold', wipeCertificateUrl: '/api/uploads/wipe.pdf' }, id.ivan)).rejects.toThrow('buyer');
    await life.requestDisposal(ws, String(a._id), { method: 'sold', party: 'Reseller', value: 200, wipeCertificateUrl: '/api/uploads/wipe.pdf' }, id.ivan);
    await expect(life.decideDisposal(ws, String(a._id), 'approve', '', id.ivan)).rejects.toThrow('Someone other');
    const done = await life.decideDisposal(ws, String(a._id), 'approve', 'OK', id.mia);
    expect(done.asset).toMatchObject({ status: 'disposed', disposal: { status: 'approved', wipeCertificateUrl: '/api/uploads/wipe.pdf', party: 'Reseller' } });
    await expect(updateAsset(String(a._id), ws, { name: 'x' })).rejects.toThrow('kept for audit');
    await expect(deleteAsset(String(a._id), ws)).rejects.toThrow('kept for audit');
    // A lost mouse needs no certificate.
    const mouse = await createAsset(ws, { name: 'Mouse', category: 'peripheral' });
    await life.requestDisposal(ws, String(mouse._id), { method: 'lost' }, id.ivan);
  });

  it('finds the missing devices in a stock-take by scanned labels', async () => {
    await laptop('LAP-0001', { location: 'Kochi' });
    await laptop('LAP-0002', { location: 'Kochi' });
    await laptop('LAP-0003', { location: 'Kochi' });
    await laptop('LAP-0009', { location: 'Dubai' });
    const st = await life.startStockTake(ws, { name: 'Kochi Q4', location: 'Kochi' }, id.ivan);
    expect(st.expected).toBe(3);
    await life.recordScan(ws, st._id, 'https://app.example.com/assets/tag/LAP-0001', id.ivan);
    const again = await life.recordScan(ws, st._id, 'LAP-0001', id.ivan);
    expect(again.alreadyScanned).toBe(true);
    await life.recordScan(ws, st._id, 'LAP-0009', id.ivan);
    await life.recordScan(ws, st._id, 'NOPE-1', id.ivan);
    const closed = await life.closeStockTake(ws, st._id, id.ivan);
    expect(closed.found.map((a) => a!.assetTag)).toEqual(['LAP-0001']);
    expect(closed.missing.map((a) => a!.assetTag).sort()).toEqual(['LAP-0002', 'LAP-0003']);
    expect(closed.unexpected.map((a) => a!.assetTag)).toEqual(['LAP-0009']);
    expect(closed.unknownTags).toEqual(['NOPE-1']);
    await expect(life.recordScan(ws, st._id, 'LAP-0002', id.ivan)).rejects.toThrow('closed');
  });
});

/** Approve a request through the built-in steps: Mia as manager, then IT. With no one holding the IT right here the step
 * is skipped, so the manager's approval finishes it. */
async function DeviceRequestApprove(requestId: string) {
  const req = (await ApprovalRequest.findOne({ recordType: 'device_request', recordId: requestId }))!;
  await decide(ws, String(req._id), { userId: id.mia }, 'approve');
  expect((await life.getRequest(ws, requestId)).status).toBe('approved');
}
