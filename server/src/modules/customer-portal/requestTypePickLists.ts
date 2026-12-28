/**
 * AUT-246: customer portal request types are a workspace pick list. Each project still chooses which types its
 * customers may raise (allowedRequestTypes), now from this list. The issue type a request becomes is a property of
 * the type that the admin can change; it falls back to the project's first issue type when the project has none of
 * that name.
 */
import mongoose from 'mongoose';
import { registerPickList, pickListOptions, pickOption } from '../core/pickLists';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
type Oid = mongoose.Types.ObjectId;

export const REQUEST_TYPE_LIST = 'portal.request_type';
export const DEFAULT_REQUEST_TYPES = ['bug', 'feature', 'suggestion', 'concern', 'other'];

/** The customer orgs of a workspace, for counting and moving their requests and project choices. */
const customerOrgsOf = async (orgId: Oid) => mongoose.model('CustomerOrg').find({ taskflowOrganizationId: orgId }).distinct('_id');

registerPickList({
  key: REQUEST_TYPE_LIST,
  module: 'portal-admin',
  label: 'Portal request types',
  description: 'What customers can raise in the portal. Each project chooses which of them its customers see.',
  properties: [{ key: 'issueType', label: 'Becomes issue type', type: 'text', help: "The project's issue type with this name, else its first" }],
  defaults: [
    { key: 'bug', label: 'Bug', props: { issueType: 'Bug' } },
    { key: 'feature', label: 'Feature', props: { issueType: 'Feature' } },
    { key: 'suggestion', label: 'Suggestion', props: { issueType: 'Task' } },
    { key: 'concern', label: 'Concern', props: { issueType: 'Task' } },
    { key: 'other', label: 'Other', system: true, props: { issueType: 'Task' } },
  ],
  manage: [T.CUSTOMER_PORTAL.ORG_MANAGE, T.CORE.COMPANY.UPDATE],
  usage: async (orgId: Oid, key: string) => mongoose.model('CustomerRequest').countDocuments({ customerOrgId: { $in: await customerOrgsOf(orgId) }, type: key }),
  replace: async (orgId: Oid, from: string, to: string) => {
    const orgs = await customerOrgsOf(orgId);
    await mongoose.model('CustomerRequest').updateMany({ customerOrgId: { $in: orgs }, type: from }, { $set: { type: to } });
    for (const m of await mongoose.model('CustomerProjectMapping').find({ customerOrgId: { $in: orgs }, allowedRequestTypes: from })) {
      const list = (m as unknown as { allowedRequestTypes: string[] }).allowedRequestTypes;
      (m as unknown as { allowedRequestTypes: string[] }).allowedRequestTypes = [...new Set(list.map((t) => (t === from ? to : t)))];
      await m.save();
    }
  },
});

/** The workspace's request types that are switched on (what a new project offers by default). */
export async function activeRequestTypes(orgId: unknown): Promise<string[]> {
  return (await pickListOptions(orgId, REQUEST_TYPE_LIST)).filter((o) => o.active).map((o) => o.key);
}

/** The issue type name a request of this type becomes. */
export async function issueTypeFor(orgId: unknown, type: unknown): Promise<string> {
  const v = (await pickOption(orgId, REQUEST_TYPE_LIST, type))?.props?.issueType;
  return typeof v === 'string' && v.trim() ? v.trim() : 'Task';
}

/** A request type that is on (by key or name), else Other: for callers that can't ask again, like the WhatsApp assistant. */
export async function requestTypeOrOther(orgId: unknown, value: unknown): Promise<string> {
  const raw = String(value ?? '').trim().toLowerCase();
  const hit = (await pickListOptions(orgId, REQUEST_TYPE_LIST)).find((o) => o.active && (o.key === raw || o.label.toLowerCase() === raw));
  return hit?.key ?? 'other';
}
