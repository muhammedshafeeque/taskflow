import mongoose from 'mongoose';

const updateOne = jest.fn().mockReturnValue({ catch: (f: unknown) => Promise.resolve(f) });
jest.mock('./ledger.models', () => ({ PostingIssue: { updateOne: (...a: unknown[]) => { updateOne(...a); return Promise.resolve({}); } } }));

import { missingAccounts, notPosted, tracked } from './postingIssues.service';

const org = String(new mongoose.Types.ObjectId());
const doc = () => ({ sourceType: 'bill', sourceId: 'b1', poster: 'bill', args: ['b1'] });

beforeEach(() => updateOne.mockClear());

describe('posting issues (AUT-164)', () => {
  it('names the accounts to map', () => {
    expect(missingAccounts(['payable'])).toBe('Map the payable account in Accounts settings');
    expect(missingAccounts(['receivable', 'revenue'])).toBe('Map the receivable and revenue accounts in Accounts settings');
  });

  it('records a skipped posting with its reason and returns null', async () => {
    const out = await tracked(org, doc(), async (d) => {
      d.label = 'Bill BILL-1';
      return notPosted('Map the payable account in Accounts settings');
    });
    expect(out).toBeNull();
    const [, update] = updateOne.mock.calls[0];
    expect(update.$set).toMatchObject({ kind: 'skipped', reason: 'Map the payable account in Accounts settings', label: 'Bill BILL-1', poster: 'bill', resolvedAt: null });
  });

  it('records a failure and still throws it', async () => {
    await expect(tracked(org, doc(), async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(updateOne.mock.calls[0][1].$set).toMatchObject({ kind: 'failed', reason: 'boom' });
  });

  it('closes the record when the posting goes through', async () => {
    expect(await tracked(org, doc(), async () => ({ _id: 'je' }))).toEqual({ _id: 'je' });
    const [filter, update] = updateOne.mock.calls[0];
    expect(filter).toMatchObject({ sourceType: 'bill', sourceId: 'b1', resolvedAt: null });
    expect(update.$set.resolvedAt).toBeInstanceOf(Date);
  });
});
