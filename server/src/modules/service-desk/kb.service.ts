import mongoose from 'mongoose';
import { KbArticle } from './models/kbArticle.model';
import { ApiError } from '../../utils/ApiError';
import { escapeRegex } from '../../utils/safeUrl';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';

function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
}

export async function listKbArticles(workspaceId: string | null | undefined, publishedOnly = false) {
  const orgId = requireWorkspaceId(workspaceId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: toOrgOid(orgId) };
  if (publishedOnly) filter.published = true;
  return KbArticle.find(filter).sort({ title: 1 }).lean();
}

export async function createKbArticle(
  workspaceId: string | null | undefined,
  input: Record<string, unknown>,
  authorId: string
) {
  const orgId = requireWorkspaceId(workspaceId);
  const title = String(input.title ?? '').trim();
  if (!title) throw new ApiError(400, 'An article needs a title');
  // A title in another script has no a-z letters for the slug (AUT-283).
  let slug = (input.slug ? slugify(String(input.slug)) : slugify(title)) || 'article';
  const exists = await KbArticle.findOne({ taskflowOrganizationId: toOrgOid(orgId), slug });
  if (exists) slug = `${slug}-${Date.now()}`;
  const doc = await KbArticle.create({
    taskflowOrganizationId: toOrgOid(orgId),
    title,
    slug,
    category: input.category ?? 'general',
    body: String(input.body ?? ''),
    published: Boolean(input.published),
    authorId,
  });
  return doc.toObject();
}

export async function updateKbArticle(id: string, workspaceId: string | null | undefined, input: Record<string, unknown>) {
  const orgId = requireWorkspaceId(workspaceId);
  const { pickUpdateFields } = await import('../../utils/pickUpdateFields');
  const $set = pickUpdateFields(input, [
    'title',
    'slug',
    'category',
    'body',
    'published',
    'tags',
    'summary',
  ]);
  // An article keeps a title, and published is on or off (AUT-283).
  if ('title' in $set) {
    $set.title = String($set.title ?? '').trim();
    if (!$set.title) throw new ApiError(400, 'An article needs a title');
  }
  if ('category' in $set) $set.category = String($set.category ?? '').trim() || 'general';
  if ('published' in $set) $set.published = $set.published === true || $set.published === 'true';
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, 'Article not found');
  const updated = await KbArticle.findOneAndUpdate(
    { _id: id, taskflowOrganizationId: toOrgOid(orgId) },
    { $set },
    { new: true }
  ).lean();
  if (!updated) throw new ApiError(404, 'Article not found');
  return updated;
}

export async function searchKbArticles(workspaceId: string | null | undefined, q: string) {
  const orgId = requireWorkspaceId(workspaceId);
  const term = escapeRegex(q.trim());
  if (!term) return listKbArticles(orgId, true);
  return KbArticle.find({
    taskflowOrganizationId: toOrgOid(orgId),
    published: true,
    $or: [
      { title: { $regex: term, $options: 'i' } },
      { body: { $regex: term, $options: 'i' } },
    ],
  })
    .sort({ title: 1 })
    .limit(20)
    .lean();
}
