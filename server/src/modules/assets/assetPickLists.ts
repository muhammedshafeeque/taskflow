/**
 * AUT-246: asset categories are a workspace pick list. What a category means to the code is a property of the
 * option, never its name: "has network details" shows the network fields, "holds company data" asks for a data-wipe
 * certificate before disposal. Today's keys stay, so stored assets, imports and depreciation classes keep working.
 */
import mongoose from 'mongoose';
import { registerPickList, pickKeysWhere, pickOption } from '../core/pickLists';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

const T = TASK_FLOW_PERMISSIONS.TASKFLOW;
type Oid = mongoose.Types.ObjectId;
const model = (name: string) => mongoose.model(name);

export const ASSET_CATEGORY_LIST = 'assets.category';

registerPickList({
  key: ASSET_CATEGORY_LIST,
  module: 'assets',
  label: 'Asset categories',
  description: 'What kind of thing an asset is. Purchase order lines, device requests and depreciation classes use the same list.',
  properties: [
    { key: 'networkDetails', label: 'Has network details', type: 'flag', help: 'Shows hostname, IP address and other network fields' },
    { key: 'holdsData', label: 'Holds company data', type: 'flag', help: 'Needs a data-wipe certificate before disposal' },
  ],
  defaults: [
    { key: 'laptop', label: 'Laptop', props: { holdsData: true } },
    { key: 'desktop', label: 'Desktop', props: { holdsData: true } },
    { key: 'mobile', label: 'Mobile', props: { holdsData: true } },
    { key: 'server', label: 'Server', system: true, props: { holdsData: true, networkDetails: true } },
    { key: 'network', label: 'Network', props: { networkDetails: true } },
    { key: 'peripheral', label: 'Peripheral' },
    { key: 'other', label: 'Other', system: true },
  ],
  manage: [T.ASSETS.INVENTORY.MANAGE, T.CORE.COMPANY.UPDATE],
  usage: async (orgId: Oid, key: string) =>
    (await model('Asset').countDocuments({ taskflowOrganizationId: orgId, category: key })) +
    (await model('DeviceRequest').countDocuments({ taskflowOrganizationId: orgId, category: key })) +
    (await model('PurchaseOrder').countDocuments({ taskflowOrganizationId: orgId, 'lines.assetCategory': key })),
  replace: async (orgId: Oid, from: string, to: string) => {
    await model('Asset').updateMany({ taskflowOrganizationId: orgId, category: from }, { $set: { category: to } });
    await model('DeviceRequest').updateMany({ taskflowOrganizationId: orgId, category: from }, { $set: { category: to } });
    await model('PurchaseOrder').updateMany(
      { taskflowOrganizationId: orgId, 'lines.assetCategory': from },
      { $set: { 'lines.$[l].assetCategory': to } },
      { arrayFilters: [{ 'l.assetCategory': from }] }
    );
    // A class keeps its categories as a list; the merged-away one is swapped for the one kept.
    for (const c of await model('AssetClass').find({ taskflowOrganizationId: orgId, categories: from })) {
      const cats = (c as unknown as { categories: string[] }).categories;
      (c as unknown as { categories: string[] }).categories = [...new Set(cats.map((x) => (x === from ? to : x)))];
      await c.save();
    }
  },
});

/** Whether an asset of this category needs a data-wipe certificate before it is disposed of. */
export async function holdsCompanyData(orgId: unknown, category: unknown): Promise<boolean> {
  return (await pickOption(orgId, ASSET_CATEGORY_LIST, category))?.props?.holdsData === true;
}
export const dataBearingCategories = (orgId: unknown) => pickKeysWhere(orgId, ASSET_CATEGORY_LIST, 'holdsData');
