import { CustomerProjectMapping } from './customerProjectMapping.model';
import { checkPickValues, pickListOptions } from '../../core/pickLists';
import { REQUEST_TYPE_LIST, activeRequestTypes } from '../requestTypePickLists';
import { CustomerOrg } from '../customer-org/customerOrg.model';

import { ApiError } from '../../../utils/ApiError';
import { assertCustomerOrgInTaskflowWorkspace } from '../customer-org/customerOrg.service';
import { Project } from '../../projects/project.model';

/** The workspace a customer organisation belongs to. */
const workspaceOf = async (customerOrgId: string) =>
  ((await CustomerOrg.findById(customerOrgId).select('taskflowOrganizationId').lean()) as { taskflowOrganizationId?: unknown } | null)?.taskflowOrganizationId;

export async function listMappings(orgId: string, taskflowOrganizationId?: string): Promise<unknown[]> {
  if (taskflowOrganizationId) {
    await assertCustomerOrgInTaskflowWorkspace(orgId, taskflowOrganizationId);
  }
  const rows = await CustomerProjectMapping.find({ customerOrgId: orgId })
    .populate('projectId', 'name key description')
    .populate('mappedBy', 'name email')
    .sort({ createdAt: -1 })
    .lean();
  // Each project's request types with the workspace's names (AUT-246), so the portal shows the workspace's own words.
  // No choice made means every type that is on.
  const options = await pickListOptions(await workspaceOf(orgId), REQUEST_TYPE_LIST);
  return rows.map((m) => {
    const allowed = (m as { allowedRequestTypes?: string[] }).allowedRequestTypes ?? [];
    const keys = allowed.length ? allowed : options.filter((o) => o.active).map((o) => o.key);
    return { ...m, requestTypes: keys.map((key) => ({ key, label: options.find((o) => o.key === key)?.label ?? key })) };
  });
}

export async function addMapping(
  orgId: string,
  projectId: string,
  mappedBy: string,
  allowedRequestTypes?: string[],
  taskflowOrganizationId?: string
): Promise<unknown> {
  if (taskflowOrganizationId) {
    await assertCustomerOrgInTaskflowWorkspace(orgId, taskflowOrganizationId);
    const project = await Project.findById(projectId).select('taskflowOrganizationId').lean();
    const pOrg = (project as { taskflowOrganizationId?: unknown } | null)?.taskflowOrganizationId;
    if (!project || !pOrg || String(pOrg) !== taskflowOrganizationId) {
      throw new ApiError(400, 'Project must belong to the same workspace as this customer organisation');
    }
  }
  const existing = await CustomerProjectMapping.findOne({
    customerOrgId: orgId,
    projectId,
  }).lean();

  if (existing) throw new ApiError(409, 'This project is already mapped to the organisation');

  // From the workspace's request types (AUT-246); none chosen means every type that is on.
  const workspace = await workspaceOf(orgId);
  const allowed = allowedRequestTypes?.length ? await checkPickValues(workspace, REQUEST_TYPE_LIST, allowedRequestTypes) : await activeRequestTypes(workspace);
  const mapping = await CustomerProjectMapping.create({
    customerOrgId: orgId,
    projectId,
    mappedBy,
    allowedRequestTypes: allowed,
    status: 'active',
  });

  const populated = await CustomerProjectMapping.findById(mapping._id)
    .populate('projectId', 'name key description')
    .populate('mappedBy', 'name email')
    .lean();

  return populated;
}

export async function removeMapping(
  orgId: string,
  projectId: string,
  taskflowOrganizationId?: string
): Promise<void> {
  if (taskflowOrganizationId) {
    await assertCustomerOrgInTaskflowWorkspace(orgId, taskflowOrganizationId);
  }
  const mapping = await CustomerProjectMapping.findOne({
    customerOrgId: orgId,
    projectId,
  }).lean();

  if (!mapping) throw new ApiError(404, 'Mapping not found');
  await CustomerProjectMapping.findByIdAndDelete(mapping._id);
}

export async function updateMapping(
  orgId: string,
  projectId: string,
  input: { allowedRequestTypes?: string[]; status?: 'active' | 'inactive' },
  taskflowOrganizationId?: string
): Promise<unknown> {
  if (taskflowOrganizationId) {
    await assertCustomerOrgInTaskflowWorkspace(orgId, taskflowOrganizationId);
  }
  const mapping = await CustomerProjectMapping.findOne({
    customerOrgId: orgId,
    projectId,
  }).lean();

  if (!mapping) throw new ApiError(404, 'Mapping not found');

  const update: Record<string, unknown> = {};
  if (input.allowedRequestTypes !== undefined) {
    // A project keeps a type that was switched off since (AUT-246).
    update.allowedRequestTypes = await checkPickValues(await workspaceOf(orgId), REQUEST_TYPE_LIST, input.allowedRequestTypes, (mapping as { allowedRequestTypes?: string[] }).allowedRequestTypes ?? []);
  }
  if (input.status !== undefined) update.status = input.status;

  const updated = await CustomerProjectMapping.findByIdAndUpdate(
    mapping._id,
    { $set: update },
    { new: true }
  )
    .populate('projectId', 'name key description')
    .populate('mappedBy', 'name email')
    .lean();

  if (!updated) throw new ApiError(404, 'Mapping not found');
  return updated;
}
