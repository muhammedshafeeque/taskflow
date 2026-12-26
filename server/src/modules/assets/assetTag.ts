import mongoose from 'mongoose';
import { nextWorkspaceNumber } from '../billing/workspaceNumber';
import { Asset } from './models/asset.model';

/** The next asset tag from the workspace counter (AUT-196), shared by Assets and PO receipts, so a delete never brings a tag back. */
export async function nextAssetTag(orgOid: mongoose.Types.ObjectId): Promise<string> {
  return nextWorkspaceNumber(orgOid, { model: Asset, field: 'assetTag', kind: 'asset_tag', prefix: 'AST-', padding: 4, label: 'asset tag' });
}
