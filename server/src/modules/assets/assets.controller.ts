import { Request, Response } from 'express';
import type { AuthPayload } from '../../types/express';
import { ApiError } from '../../utils/ApiError';
import * as assets from './assets.service';
import { getAssetTagFormat, setAssetTagFormat } from './assetTag';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { logAudit } from '../auditLogs/logAudit';

function ws(req: Request & { activeOrganizationId?: string }) {
  return req.activeOrganizationId;
}
function uid(req: Request & { user?: AuthPayload }) {
  const id = req.user?.id;
  if (!id) throw new ApiError(401, 'Unauthorized');
  return id;
}

export async function getDashboard(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await assets.getAssetsDashboard(ws(req)) });
}

export async function listOwnerTeams(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await assets.listOwnerTeams(ws(req)) });
}

export async function listAssets(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await assets.listAssets(ws(req), req.query as Record<string, string>) });
}
export async function createAsset(req: Request & { user?: AuthPayload }, res: Response) {
  res.status(201).json({ success: true, data: await assets.createAsset(ws(req), req.body ?? {}, uid(req)) });
}
export async function getAsset(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await assets.getAsset(req.params.id, ws(req)) });
}
export async function updateAsset(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await assets.updateAsset(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}
export async function checkOutAsset(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await assets.checkOutAsset(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}
export async function checkInAsset(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await assets.checkInAsset(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}
export async function retireAsset(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await assets.retireAsset(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}
export async function restoreAsset(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await assets.restoreAsset(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}
export async function deleteAsset(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await assets.deleteAsset(req.params.id, ws(req), uid(req)) });
}
export async function personAssetHistory(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await assets.assetHistoryForUser(ws(req), req.params.userId) });
}
export async function getSettings(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await getAssetTagFormat(toOrgOid(requireWorkspaceId(ws(req)))) });
}
export async function updateSettings(req: Request & { user?: AuthPayload }, res: Response) {
  const userId = uid(req);
  const data = await setAssetTagFormat(toOrgOid(requireWorkspaceId(ws(req))), { prefix: req.body?.assetTagPrefix, padding: req.body?.assetTagPadding });
  logAudit({ userId, action: 'assets.settings.updated', resourceType: 'asset_settings', meta: data });
  res.json({ success: true, data });
}

export async function listLicenses(req: Request & { user?: AuthPayload }, res: Response) {
  uid(req);
  res.json({ success: true, data: await assets.listLicenses(ws(req), req.query as Record<string, string>) });
}
export async function createLicense(req: Request & { user?: AuthPayload }, res: Response) {
  res.status(201).json({ success: true, data: await assets.createLicense(ws(req), req.body ?? {}, uid(req)) });
}
export async function updateLicense(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await assets.updateLicense(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}
export async function assignSeat(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await assets.assignSeat(req.params.id, ws(req), req.body ?? {}, uid(req)) });
}
export async function releaseSeat(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await assets.releaseSeat(req.params.id, ws(req), req.params.userId, req.body ?? {}, uid(req)) });
}
export async function deleteLicense(req: Request & { user?: AuthPayload }, res: Response) {
  res.json({ success: true, data: await assets.deleteLicense(req.params.id, ws(req), uid(req)) });
}
