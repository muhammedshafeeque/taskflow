import { notifyIssuePeople } from '../notifications/domainNotify';
import mongoose from 'mongoose';
import { Attachment } from './attachment.model';
import { Issue } from '../issues/issue.model';
import { ProjectMember } from '../projects/projectMember.model';
import { ApiError } from '../../utils/ApiError';
import { ATTACHMENT_KEEP_DAYS, restorableSince } from './attachmentCleanup';

async function ensureUserCanAccessIssue(userId: string, issueId: string): Promise<void> {
  const issue = await Issue.findById(issueId).select('project').lean();
  if (!issue) throw new ApiError(404, 'Issue not found');
  const userObjectId = new mongoose.Types.ObjectId(userId);
  const member = await ProjectMember.findOne({
    project: issue.project,
    user: userObjectId,
  }).lean();
  if (!member) throw new ApiError(403, 'Access denied to this issue');
}

export async function findByIssue(issueId: string, userId: string): Promise<unknown[]> {
  await ensureUserCanAccessIssue(userId, issueId);
  const list = await Attachment.find({ issue: issueId, deletedAt: null })
    .populate('uploadedBy', 'name')
    .sort({ createdAt: -1 })
    .lean();
  return list;
}

export async function create(
  issueId: string,
  userId: string,
  data: { url: string; originalName: string; mimeType: string; size: number }
): Promise<unknown> {
  await ensureUserCanAccessIssue(userId, issueId);
  const doc = await Attachment.create({
    issue: issueId,
    url: data.url,
    originalName: data.originalName,
    mimeType: data.mimeType,
    size: data.size,
    uploadedBy: userId,
  });
  notifyIssuePeople(issueId, 'task_attachment_added', { title: 'Attachment added', body: data.originalName }, userId);
  const populated = await Attachment.findById(doc._id)
    .populate('uploadedBy', 'name')
    .lean();
  return populated ?? doc.toObject();
}

export async function createFromAdoSync(
  issueId: string,
  userId: string,
  data: {
    url: string;
    originalName: string;
    mimeType: string;
    size: number;
    adoAttachmentId: string;
  }
): Promise<boolean> {
  const existing = await Attachment.findOne({
    issue: issueId,
    adoAttachmentId: data.adoAttachmentId,
  }).lean();
  if (existing) return false;

  await Attachment.create({
    issue: issueId,
    url: data.url,
    originalName: data.originalName,
    mimeType: data.mimeType,
    size: data.size,
    uploadedBy: userId,
    adoAttachmentId: data.adoAttachmentId,
  });
  return true;
}

/** Attachments this person deleted from the issue that can still be restored (AUT-289). */
export async function findDeletedByIssue(issueId: string, userId: string): Promise<unknown[]> {
  await ensureUserCanAccessIssue(userId, issueId);
  const list = await Attachment.find({ issue: issueId, uploadedBy: userId, deletedAt: { $type: 'date', $gt: restorableSince() } })
    .populate('uploadedBy', 'name')
    .sort({ deletedAt: -1 })
    .lean();
  return list.map((a) => ({ ...a, restoreUntil: new Date((a.deletedAt as Date).getTime() + ATTACHMENT_KEEP_DAYS * 86_400_000) }));
}

/** Soft delete (AUT-289): the attachment leaves the issue now; its file is removed after 30 days unless it is restored. */
export async function remove(
  attachmentId: string,
  issueId: string,
  userId: string
): Promise<boolean> {
  await ensureUserCanAccessIssue(userId, issueId);
  if (!mongoose.isValidObjectId(attachmentId)) return false;
  const attachment = await Attachment.findOne({ _id: attachmentId, issue: issueId, deletedAt: null }).lean();
  if (!attachment) return false;
  const userObjectId = new mongoose.Types.ObjectId(userId);
  if (String(attachment.uploadedBy) !== String(userObjectId)) {
    throw new ApiError(403, 'Only the uploader can delete this attachment');
  }
  const result = await Attachment.updateOne({ _id: attachmentId, issue: issueId, deletedAt: null }, { $set: { deletedAt: new Date(), deletedBy: userObjectId } });
  return result.modifiedCount > 0;
}

/** Puts a deleted attachment back on the issue, within 30 days of the delete (AUT-289). */
export async function restore(attachmentId: string, issueId: string, userId: string): Promise<unknown> {
  await ensureUserCanAccessIssue(userId, issueId);
  if (!mongoose.isValidObjectId(attachmentId)) throw new ApiError(404, 'Attachment not found');
  const attachment = await Attachment.findOne({ _id: attachmentId, issue: issueId, deletedAt: { $type: 'date' } }).lean();
  if (!attachment) throw new ApiError(404, 'Attachment not found');
  if (String(attachment.uploadedBy) !== String(userId)) throw new ApiError(403, 'Only the uploader can restore this attachment');
  if ((attachment.deletedAt as Date) <= restorableSince()) throw new ApiError(410, `This attachment was deleted more than ${ATTACHMENT_KEEP_DAYS} days ago and can no longer be restored`);
  await Attachment.updateOne({ _id: attachmentId }, { $set: { deletedAt: null, deletedBy: null } });
  return Attachment.findById(attachmentId).populate('uploadedBy', 'name').lean();
}
