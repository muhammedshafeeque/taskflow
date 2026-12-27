import mongoose from 'mongoose';
import type { NextFunction, Request, Response } from 'express';
import { OrganizationMember } from '../organizations/organizationMember.model';
import { ApiError } from '../../utils/ApiError';

/**
 * True when `userId` is an active member of the workspace. The user list (findAll) shows
 * only these people, so the single-user routes must not reach anyone else (AUT-225).
 */
export async function isUserInWorkspace(userId: string, taskflowOrganizationId?: string | null): Promise<boolean> {
  if (!taskflowOrganizationId || !mongoose.isValidObjectId(taskflowOrganizationId) || !mongoose.isValidObjectId(userId)) {
    return false;
  }
  const member = await OrganizationMember.exists({
    organization: new mongoose.Types.ObjectId(taskflowOrganizationId),
    user: new mongoose.Types.ObjectId(userId),
    status: 'active',
  });
  return Boolean(member);
}

/** Answers 404 for `/:id` when that user is not an active member of the active workspace. */
export async function requireUserInWorkspace(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    if (!(await isUserInWorkspace(String(req.params.id ?? ''), req.activeOrganizationId))) {
      throw new ApiError(404, 'User not found');
    }
    next();
  } catch (err) {
    next(err);
  }
}
