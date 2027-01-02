import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { MonitorDeploy, MonitorErrorEvent, MonitorErrorGroup, MonitorProject, MonitorTransaction } from './monitor.models';
import { assertProjectInWorkspace } from './setup.service';
import { Project } from '../projects/project.model';

/**
 * Deploy tracking (AUT-428). A deploy is recorded by a CI call to `/api/monitor/ingest/deploys` with the app's key,
 * or by the GitHub webhook: a push to one of the project's deploy branches (the repository's default branch unless
 * set), or a successful GitHub deployment. Each deploy shows the error groups that first appeared after it and the
 * error rate in the hour before and after; an error group shows the deploy where it first appeared.
 */

const HOUR = 3_600_000;

export type DeployInput = {
  sha: string;
  branch?: string;
  author?: string;
  message?: string;
  environment?: string;
  repo?: string;
  commitUrl?: string;
  release?: string;
  source: 'ci' | 'github' | 'manual';
  deployedAt?: Date;
};

const clean = (v: unknown, n: number) => (v === undefined || v === null || v === '' ? undefined : String(v).slice(0, n));

export function parseDeployBody(body: Record<string, unknown>): Omit<DeployInput, 'source'> {
  const sha = String(body.sha ?? body.commit ?? '').trim();
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new ApiError(400, 'sha must be a commit hash');
  const at = body.deployedAt ? new Date(String(body.deployedAt)) : undefined;
  const commitUrl = clean(body.commitUrl ?? body.url, 500);
  return {
    sha: sha.toLowerCase(),
    branch: clean(body.branch, 200),
    author: clean(body.author, 120),
    message: clean(body.message, 500),
    environment: clean(body.environment, 60) ?? 'production',
    repo: clean(body.repo, 200),
    commitUrl: commitUrl && /^https:\/\//.test(commitUrl) ? commitUrl : undefined,
    release: clean(body.release, 120),
    deployedAt: at && !Number.isNaN(at.getTime()) ? at : undefined,
  };
}

/** Records a deploy once per project, commit and environment. */
export async function recordDeploy(target: { orgId: unknown; projectId: unknown; environmentId?: unknown; appId?: unknown }, input: DeployInput) {
  const deployedAt = input.deployedAt ?? new Date();
  const commitUrl = input.commitUrl ?? (input.repo && /^[\w.-]+\/[\w.-]+$/.test(input.repo) ? `https://github.com/${input.repo}/commit/${input.sha}` : undefined);
  const res = await MonitorDeploy.findOneAndUpdate(
    { projectId: target.projectId, sha: input.sha, environment: input.environment ?? 'production' },
    {
      $setOnInsert: {
        taskflowOrganizationId: target.orgId,
        projectId: target.projectId,
        environmentId: target.environmentId,
        appId: target.appId,
        sha: input.sha,
        environment: input.environment ?? 'production',
        deployedAt,
      },
      $set: Object.fromEntries(
        Object.entries({ branch: input.branch, author: input.author, message: input.message, repo: input.repo, commitUrl, release: input.release, source: input.source }).filter(
          ([, v]) => v !== undefined
        )
      ),
    },
    { upsert: true, new: true }
  ).lean();
  return res;
}

/** The deploy an error that started at `at` first appeared after: the latest one before it, for the app or project. */
export async function deployBefore(projectId: unknown, appId: unknown, at: Date) {
  return MonitorDeploy.findOne({
    projectId,
    deployedAt: { $lte: at },
    $or: [{ appId: { $exists: false } }, { appId: null }, { appId }],
  })
    .sort({ deployedAt: -1 })
    .select('_id sha branch author commitUrl deployedAt environment')
    .lean();
}

/** Puts the deploy on a new error group (called once, when the group is made). */
export async function tagGroupWithDeploy(groupId: unknown, projectId: unknown, appId: unknown, firstSeen: Date) {
  const d = await deployBefore(projectId, appId, firstSeen);
  if (!d) return;
  await MonitorErrorGroup.updateOne({ _id: groupId, firstDeployId: { $exists: false } }, { $set: { firstDeployId: d._id, firstDeploySha: d.sha, firstDeployUrl: d.commitUrl } });
}

/** Which branches count as deploys for a GitHub push: the project's list, or the repository's default branch. */
export function isDeployBranch(branch: string, deployBranches: string[] | undefined, defaultBranch: string | undefined): boolean {
  if (deployBranches?.length) return deployBranches.includes(branch);
  return Boolean(defaultBranch) && branch === defaultBranch;
}

/** GitHub webhook → deploys for the Monitor projects linked to the repository's PM projects. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function recordGithubDeploys(event: string | undefined, body: Record<string, any>) {
  const repo = String(body.repository?.full_name ?? '').toLowerCase();
  if (!repo || (event !== 'push' && event !== 'deployment_status')) return 0;
  const pm = await Project.find({ githubRepo: repo }).select('_id').lean();
  if (!pm.length) return 0;
  const monitors = await MonitorProject.find({ sourceProjectId: { $in: pm.map((p) => p._id) } }).select('_id taskflowOrganizationId deployBranches').lean();
  let n = 0;
  for (const m of monitors) {
    let input: DeployInput | null = null;
    if (event === 'push') {
      const branch = String(body.ref ?? '').replace(/^refs\/heads\//, '');
      const head = body.head_commit;
      if (!head?.id || body.deleted || !isDeployBranch(branch, (m as { deployBranches?: string[] }).deployBranches, body.repository?.default_branch)) continue;
      input = {
        sha: String(head.id).toLowerCase(),
        branch,
        author: head.author?.username || head.author?.name,
        message: String(head.message ?? '').split('\n')[0].slice(0, 500),
        environment: 'production',
        repo,
        commitUrl: typeof head.url === 'string' && head.url.startsWith('https://') ? head.url : undefined,
        source: 'github',
        deployedAt: head.timestamp ? new Date(head.timestamp) : undefined,
      };
    } else {
      const d = body.deployment ?? {};
      if (body.deployment_status?.state !== 'success' || !d.sha) continue;
      input = {
        sha: String(d.sha).toLowerCase(),
        branch: d.ref ? String(d.ref) : undefined,
        author: d.creator?.login,
        message: d.description ? String(d.description).slice(0, 500) : undefined,
        environment: String(d.environment ?? 'production').slice(0, 60),
        repo,
        source: 'github',
      };
    }
    await recordDeploy({ orgId: m.taskflowOrganizationId, projectId: m._id }, input);
    n += 1;
  }
  return n;
}

export async function setDeployBranches(workspaceId: string | null | undefined, projectId: string, branches: unknown) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  if (!Array.isArray(branches)) throw new ApiError(400, 'branches must be a list');
  const list = [...new Set(branches.map((b) => String(b).trim()).filter((b) => /^[\w./-]{1,200}$/.test(b)))].slice(0, 20);
  await MonitorProject.updateOne({ _id: projectId, taskflowOrganizationId: toOrgOid(orgId) }, { $set: { deployBranches: list } });
  return { branches: list };
}

type DeployRow = { _id: unknown; deployedAt: Date; appId?: unknown };

/** Per deploy: new error groups until the next deploy, and errors in the hour before and after. */
export async function listDeploys(workspaceId: string | null | undefined, projectId: string, limit = 30) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const orgOid = toOrgOid(orgId);
  const pid = new mongoose.Types.ObjectId(projectId);
  const deploys = (await MonitorDeploy.find({ taskflowOrganizationId: orgOid, projectId: pid }).sort({ deployedAt: -1 }).limit(Math.min(100, limit)).lean()) as unknown as Array<DeployRow & Record<string, unknown>>;
  const project = await MonitorProject.findById(pid).select('deployBranches').lean();
  const rows = await Promise.all(
    deploys.map(async (d, i) => {
      const at = new Date(d.deployedAt);
      const next = i > 0 ? new Date(deploys[i - 1].deployedAt) : null;
      const scope = { taskflowOrganizationId: orgOid, projectId: pid, ...(d.appId ? { appId: d.appId } : {}) };
      const afterEnd = new Date(Math.min(at.getTime() + HOUR, (next ?? new Date()).getTime(), Date.now()));
      const [newErrors, before, after] = await Promise.all([
        MonitorErrorGroup.countDocuments({ ...scope, firstSeen: { $gte: at, ...(next ? { $lt: next } : {}) } }),
        MonitorErrorEvent.countDocuments({ ...scope, timestamp: { $gte: new Date(at.getTime() - HOUR), $lt: at } }),
        MonitorErrorEvent.countDocuments({ ...scope, timestamp: { $gte: at, $lt: afterEnd } }),
      ]);
      const afterHours = Math.max(1 / 60, (afterEnd.getTime() - at.getTime()) / HOUR);
      return { ...d, newErrors, errorsHourBefore: before, errorsPerHourAfter: Math.round((after / afterHours) * 10) / 10 };
    })
  );
  return { deploys: rows, deployBranches: (project as { deployBranches?: string[] } | null)?.deployBranches ?? [] };
}

export async function getDeploy(workspaceId: string | null | undefined, projectId: string, deployId: string) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  if (!mongoose.Types.ObjectId.isValid(deployId)) throw new ApiError(404, 'Deploy not found');
  const orgOid = toOrgOid(orgId);
  const d = await MonitorDeploy.findOne({ _id: deployId, taskflowOrganizationId: orgOid, projectId }).lean();
  if (!d) throw new ApiError(404, 'Deploy not found');
  const next = await MonitorDeploy.findOne({ projectId, deployedAt: { $gt: d.deployedAt } }).sort({ deployedAt: 1 }).select('deployedAt').lean();
  const newGroups = await MonitorErrorGroup.find({
    taskflowOrganizationId: orgOid,
    projectId,
    ...(d.appId ? { appId: d.appId } : {}),
    firstSeen: { $gte: d.deployedAt, ...(next ? { $lt: next.deployedAt } : {}) },
  })
    .sort({ count: -1 })
    .limit(50)
    .select('message type count firstSeen lastSeen status')
    .lean();
  return { deploy: d, nextDeployAt: next?.deployedAt ?? null, newGroups };
}

/** Errors and average transaction time per bucket, with deploys, for the charts (15 minutes over a day, 2 hours over a week). */
export async function deployTimeline(workspaceId: string | null | undefined, projectId: string, range: string) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const orgOid = toOrgOid(orgId);
  const pid = new mongoose.Types.ObjectId(projectId);
  const week = range === '7d';
  const bucket = (week ? 120 : 15) * 60_000;
  const since = new Date(Math.floor((Date.now() - (week ? 7 : 1) * 24 * HOUR) / bucket) * bucket);
  const key = { $subtract: [{ $toLong: '$timestamp' }, { $mod: [{ $toLong: '$timestamp' }, bucket] }] };
  const match = { taskflowOrganizationId: orgOid, projectId: pid, timestamp: { $gte: since } };
  const [errors, tx, deploys] = await Promise.all([
    MonitorErrorEvent.aggregate<{ _id: number; n: number }>([{ $match: match }, { $group: { _id: key, n: { $sum: 1 } } }]),
    MonitorTransaction.aggregate<{ _id: number; avg: number }>([{ $match: match }, { $group: { _id: key, avg: { $avg: '$durationMs' } } }]),
    MonitorDeploy.find({ taskflowOrganizationId: orgOid, projectId: pid, deployedAt: { $gte: since } }).sort({ deployedAt: 1 }).select('sha branch author deployedAt commitUrl environment').lean(),
  ]);
  const points: Array<{ at: string; errors: number; avgDurationMs: number | null }> = [];
  const e = new Map(errors.map((r) => [Number(r._id), r.n]));
  const t = new Map(tx.map((r) => [Number(r._id), Math.round(r.avg)]));
  for (let at = since.getTime(); at <= Date.now(); at += bucket) points.push({ at: new Date(at).toISOString(), errors: e.get(at) ?? 0, avgDurationMs: t.get(at) ?? null });
  return {
    range: week ? '7d' : '24h',
    bucketMinutes: bucket / 60_000,
    points,
    deploys: deploys.map((d) => ({ ...d, index: Math.floor((new Date(d.deployedAt).getTime() - since.getTime()) / bucket) })),
  };
}
