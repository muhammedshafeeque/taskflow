import { Request, Response } from 'express';
import type { AuthPayload } from '../../types/express';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/ApiError';
import * as auditLogService from './auditLog.service';
import { userHasPermission } from '../../shared/constants/legacyPermissionMap';
import { TASK_FLOW_PERMISSIONS } from '../../shared/constants/permissions';

export async function listAuditLogs(req: Request & { user?: AuthPayload; activeOrganizationId?: string }, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const perms = req.user?.permissions ?? [];
  if (
    req.user?.role !== 'admin' &&
    !userHasPermission(perms, TASK_FLOW_PERMISSIONS.TASKFLOW.PLATFORM.AUDIT.READ)
  ) {
    throw new ApiError(403, 'Insufficient permissions');
  }

  const page = Math.max(1, parseInt(String(req.query.page), 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(String(req.query.limit), 10) || 20));
  const user = req.query.user as string | undefined;
  const action = req.query.action as string | undefined;
  const resourceType = req.query.resourceType as string | undefined;
  const projectId = req.query.projectId as string | undefined;
  // Server-level entries are for platform admins only (AUT-350).
  const platform = req.query.scope === 'platform';
  if (platform && req.user?.role !== 'admin') throw new ApiError(403, 'Server-level entries are for platform administrators');

  const result = await auditLogService.findAll(
    { user, action, resourceType, projectId, viewerId: userId, platform },
    { page, limit },
    req.activeOrganizationId
  );
  res.status(200).json({ success: true, data: result });
}

const csvCell = (v: unknown) => {
  const t = v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  // Keep a spreadsheet from running a cell as a formula.
  const safe = /^[=+\-@\t\r]/.test(t) ? `'${t}` : t;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** The same entries as the list, as CSV, with the workspace on each row (AUT-350). At most 10,000 rows. */
export async function exportAuditLogs(req: Request & { user?: AuthPayload; activeOrganizationId?: string }, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const platform = req.query.scope === 'platform';
  if (platform && req.user?.role !== 'admin') throw new ApiError(403, 'Server-level entries are for platform administrators');
  const rows: unknown[] = [];
  for (let page = 1; page <= 200 && rows.length < 10_000; page++) {
    const r = await auditLogService.findAll(
      { user: req.query.user as string | undefined, action: req.query.action as string | undefined, resourceType: req.query.resourceType as string | undefined, projectId: req.query.projectId as string | undefined, viewerId: userId, platform },
      { page, limit: 50 },
      req.activeOrganizationId
    );
    rows.push(...r.data);
    if (page >= r.totalPages) break;
  }
  const { Organization } = await import('../organizations/organization.model');
  const wsIds = [...new Set(rows.map((r) => String((r as { taskflowOrganizationId?: unknown }).taskflowOrganizationId ?? '')).filter(Boolean))];
  const names = new Map((await Organization.find({ _id: { $in: wsIds } }).select('name').lean()).map((o) => [String(o._id), o.name]));
  const head = ['time', 'workspace', 'workspace_id', 'actor', 'actor_email', 'action', 'resource_type', 'resource_id', 'project', 'ip', 'details'];
  const lines = [head.join(',')];
  for (const raw of rows) {
    const r = raw as { createdAt?: Date; taskflowOrganizationId?: unknown; user?: { name?: string; email?: string } | null; actorLabel?: string; action: string; resourceType: string; resourceId?: string; projectId?: { key?: string } | null; ip?: string; meta?: unknown };
    const ws = r.taskflowOrganizationId ? String(r.taskflowOrganizationId) : '';
    lines.push([r.createdAt ? new Date(r.createdAt).toISOString() : '', ws ? names.get(ws) ?? '' : 'server', ws, r.user?.name ?? r.actorLabel ?? '', r.user?.email ?? '', r.action, r.resourceType, r.resourceId ?? '', r.projectId?.key ?? '', r.ip ?? '', r.meta ?? ''].map(csvCell).join(','));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="audit-log-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(lines.join('\n'));
}

