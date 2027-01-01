import { Request, Response } from 'express';
import { ApiError } from '../../utils/ApiError';
import * as organizationsService from './organizations.service';
import * as authService from '../auth/auth.service';

export async function listOrganizations(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const organizations = await organizationsService.listOrganizationsForUser(userId);
  res.status(200).json({ success: true, data: { organizations } });
}

export async function createOrganization(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const org = await organizationsService.createOrganization(userId, req.body, req.activeOrganizationId);
  res.status(201).json({ success: true, data: { organization: org } });
}

export async function getOrganization(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const detail = await organizationsService.getOrganizationDetail(userId, req.params.id);
  res.status(200).json({ success: true, data: detail });
}

export async function switchOrganization(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  // Stay in the same sign-in session (AUT-76).
  const bearer = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  const result = await authService.switchTaskflowOrganization(userId, req.params.id, authService.sessionIdFromAccessToken(bearer));
  res.status(200).json({ success: true, data: result });
}

export async function listMembers(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const members = await organizationsService.listTfOrgMembers(userId, req.params.id);
  res.status(200).json({ success: true, data: { members } });
}

export async function inviteMember(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  // Adding by email now sends an invitation they accept, with or without an account (AUT-348).
  const { inviteToWorkspace } = await import('./workspaceInvitations');
  const invitation = await inviteToWorkspace(userId, req.params.id, req.body ?? {});
  res.status(201).json({ success: true, data: { invitation } });
}

export async function patchMember(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const { role, roleId } = req.body as { role?: 'org_admin' | 'org_member'; roleId?: string };
  // A workspace role (AUT-347), or the older admin/member switch.
  if (roleId) {
    const { grantActorOf } = await import('../auth/grantGuard');
    const member = await organizationsService.setMemberRole(userId, req.params.id, req.params.userId, roleId, grantActorOf(req));
    res.status(200).json({ success: true, data: { member } });
    return;
  }
  if (!role) throw new ApiError(400, 'Send role or roleId');
  const member = await organizationsService.updateMemberRole(userId, req.params.id, req.params.userId, role);
  res.status(200).json({ success: true, data: { member } });
}

export async function patchOrganization(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const organization = await organizationsService.updateOrganization(userId, req.params.id, req.body);
  res.status(200).json({ success: true, data: { organization } });
}

export async function deleteMember(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  // AUT-374: a new lead for the projects they lead, in the body or the query.
  const newLeadId = String((req.body as { newLeadId?: unknown } | undefined)?.newLeadId ?? req.query.newLeadId ?? '') || undefined;
  const data = await organizationsService.removeOrganizationMember(userId, req.params.id, req.params.userId, { newLeadId });
  res.status(200).json({ success: true, data });
}

export async function listMyInvitations(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  res.status(200).json({ success: true, data: { invitations: await organizationsService.listMyWorkspaceInvitations(userId) } });
}

export async function answerInvitation(req: Request, res: Response): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new ApiError(401, 'Unauthorized');
  const accept = req.path.endsWith('/accept');
  await organizationsService.answerWorkspaceInvitation(userId, req.params.id, accept);
  res.status(200).json({ success: true, data: { accepted: accept } });
}

// ── Export and delete (AUT-345) ─────────────────────────────────────────────

export async function requestExport(req: Request, res: Response): Promise<void> {
  const { requestExport: start } = await import('./workspaceLifecycle');
  res.status(202).json({ success: true, data: await start(String(req.user?.id), req.params.id) });
}

export async function listExports(req: Request, res: Response): Promise<void> {
  const { listExports: list } = await import('./workspaceLifecycle');
  res.status(200).json({ success: true, data: await list(String(req.user?.id), req.params.id) });
}

export async function downloadExport(req: Request, res: Response): Promise<void> {
  const { exportFile } = await import('./workspaceLifecycle');
  const file = await exportFile(String(req.user?.id), req.params.id, req.params.exportId);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${file.name}"`);
  if (file.size) res.setHeader('Content-Length', String(file.size));
  file.stream.pipe(res);
}

export async function requestDelete(req: Request, res: Response): Promise<void> {
  const { requestDelete: ask } = await import('./workspaceLifecycle');
  res.status(200).json({ success: true, data: await ask(String(req.user?.id), req.params.id, req.body ?? {}) });
}

export async function cancelDelete(req: Request, res: Response): Promise<void> {
  const { cancelDelete: cancel } = await import('./workspaceLifecycle');
  await cancel(String(req.user?.id), req.params.id);
  res.status(200).json({ success: true, data: { cancelled: true } });
}

// ── Members (AUT-346) ───────────────────────────────────────────────────────

export async function suspendMember(req: Request, res: Response): Promise<void> {
  const suspended = req.path.endsWith('/suspend');
  await organizationsService.setMemberSuspended(String(req.user?.id), req.params.id, req.params.userId, suspended);
  res.status(200).json({ success: true, data: { suspended } });
}

export async function offerOwnership(req: Request, res: Response): Promise<void> {
  await organizationsService.offerOwnership(String(req.user?.id), req.params.id, String((req.body as { userId?: unknown })?.userId ?? ''));
  res.status(200).json({ success: true, data: { offered: true } });
}

export async function answerOwnership(req: Request, res: Response): Promise<void> {
  const accept = req.path.endsWith('/accept');
  await organizationsService.answerOwnership(String(req.user?.id), req.params.id, accept);
  res.status(200).json({ success: true, data: { accepted: accept } });
}

// ── Email invitations (AUT-348) ─────────────────────────────────────────────

export async function sendInvitation(req: Request, res: Response): Promise<void> {
  const { inviteToWorkspace } = await import('./workspaceInvitations');
  res.status(201).json({ success: true, data: await inviteToWorkspace(String(req.user?.id), req.params.id, req.body ?? {}) });
}

export async function listInvitations(req: Request, res: Response): Promise<void> {
  const { listInvitations: list } = await import('./workspaceInvitations');
  res.json({ success: true, data: await list(String(req.user?.id), req.params.id) });
}

export async function changeInvitation(req: Request, res: Response): Promise<void> {
  const m = await import('./workspaceInvitations');
  if (req.path.endsWith('/resend')) await m.resendInvitation(String(req.user?.id), req.params.id, req.params.invitationId);
  else await m.revokeInvitation(String(req.user?.id), req.params.id, req.params.invitationId);
  res.json({ success: true, data: { done: true } });
}

export async function seats(req: Request, res: Response): Promise<void> {
  res.json({ success: true, data: await organizationsService.seatsOf(String(req.user?.id), req.params.id) });
}

