/**
 * AUT-246: purchase order categories are a workspace pick list. What receiving makes is a property of the category
 * ("creates"), not its name: assets, licences, nothing unless a line says, or never (services). Today's keys stay.
 */
import mongoose from 'mongoose';
import { registerPickList, pickOption } from '../core/pickLists';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';
import type { PoCreates } from './procurement.service';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
type Oid = mongoose.Types.ObjectId;

export const PO_CATEGORY_LIST = 'procurement.po_category';

registerPickList({
  key: PO_CATEGORY_LIST,
  module: 'procurement',
  label: 'Purchase order categories',
  description: 'What an order buys. The category decides what receiving its lines creates.',
  properties: [
    {
      key: 'creates',
      label: 'Receiving creates',
      type: 'choice',
      choices: [
        { value: 'asset', label: 'Assets' },
        { value: 'license', label: 'Licences' },
        { value: 'none', label: 'Nothing, unless a line says' },
        { value: 'never', label: 'Never (services)' },
      ],
    },
  ],
  defaults: [
    { key: 'hardware', label: 'Hardware', props: { creates: 'asset' } },
    { key: 'software', label: 'Software', props: { creates: 'license' } },
    { key: 'services', label: 'Services', props: { creates: 'never' } },
    { key: 'subscription', label: 'Subscription', props: { creates: 'license' } },
    { key: 'other', label: 'Other', system: true, props: { creates: 'none' } },
  ],
  manage: [T.PROCUREMENT.SETTINGS.MANAGE, T.CORE.COMPANY.UPDATE],
  usage: (orgId: Oid, key: string) => mongoose.model('PurchaseOrder').countDocuments({ taskflowOrganizationId: orgId, category: key }),
  replace: async (orgId: Oid, from: string, to: string) => {
    await mongoose.model('PurchaseOrder').updateMany({ taskflowOrganizationId: orgId, category: from }, { $set: { category: to } });
  },
});

/** What receiving makes for an order of this category; a category the list doesn't know makes nothing by itself. */
export async function poCreates(orgId: unknown, category: unknown): Promise<PoCreates> {
  const v = (await pickOption(orgId, PO_CATEGORY_LIST, category))?.props?.creates;
  return v === 'asset' || v === 'license' || v === 'never' ? v : 'none';
}
