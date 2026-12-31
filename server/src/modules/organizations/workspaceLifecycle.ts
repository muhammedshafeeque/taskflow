/**
 * Export a workspace's data, and delete a workspace after a 30-day grace period (AUT-345).
 *
 * Both walk the model inventory (AUT-338): every model with the workspace field, then every model whose required
 * parent belongs to the workspace, so a new model is covered without anyone remembering to add it here.
 */
import path from 'path';
import mongoose from 'mongoose';
import { Organization } from './organization.model';
import { OrganizationMember } from './organizationMember.model';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { loadAllModels, workspaceInventory, type ModelScope } from '../../shared/modelInventory';
import { zipFiles } from '../../utils/simpleZip';
import { getStorage, readStoredObject, removeStoredObject } from '../../services/storage';
import { forgetWorkspaceStatus } from './workspaceStatus';

export const DELETE_GRACE_DAYS = 30;
/** Models the export leaves out: secrets and sign-in machinery. They are still deleted with the workspace. */
const NOT_EXPORTED = new Set(['ApiToken', 'WorkspaceExport', 'SsoConnection', 'ScimToken', 'MailAccount', 'SupportMailbox']);
/** Most bytes of uploads put in one export; past this the archive lists the rest by name. */
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

// ── Export records ──────────────────────────────────────────────────────────

export interface IWorkspaceExport {
  taskflowOrganizationId: mongoose.Types.ObjectId;
  requestedBy: mongoose.Types.ObjectId;
  status: 'pending' | 'ready' | 'failed';
  storageKey?: string;
  size?: number;
  records?: number;
  error?: string;
  finishedAt?: Date;
  createdAt: Date;
}
const exportSchema = new mongoose.Schema<IWorkspaceExport>(
  {
    taskflowOrganizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    status: { type: String, enum: ['pending', 'ready', 'failed'], default: 'pending' },
    storageKey: String,
    size: Number,
    records: Number,
    error: String,
    finishedAt: Date,
  },
  { timestamps: true }
);
export const WorkspaceExport = mongoose.models.WorkspaceExport as mongoose.Model<IWorkspaceExport> ?? mongoose.model<IWorkspaceExport>('WorkspaceExport', exportSchema);

// ── Who may ─────────────────────────────────────────────────────────────────

/** The owner is the person who created the workspace. */
export async function assertWorkspaceOwner(userId: string, orgId: string) {
  if (!mongoose.isValidObjectId(orgId)) throw new ApiError(404, 'Workspace not found');
  const org = await Organization.findById(orgId);
  if (!org) throw new ApiError(404, 'Workspace not found');
  if (String(org.createdBy) !== String(userId)) throw new ApiError(403, 'Only the workspace owner can do this');
  return org;
}

// ── Walking a workspace's records ───────────────────────────────────────────

let inventory: ModelScope[] | null = null;
function scopedModels(): ModelScope[] {
  if (!inventory) {
    loadAllModels(path.resolve(__dirname, '..', '..'));
    inventory = workspaceInventory().filter((m) => m.scope !== 'none');
  }
  return inventory;
}

/** Each scoped model's records of this workspace, parents before children. `fields` narrows what is read. */
async function collect(orgId: string, fields?: string): Promise<Map<string, Array<Record<string, unknown>>>> {
  const org = new mongoose.Types.ObjectId(orgId);
  const found = new Map<string, Array<Record<string, unknown>>>();
  const models = scopedModels();
  for (const m of models.filter((x) => x.scope === 'workspace')) {
    const q = mongoose.model(m.model).find({ [m.path!]: org });
    found.set(m.model, (await (fields ? q.select(fields) : q).lean()) as Array<Record<string, unknown>>);
  }
  // Children follow their parents, in as many passes as the chain is long.
  let pending = models.filter((x) => x.scope === 'parent');
  for (let pass = 0; pending.length && pass < 10; pass++) {
    const later: ModelScope[] = [];
    for (const m of pending) {
      const parents = found.get(m.parent!);
      if (!parents) { later.push(m); continue; }
      const ids = parents.map((d) => d._id);
      const q = mongoose.model(m.model).find({ [m.path!]: { $in: ids } });
      found.set(m.model, ids.length ? ((await (fields ? q.select(fields) : q).lean()) as Array<Record<string, unknown>>) : []);
    }
    pending = later;
  }
  return found;
}

const UPLOAD_REF = /\/api\/uploads\/([A-Za-z0-9._%\-/]+)/g;
function uploadKeys(records: Map<string, Array<Record<string, unknown>>>): string[] {
  const keys = new Set<string>();
  for (const docs of records.values()) {
    for (const m of JSON.stringify(docs).matchAll(UPLOAD_REF)) keys.add(decodeURIComponent(m[1]));
  }
  return [...keys];
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const c of stream) parts.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
  return Buffer.concat(parts);
}

// ── Export ──────────────────────────────────────────────────────────────────

export async function requestExport(userId: string, orgId: string, run: (id: string) => void = (id) => setImmediate(() => void runExport(id))) {
  await assertWorkspaceOwner(userId, orgId);
  const open = await WorkspaceExport.exists({ taskflowOrganizationId: orgId, status: 'pending' });
  if (open) throw new ApiError(409, 'An export of this workspace is already being made');
  const job = await WorkspaceExport.create({ taskflowOrganizationId: orgId, requestedBy: userId });
  logAudit({ userId, action: 'organization.export_requested', resourceType: 'organization', resourceId: orgId, meta: { workspaceId: orgId, exportId: String(job._id) } });
  run(String(job._id));
  return job.toObject();
}

/** Build the archive: one JSON file per model, the workspace itself, and its uploads. */
export async function runExport(exportId: string): Promise<void> {
  const job = await WorkspaceExport.findById(exportId);
  if (!job || job.status !== 'pending') return;
  const orgId = String(job.taskflowOrganizationId);
  try {
    const org = await Organization.findById(orgId).lean();
    const records = await collect(orgId);
    const files: Array<{ name: string; data: Buffer }> = [];
    let count = 0;
    for (const [model, docs] of records) {
      if (NOT_EXPORTED.has(model) || !docs.length) continue;
      count += docs.length;
      files.push({ name: `data/${model}.json`, data: Buffer.from(JSON.stringify(docs, null, 1)) });
    }
    let bytes = 0;
    const skipped: string[] = [];
    for (const key of uploadKeys(records)) {
      const obj = await readStoredObject(key).catch(() => null);
      if (!obj) { skipped.push(`${key} (not found)`); continue; }
      if (bytes + (obj.size ?? 0) > MAX_UPLOAD_BYTES) { skipped.push(`${key} (over the size limit)`); obj.stream.resume(); continue; }
      const data = await readAll(obj.stream);
      bytes += data.length;
      files.push({ name: `uploads/${key}`, data });
    }
    files.unshift({
      name: 'workspace.json',
      data: Buffer.from(JSON.stringify({ workspace: org, exportedAt: new Date(), records: count, uploads: files.filter((f) => f.name.startsWith('uploads/')).length, uploadsLeftOut: skipped }, null, 1)),
    });
    const zip = zipFiles(files, { folders: true });
    const key = `workspace-exports/${orgId}/${exportId}.zip`;
    await getStorage().put(key, zip, 'application/zip');
    job.set({ status: 'ready', storageKey: key, size: zip.length, records: count, finishedAt: new Date() });
    await job.save();
    const { notifyUser } = await import('../notifications/notificationDispatch.service');
    await notifyUser({
      userId: String(job.requestedBy),
      eventKey: 'workspace_export_ready',
      title: `The export of ${org?.name ?? 'your workspace'} is ready`,
      body: `${count} records${skipped.length ? `; ${skipped.length} files were left out` : ''}.`,
      link: '/core/company',
      metadata: { workspaceId: orgId, exportId },
    }).catch(() => undefined);
  } catch (err) {
    job.set({ status: 'failed', error: String((err as Error)?.message ?? err).slice(0, 500), finishedAt: new Date() });
    await job.save();
  }
}

export async function listExports(userId: string, orgId: string) {
  await assertWorkspaceOwner(userId, orgId);
  return WorkspaceExport.find({ taskflowOrganizationId: orgId }).select('-storageKey').sort({ createdAt: -1 }).limit(20).lean();
}

export async function exportFile(userId: string, orgId: string, exportId: string) {
  await assertWorkspaceOwner(userId, orgId);
  const job = mongoose.isValidObjectId(exportId) ? await WorkspaceExport.findOne({ _id: exportId, taskflowOrganizationId: orgId }).lean() : null;
  if (!job || job.status !== 'ready' || !job.storageKey) throw new ApiError(404, 'Export not found');
  const obj = await readStoredObject(job.storageKey);
  if (!obj) throw new ApiError(404, 'Export not found');
  return { stream: obj.stream, size: obj.size, name: `workspace-${orgId}-${new Date(job.createdAt).toISOString().slice(0, 10)}.zip` };
}

// ── Delete ──────────────────────────────────────────────────────────────────

/** Owner only, with the name typed and a fresh two-factor code. The workspace is archived for 30 days first. */
export async function requestDelete(userId: string, orgId: string, input: { confirmName?: unknown; code?: unknown }) {
  const org = await assertWorkspaceOwner(userId, orgId);
  if (String(input.confirmName ?? '').trim() !== org.name) throw new ApiError(400, 'Type the workspace name exactly to confirm');
  const { User } = await import('../auth/user.model');
  const me = await User.findById(userId).select('twoFactorEnabled').lean();
  if (!me?.twoFactorEnabled) throw new ApiError(400, 'Turn on two-factor sign-in before deleting a workspace');
  const { checkCurrentCode } = await import('../auth/twoFactor.service');
  if (!(await checkCurrentCode(userId, String(input.code ?? '')))) throw new ApiError(401, 'That two-factor code is not right');
  const at = new Date(Date.now() + DELETE_GRACE_DAYS * 86_400_000);
  org.set({ status: 'archived', deletionScheduledFor: at, deletionRequestedBy: new mongoose.Types.ObjectId(userId) });
  await org.save();
  forgetWorkspaceStatus(orgId);
  logAudit({ userId, action: 'organization.delete_requested', resourceType: 'organization', resourceId: orgId, meta: { workspaceId: orgId, name: org.name, deleteOn: at } });
  return { deletionScheduledFor: at };
}

export async function cancelDelete(userId: string, orgId: string) {
  const org = await assertWorkspaceOwner(userId, orgId);
  if (!org.get('deletionScheduledFor')) throw new ApiError(400, 'This workspace is not set to be deleted');
  org.set({ status: 'active', deletionScheduledFor: undefined, deletionRequestedBy: undefined });
  await org.save();
  forgetWorkspaceStatus(orgId);
  logAudit({ userId, action: 'organization.delete_cancelled', resourceType: 'organization', resourceId: orgId, meta: { workspaceId: orgId, name: org.name } });
}

/** Remove every record, upload and token of one workspace. Accounts stay; people without another workspace see the no-workspace page. */
export async function purgeWorkspace(orgId: string): Promise<{ records: number; uploads: number }> {
  const org = await Organization.findById(orgId).lean();
  if (!org) return { records: 0, uploads: 0 };
  const records = await collect(orgId);
  const keys = uploadKeys(records);
  // Exports of this workspace go too.
  for (const e of await WorkspaceExport.find({ taskflowOrganizationId: orgId }).select('storageKey').lean()) if (e.storageKey) keys.push(e.storageKey);
  let removed = 0;
  // Children first, so nothing points at a deleted parent mid-way. The audit log stays (AUT-350).
  for (const [model, docs] of [...records.entries()].reverse()) {
    if (!docs.length || model === 'AuditLog') continue;
    const r = await mongoose.model(model).deleteMany({ _id: { $in: docs.map((d) => d._id) } });
    removed += r.deletedCount ?? 0;
  }
  await OrganizationMember.deleteMany({ organization: org._id });
  const { User } = await import('../auth/user.model');
  await User.updateMany({ lastOrganizationId: org._id }, { $set: { lastOrganizationId: null } });
  let uploads = 0;
  for (const key of new Set(keys)) {
    await removeStoredObject(key).then(() => { uploads += 1; }).catch(() => undefined);
  }
  await Organization.deleteOne({ _id: org._id });
  forgetWorkspaceStatus(orgId);
  // Kept at platform level: no workspace for it to belong to any more.
  logAudit({ actorType: 'system', platform: true, action: 'organization.deleted', resourceType: 'organization', resourceId: orgId, meta: { name: org.name, slug: org.slug, records: removed, uploads } });
  return { records: removed, uploads };
}

/** The scheduled job: delete every workspace whose grace period is over. */
export async function purgeDueWorkspaces(now = new Date()): Promise<number> {
  const due = await Organization.find({ status: 'archived', deletionScheduledFor: { $lte: now } }).select('_id').lean();
  for (const o of due) await purgeWorkspace(String(o._id)).catch((err) => console.error('[workspaces] delete failed', String(o._id), err));
  return due.length;
}
