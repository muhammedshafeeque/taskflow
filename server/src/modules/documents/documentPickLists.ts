/**
 * AUT-246: document kinds are a workspace pick list. Policies (assigned for acceptance) and templates carry meaning
 * in the code, so they stay on. Which kinds count as commercial (their value, waiting for a signature) is a property.
 */
import mongoose from 'mongoose';
import { registerPickList, pickKeysWhere } from '../core/pickLists';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
type Oid = mongoose.Types.ObjectId;

export const DOCUMENT_KIND_LIST = 'documents.kind';

registerPickList({
  key: DOCUMENT_KIND_LIST,
  module: 'documents',
  label: 'Document kinds',
  description: 'What a document is. Policies can be assigned for acceptance, and templates are copied into new documents.',
  properties: [{ key: 'commercial', label: 'Commercial', type: 'flag', help: 'Counts in proposal value and waits for a signature once sent' }],
  defaults: [
    { key: 'proposal', label: 'Proposal', props: { commercial: true } },
    { key: 'sow', label: 'SOW', props: { commercial: true } },
    { key: 'policy', label: 'Policy', system: true },
    { key: 'template', label: 'Template', system: true },
  ],
  manage: [T.DOCUMENTS.TEMPLATE.MANAGE, T.CORE.COMPANY.UPDATE],
  usage: (orgId: Oid, key: string) => mongoose.model('DocumentRecord').countDocuments({ taskflowOrganizationId: orgId, kind: key }),
  replace: async (orgId: Oid, from: string, to: string) => {
    await mongoose.model('DocumentRecord').updateMany({ taskflowOrganizationId: orgId, kind: from }, { $set: { kind: to } });
  },
});

export const commercialKinds = (orgId: unknown) => pickKeysWhere(orgId, DOCUMENT_KIND_LIST, 'commercial');
