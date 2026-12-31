/**
 * One way to keep a request inside its workspace (AUT-338).
 *
 * Isolation used to depend on each module remembering to filter by `taskflowOrganizationId`; the same slip
 * showed up again and again (AUT-132, AUT-202, AUT-225). New code should go through these helpers:
 * - `scopedFilter(req)` for a query in the active workspace,
 * - `findInWorkspace(Model, id, orgId)` to load one record by id (another workspace's id reads as 404),
 * - `assertIdsInWorkspace(Model, ids, orgId)` for ids sent in a body (another workspace's id is refused with 400).
 */
import mongoose from 'mongoose';
import type { Request } from 'express';
import { ApiError } from '../utils/ApiError';

type Id = string | mongoose.Types.ObjectId;
/** A model whose records carry the workspace field. */
type Scoped = mongoose.Model<any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export const WORKSPACE_FIELD = 'taskflowOrganizationId';

/** The active workspace as an ObjectId, or 400 when the request has none. */
export function workspaceOf(reqOrId: Pick<Request, 'activeOrganizationId'> | string | null | undefined): mongoose.Types.ObjectId {
  const raw = typeof reqOrId === 'string' || reqOrId == null ? reqOrId : reqOrId.activeOrganizationId;
  if (!raw || !mongoose.isValidObjectId(raw)) throw new ApiError(400, 'Active workspace required');
  return new mongoose.Types.ObjectId(String(raw));
}

/** A filter that only matches the active workspace's records, merged with `extra`. */
export function scopedFilter<T extends Record<string, unknown>>(req: Pick<Request, 'activeOrganizationId'> | string, extra?: T): T & { taskflowOrganizationId: mongoose.Types.ObjectId } {
  return { ...(extra ?? ({} as T)), [WORKSPACE_FIELD]: workspaceOf(req) } as T & { taskflowOrganizationId: mongoose.Types.ObjectId };
}

/**
 * One record of this workspace by id. A bad id, a missing one and another workspace's one all answer the
 * same 404, so nobody can tell whether a record exists elsewhere.
 */
export async function findInWorkspace<M extends Scoped>(Model: M, id: unknown, orgId: Id, label = 'Record') {
  if (typeof id !== 'string' && !(id instanceof mongoose.Types.ObjectId)) throw new ApiError(404, `${label} not found`);
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, `${label} not found`);
  const doc = await Model.findOne({ _id: id, [WORKSPACE_FIELD]: workspaceOf(String(orgId)) });
  if (!doc) throw new ApiError(404, `${label} not found`);
  return doc as Awaited<ReturnType<M['hydrate']>>;
}

/**
 * Every id sent in a body belongs to this workspace. Empty values are skipped; an id that is malformed,
 * missing or from another workspace is refused with 400 naming the field.
 */
export async function assertIdsInWorkspace(Model: Scoped, ids: unknown, orgId: Id, label = 'id'): Promise<mongoose.Types.ObjectId[]> {
  const list = (Array.isArray(ids) ? ids : [ids]).filter((v) => v !== undefined && v !== null && v !== '');
  if (!list.length) return [];
  const bad = list.find((v) => !mongoose.isValidObjectId(v));
  if (bad !== undefined) throw new ApiError(400, `${label} is not valid`);
  const oids = [...new Set(list.map(String))].map((v) => new mongoose.Types.ObjectId(v));
  const found = await Model.countDocuments({ _id: { $in: oids }, [WORKSPACE_FIELD]: workspaceOf(String(orgId)) });
  if (found !== oids.length) throw new ApiError(400, `${label} is not in this workspace`);
  return oids;
}

/** Every user id sent in a body is an active member of this workspace (users have no workspace field). */
export async function assertMembersOfWorkspace(ids: unknown, orgId: Id, label = 'Person'): Promise<mongoose.Types.ObjectId[]> {
  const list = (Array.isArray(ids) ? ids : [ids]).filter((v) => v !== undefined && v !== null && v !== '');
  if (!list.length) return [];
  if (list.some((v) => !mongoose.isValidObjectId(v))) throw new ApiError(400, `${label} is not valid`);
  const oids = [...new Set(list.map(String))].map((v) => new mongoose.Types.ObjectId(v));
  const { OrganizationMember } = await import('../modules/organizations/organizationMember.model');
  const found = await OrganizationMember.countDocuments({ organization: workspaceOf(String(orgId)), user: { $in: oids }, status: 'active' });
  if (found !== oids.length) throw new ApiError(400, `${label} is not in this workspace`);
  return oids;
}
