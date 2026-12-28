/**
 * AUT-246: employment types are a workspace pick list. What a type means to the code is a property: a "training"
 * type (intern by default) makes a move to another type a conversion. Today's keys stay, so stored people, imports,
 * hiring requests and job changes keep working.
 */
import mongoose from 'mongoose';
import { registerPickList, pickKeysWhere } from '../core/pickLists';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
type Oid = mongoose.Types.ObjectId;

export const EMPLOYMENT_TYPE_LIST = 'hrms.employment_type';
const USED_IN = ['HrmsEmployee', 'HrmsHiringRequest', 'HrmsJobOpening'];

registerPickList({
  key: EMPLOYMENT_TYPE_LIST,
  module: 'hrms',
  label: 'Employment types',
  description: 'How someone is employed. Hiring requests, job openings, job changes and the employee import use the same list.',
  properties: [{ key: 'training', label: 'Training role', type: 'flag', help: 'Moving someone off it to another type is a conversion' }],
  defaults: [
    { key: 'full_time', label: 'Full time', system: true },
    { key: 'part_time', label: 'Part time' },
    { key: 'contract', label: 'Contract' },
    { key: 'intern', label: 'Intern', props: { training: true } },
  ],
  manage: [T.HR.POLICY.MANAGE, T.CORE.COMPANY.UPDATE],
  usage: async (orgId: Oid, key: string) => {
    let n = 0;
    for (const m of USED_IN) n += await mongoose.model(m).countDocuments({ taskflowOrganizationId: orgId, employmentType: key });
    return n;
  },
  replace: async (orgId: Oid, from: string, to: string) => {
    for (const m of USED_IN) await mongoose.model(m).updateMany({ taskflowOrganizationId: orgId, employmentType: from }, { $set: { employmentType: to } });
  },
});

/** The employment types that are training roles (intern by default). */
export const trainingTypes = (orgId: unknown) => pickKeysWhere(orgId, EMPLOYMENT_TYPE_LIST, 'training');
