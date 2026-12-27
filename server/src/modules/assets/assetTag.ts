import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { nextWorkspaceNumber } from '../billing/workspaceNumber';
import { ProcurementSettings } from '../procurement/models/procurementSettings.model';
import { Asset } from './models/asset.model';

export const DEFAULT_ASSET_TAG = { prefix: 'AST-', padding: 4 };

/** The workspace's asset tag format (AUT-203): prefix and number of digits. */
export async function getAssetTagFormat(orgOid: mongoose.Types.ObjectId): Promise<{ prefix: string; padding: number }> {
  const s = await ProcurementSettings.findOne({ taskflowOrganizationId: orgOid }).select('assetTagPrefix assetTagPadding').lean();
  return {
    prefix: typeof s?.assetTagPrefix === 'string' ? s.assetTagPrefix : DEFAULT_ASSET_TAG.prefix,
    padding: typeof s?.assetTagPadding === 'number' ? s.assetTagPadding : DEFAULT_ASSET_TAG.padding,
  };
}

/** Save a new asset tag format. Tags already given never change; new ones continue after the highest under the prefix. */
export async function setAssetTagFormat(orgOid: mongoose.Types.ObjectId, input: { prefix?: unknown; padding?: unknown }) {
  const set: Record<string, unknown> = {};
  if (input.prefix !== undefined) {
    const prefix = String(input.prefix ?? '').trim();
    if (prefix.length > 12 || !/^[A-Za-z0-9/_-]*$/.test(prefix)) throw new ApiError(400, 'Tag prefix is up to 12 letters, digits, / _ or -');
    set.assetTagPrefix = prefix;
  }
  if (input.padding !== undefined) {
    const padding = Number(input.padding);
    if (!Number.isInteger(padding) || padding < 1 || padding > 9) throw new ApiError(400, 'Tag digits must be a whole number from 1 to 9');
    set.assetTagPadding = padding;
  }
  if (Object.keys(set).length) await ProcurementSettings.updateOne({ taskflowOrganizationId: orgOid }, { $set: set }, { upsert: true });
  return getAssetTagFormat(orgOid);
}

/** The next asset tag from the workspace counter (AUT-196, AUT-203), shared by Assets and PO receipts, so a delete never brings a tag back. */
export async function nextAssetTag(orgOid: mongoose.Types.ObjectId): Promise<string> {
  const { prefix, padding } = await getAssetTagFormat(orgOid);
  return nextWorkspaceNumber(orgOid, { model: Asset, field: 'assetTag', kind: 'asset_tag', prefix, padding, label: 'asset tag' });
}
