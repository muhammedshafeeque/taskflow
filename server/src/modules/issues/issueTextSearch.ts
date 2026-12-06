import mongoose from 'mongoose';
import { Issue } from './issue.model';
import { Comment } from '../comments/comment.model';
import { getProjectPermissionsForUser } from '../../middleware/requireProjectPermission';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';

/** Longest search text used; anything after it is ignored. */
export const MAX_SEARCH_LENGTH = 200;

/** Who is searching, so comments are only searched where they may read them. */
export interface TextSearchViewer {
  userId: string;
  permissions?: string[];
  organizationId?: string;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Search text as typed: trimmed and cut to MAX_SEARCH_LENGTH. Empty when there is nothing to search for. */
export function normalizeSearchText(text: string | undefined): string {
  return String(text ?? '').trim().slice(0, MAX_SEARCH_LENGTH);
}

/**
 * How the ticket number is matched. A number finds that ticket exactly ("42" finds AUT-42, not AUT-142), and
 * "#42" finds only that ticket. A whole key ("AUT-42") finds that issue. Other text is found anywhere in the key.
 */
function keyMatch(term: string): { key: RegExp; onlyKey: boolean } {
  const number = /^(#)?(\d+)$/.exec(term);
  if (number) return { key: new RegExp(`-${number[2]}$`), onlyKey: Boolean(number[1]) };
  if (/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(term)) return { key: new RegExp(`^${escapeRegex(term)}$`, 'i'), onlyKey: false };
  return { key: new RegExp(escapeRegex(term), 'i'), onlyKey: false };
}

/** Projects (of `projectIds`) where the viewer may read comments. */
async function projectsWithCommentRead(projectIds: string[], viewer: TextSearchViewer): Promise<string[]> {
  const allowed = await Promise.all(
    projectIds.map(async (projectId) => {
      const perms = await getProjectPermissionsForUser(projectId, viewer.userId, viewer.permissions, viewer.organizationId);
      return userHasPermission(perms, PROJECT_PERMISSIONS.ISSUE.COMMENT.READ) ? projectId : null;
    })
  );
  return allowed.filter((id): id is string => id !== null);
}

/**
 * A Mongo clause for issues whose ticket number (see keyMatch), title, description or comments contain `text`,
 * case ignored (AUT-74). Description and comments are stored as HTML, so only their text is matched, never tag names
 * or attributes ("p" doesn't match every paragraph). Comments count only in projects where the viewer may read
 * them, so a search never reveals what a hidden comment says. Returns null when there is nothing to search for.
 *
 * `projectIds` limits the comment lookup to the issues being listed; empty means every project (internal calls).
 */
export async function issueTextSearchClause(
  text: string | undefined,
  projectIds: string[],
  viewer?: TextSearchViewer
): Promise<Record<string, unknown> | null> {
  const term = normalizeSearchText(text);
  if (!term) return null;
  const { key, onlyKey } = keyMatch(term);
  if (onlyKey) return { key };
  const escaped = escapeRegex(term);
  const anywhere = new RegExp(escaped, 'i');
  const inText = new RegExp(`${escaped}(?![^<>]*>)`, 'i');
  const or: Record<string, unknown>[] = [{ key }, { title: anywhere }, { description: inText }];

  const commentProjects = viewer ? await projectsWithCommentRead(projectIds, viewer) : projectIds;
  if (!viewer || commentProjects.length) {
    const commentFilter: Record<string, unknown> = { body: inText };
    if (commentProjects.length) {
      const ids = commentProjects.map((id) => new mongoose.Types.ObjectId(id));
      commentFilter.issue = { $in: await Issue.find({ project: { $in: ids } }).distinct('_id') };
    }
    const issueIds = await Comment.distinct('issue', commentFilter);
    if (issueIds.length) or.push({ _id: { $in: issueIds } });
  }
  return { $or: or };
}
