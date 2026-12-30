/**
 * Storing a candidate's CV file and reading its text (AUT-287). See cvFile.ts for the file rules.
 */
import path from 'path';
import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { getStorage } from '../../services/storage';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { saveUpload } from '../uploads/files.service';
import { cvKind, cvMimeType, extractCvText, type CvUpload } from './cvFile';
import { HrmsCandidate } from './models/hrmsPeople.model';
import { assertCandidateJobInReach } from './people.service';
import type { Reach } from './dataScope';

export type StoredCv = {
  cvFile: { key: string; name: string; mimeType: string; size: number; at: Date; by?: mongoose.Types.ObjectId };
  cvFileName: string;
  cvText: string;
};

/** A name safe to show and to send in a download header, keeping the real extension. */
function cleanName(originalName: string, kind: 'pdf' | 'docx'): string {
  const base = path.basename(originalName || '', path.extname(originalName || '')).replace(/[^\p{L}\p{N} ._()-]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
  return `${base || 'CV'}.${kind}`;
}

/** Checks the file, stores it and reads its text. Throws 400 for anything but a real PDF or .docx. */
export async function storeCv(file: CvUpload, by?: string): Promise<StoredCv> {
  const kind = cvKind(file);
  const name = cleanName(file.originalName, kind);
  const saved = await saveUpload({ buffer: file.buffer, originalName: name, mimeType: cvMimeType(kind) });
  const cvText = await extractCvText(file.buffer, kind);
  return {
    cvFile: { key: saved.key, name, mimeType: saved.mimeType, size: saved.size, at: new Date(), ...(by && mongoose.Types.ObjectId.isValid(by) ? { by: new mongoose.Types.ObjectId(by) } : {}) },
    cvFileName: name,
    cvText,
  };
}

/** Removes a stored file that is no longer used. Never fails the request. */
export async function discardStoredCv(key: string | undefined) {
  if (key) await getStorage().remove(key).catch(() => undefined);
}

async function candidateInReach(ws: string | null | undefined, candidateId: string, reach: Reach, select: string) {
  if (!mongoose.Types.ObjectId.isValid(candidateId)) throw new ApiError(404, 'Candidate not found');
  const c = await HrmsCandidate.findOne({ _id: candidateId, taskflowOrganizationId: toOrgOid(requireWorkspaceId(ws)) }).select(`jobId ${select}`).lean();
  if (!c) throw new ApiError(404, 'Candidate not found');
  await assertCandidateJobInReach(reach, c.jobId);
  return c;
}

/**
 * A recruiter attaches a CV file. Its text replaces the CV text when some could be read; when none could (a scanned
 * PDF), the text already there stays and the recruiter is told to paste it.
 */
export async function attachCv(ws: string | null | undefined, candidateId: string, file: CvUpload | undefined, userId: string, reach: Reach) {
  if (!file) throw new ApiError(400, 'Choose a CV file to attach');
  const before = await candidateInReach(ws, candidateId, reach, '+cvFile +cvText');
  const stored = await storeCv(file, userId);
  const textRead = Boolean(stored.cvText);
  await HrmsCandidate.updateOne(
    { _id: before._id },
    { $set: { cvFile: stored.cvFile, cvFileName: stored.cvFileName, ...(textRead ? { cvText: stored.cvText } : {}) } }
  );
  await discardStoredCv(before.cvFile?.key ?? undefined);
  return { cvFileName: stored.cvFileName, cvText: textRead ? stored.cvText : (before.cvText ?? ''), textRead };
}

/** The stored file, for a recruiter who can see the candidate. */
export async function cvFileFor(ws: string | null | undefined, candidateId: string, reach: Reach) {
  const c = await candidateInReach(ws, candidateId, reach, '+cvFile');
  if (!c.cvFile?.key) throw new ApiError(404, 'This candidate has no CV file');
  return { key: c.cvFile.key, name: c.cvFile.name || 'CV' };
}
