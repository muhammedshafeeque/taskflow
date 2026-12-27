/** AUT-216: the public signing link records a signature only for an explicit "sign". */
import express from 'express';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { publicSigningRoutes } from './publicSigning.routes';
import { errorHandler } from '../../middleware/errorHandler';
import { DocumentRecord } from './models/documentRecord.model';
import { DocumentSignatureRequest } from './models/documentVersion.model';
import { requestSignatures } from './documentSigning.service';
import * as email from '../../services/email.service';

jest.mock('../../services/email.service', () => {
  const fns: Record<string, unknown> = { __esModule: true, tfEmailWrap: (x: string) => x, escapeHtml: (x: string) => x };
  return new Proxy(fns, { get: (t, name: string) => (name in t ? t[name] : (t[name] = jest.fn().mockResolvedValue(undefined))) });
});
jest.setTimeout(120_000);

let mongo: MongoMemoryServer;
let server: Server;
let base = '';

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
  const app = express();
  app.use(express.json());
  app.use('/api/public/sign', publicSigningRoutes);
  app.use(errorHandler);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await mongoose.disconnect();
  await mongo?.stop();
});

async function linkToken(): Promise<string> {
  await mongoose.connection.dropDatabase();
  (email.sendCustomerEmail as unknown as jest.Mock).mockClear();
  const orgId = String(new mongoose.Types.ObjectId());
  const doc = (await DocumentRecord.create({ taskflowOrganizationId: orgId, title: 'NDA', content: 'Terms' } as never)) as unknown as { _id: unknown };
  await requestSignatures(orgId, String(doc._id), { signers: [{ name: 'Ana Roy', email: 'ana@example.com' }] }, { id: String(new mongoose.Types.ObjectId()), name: 'Sam' });
  const html = (email.sendCustomerEmail as unknown as jest.Mock).mock.calls[0][2] as string;
  return /\/sign\/([A-Za-z0-9_-]+)/.exec(html)![1];
}

const post = (token: string, body: unknown) =>
  fetch(`${base}/api/public/sign/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('public signing link (AUT-216)', () => {
  it('refuses anything other than sign or decline and records nothing', async () => {
    const token = await linkToken();
    for (const action of ['declined', 'DECLINE', '', undefined, 'approve']) {
      expect((await post(token, { action, signatureName: 'Ana Roy', reason: 'Wrong terms' })).status).toBe(400);
    }
    const req = await DocumentSignatureRequest.findOne().lean();
    expect([req?.status, req?.signers[0].signedAt ?? null, req?.signers[0].declinedAt ?? null]).toEqual(['pending', null, null]);
  });

  it('still signs on "sign" and declines on "decline"', async () => {
    const signToken = await linkToken();
    expect((await post(signToken, { action: 'sign', signatureName: 'Ana Roy' })).status).toBe(200);
    expect((await DocumentSignatureRequest.findOne().lean())?.status).toBe('completed');
    const declineToken = await linkToken();
    expect((await post(declineToken, { action: 'decline', reason: 'Wrong terms' })).status).toBe(200);
    expect((await DocumentSignatureRequest.findOne().lean())?.status).toBe('declined');
  });
});
