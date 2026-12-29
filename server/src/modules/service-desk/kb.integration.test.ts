/** AUT-283: a help article can be corrected, taken offline and published from a draft. */
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createKbArticle, listKbArticles, updateKbArticle } from './kb.service';

jest.setTimeout(120_000);
let mongo: MongoMemoryServer;
const org = String(new mongoose.Types.ObjectId());
const author = String(new mongoose.Types.ObjectId());

beforeAll(async () => {
  mongo = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongo.getUri());
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('knowledge base articles', () => {
  it('edits an article, takes it offline and publishes a draft', async () => {
    const a = await createKbArticle(org, { title: 'Reset your password', body: 'Use the link we sned you.', published: true }, author);
    const fixed = await updateKbArticle(String(a._id), org, { title: ' Reset your password ', body: 'Use the link we send you.', category: 'Account' });
    expect(fixed).toMatchObject({ title: 'Reset your password', body: 'Use the link we send you.', category: 'Account', published: true });

    expect(await updateKbArticle(String(a._id), org, { published: false })).toMatchObject({ published: false });
    expect((await listKbArticles(org, true)).map((x) => x.title)).not.toContain('Reset your password');

    const draft = await createKbArticle(org, { title: 'Refunds', body: 'Within 14 days.' }, author);
    expect(draft.published).toBe(false);
    expect(await updateKbArticle(String(draft._id), org, { published: true })).toMatchObject({ published: true });
    expect((await listKbArticles(org, true)).map((x) => x.title)).toContain('Refunds');
  });

  it('keeps a title and checks the article is in the workspace', async () => {
    const a = await createKbArticle(org, { title: 'Shipping', body: 'Two days.' }, author);
    await expect(updateKbArticle(String(a._id), org, { title: '  ' })).rejects.toThrow('needs a title');
    await expect(updateKbArticle(String(a._id), String(new mongoose.Types.ObjectId()), { title: 'Other' })).rejects.toThrow('not found');
    await expect(updateKbArticle('not-an-id', org, { title: 'Other' })).rejects.toThrow('not found');
    expect(await updateKbArticle(String(a._id), org, { category: '' })).toMatchObject({ category: 'general' });
    await expect(createKbArticle(org, { title: ' ', body: 'x' }, author)).rejects.toThrow('needs a title');
  });

  it('gives an article titled in another script a slug', async () => {
    const a = await createKbArticle(org, { title: 'فشل الدفع', body: 'نص' }, author);
    const b = await createKbArticle(org, { title: 'പേയ്മെന്റ് പരാജയപ്പെട്ടു', body: 'x' }, author);
    expect(a.slug).toMatch(/^article/);
    expect(b.slug).toMatch(/^article-\d+$/);
  });
});
