/** The workspace rule that a draft contract becomes active only once signed (AUT-137). */
import mongoose from 'mongoose';
import { ApiError } from '../../../utils/ApiError';
import { CrmContractSettings } from '../models/crmContractSettings.model';
import { PRODUCT_NAME } from '../../../config/brand';

/** True when the contract is fully signed in Atrium, or a copy signed outside Atrium was uploaded with a reason. */
export function isSigned(c: { signing?: { status?: string } | null }): boolean {
  return c.signing?.status === 'signed';
}

/** 400 when the workspace needs a signed agreement and this contract has none (called before draft → active). */
export async function assertSignedIfRequired(orgOid: mongoose.Types.ObjectId, c: { signing?: { status?: string } | null }): Promise<void> {
  if (isSigned(c)) return;
  const settings = await CrmContractSettings.findOne({ taskflowOrganizationId: orgOid }).select('requireSignatureToActivate').lean();
  if (settings?.requireSignatureToActivate) {
    throw new ApiError(400, `This workspace needs a signed agreement before a contract becomes active. Send it for signature, or upload the copy signed outside ${PRODUCT_NAME} with the reason`);
  }
}
