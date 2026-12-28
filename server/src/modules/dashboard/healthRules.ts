/**
 * AUT-243: the rules behind the project and customer health colours, per workspace, with a project's own override,
 * and one function that works out a project's health together with the reason shown beside it. Only changed values
 * are stored. The overdue share is the risk radar's "Overdue work" setting, so the two never disagree.
 */
import mongoose, { Schema } from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { logAudit } from '../auditLogs/logAudit';
import { RadarSettings } from '../radar/radar.models';
import { Project } from '../projects/project.model';

export type ProjectHealth = 'on_track' | 'at_risk' | 'off_track' | 'idle';

export interface ProjectHealthRules {
  /** Off track when more than this share (%) of open dated issues is overdue. Read from the risk radar. */
  overdueSharePct: number;
  /** At risk when nothing was completed in this many days. */
  noProgressDays: number;
  /** Off track when a milestone is late. */
  lateMilestoneOffTrack: boolean;
  /** At risk when a single issue is overdue. */
  anyOverdueAtRisk: boolean;
}
export interface CustomerHealthRules {
  /** A ticket this close to its SLA target is "close to SLA". */
  slaAtRiskHours: number;
  /** A contract renewing within this many days is flagged. */
  renewalWarnDays: number;
}

export const PROJECT_HEALTH_DEFAULTS: ProjectHealthRules = { overdueSharePct: 25, noProgressDays: 14, lateMilestoneOffTrack: true, anyOverdueAtRisk: true };
export const CUSTOMER_HEALTH_DEFAULTS: CustomerHealthRules = { slaAtRiskHours: 4, renewalWarnDays: 30 };

const LIMITS: Record<string, [number, number]> = { overdueSharePct: [1, 100], noProgressDays: [1, 180], slaAtRiskHours: [1, 168], renewalWarnDays: [1, 365] };

const settingsSchema = new Schema(
  {
    taskflowOrganizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    /** Only what the workspace changed. */
    projects: { type: Schema.Types.Mixed, default: {} },
    customers: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, minimize: false }
);
export const HealthSettings = mongoose.model('HealthSettings', settingsSchema);

type Stored = { projects?: Partial<ProjectHealthRules>; customers?: Partial<CustomerHealthRules> };
const oid = (id: unknown) => new mongoose.Types.ObjectId(String(id));

async function storedOf(orgId: unknown): Promise<Stored> {
  if (!orgId || !mongoose.Types.ObjectId.isValid(String(orgId))) return {};
  return ((await HealthSettings.findOne({ taskflowOrganizationId: oid(orgId) }).lean()) as Stored | null) ?? {};
}

async function radarShare(orgId: unknown): Promise<number | undefined> {
  if (!orgId || !mongoose.Types.ObjectId.isValid(String(orgId))) return undefined;
  const r = await RadarSettings.findOne({ taskflowOrganizationId: oid(orgId) }).select('signals').lean();
  const share = (r?.signals as Record<string, { params?: Record<string, number> }> | undefined)?.project_overdue_work?.params?.share;
  return typeof share === 'number' ? share : undefined;
}

/** The workspace's project rules, with the radar's overdue share. */
export async function workspaceProjectRules(orgId: unknown): Promise<ProjectHealthRules> {
  const [stored, share] = await Promise.all([storedOf(orgId), radarShare(orgId)]);
  return { ...PROJECT_HEALTH_DEFAULTS, ...(stored.projects ?? {}), ...(share !== undefined ? { overdueSharePct: share } : {}) };
}

/** A project's rules: the workspace's, then what the project itself changed. */
export function rulesForProject(workspace: ProjectHealthRules, project: { healthRules?: Partial<ProjectHealthRules> | null } | null | undefined): ProjectHealthRules {
  const own = Object.fromEntries(Object.entries(project?.healthRules ?? {}).filter(([, v]) => v !== undefined && v !== null));
  return { ...workspace, ...own };
}

export async function customerRules(orgId: unknown): Promise<CustomerHealthRules> {
  return { ...CUSTOMER_HEALTH_DEFAULTS, ...((await storedOf(orgId)).customers ?? {}) };
}

export interface ProjectFacts {
  total: number;
  open: number;
  dated: number;
  overdue: number;
  completedRecently: number;
  lateMilestones: number;
  planHealth?: 'on_track' | 'at_risk' | 'off_track' | string | null;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The one place project health is worked out, with the reason shown next to the colour. */
export function projectHealthOf(f: ProjectFacts, rules: ProjectHealthRules): { health: ProjectHealth; reason: string } {
  if (f.total === 0 || f.open === 0) return { health: 'idle', reason: f.total === 0 ? 'No issues yet' : 'No open issues' };
  if (f.dated > 0 && (f.overdue / f.dated) * 100 > rules.overdueSharePct) {
    return { health: 'off_track', reason: `Off track: ${f.overdue} of ${f.dated} dated issues are overdue (over ${rules.overdueSharePct}%)` };
  }
  if (rules.lateMilestoneOffTrack && f.lateMilestones > 0) return { health: 'off_track', reason: `Off track: ${plural(f.lateMilestones, 'milestone')} late` };
  if (f.planHealth === 'off_track') return { health: 'off_track', reason: 'Off track: behind the project plan' };
  if (rules.anyOverdueAtRisk && f.overdue > 0) return { health: 'at_risk', reason: `At risk: ${plural(f.overdue, 'issue')} overdue` };
  if (f.completedRecently === 0) return { health: 'at_risk', reason: `At risk: nothing completed in ${plural(rules.noProgressDays, 'day')}` };
  if (f.planHealth === 'at_risk') return { health: 'at_risk', reason: 'At risk: slipping against the project plan' };
  return { health: 'on_track', reason: 'On track' };
}

// ── Settings ──────────────────────────────────────────────────────────────

export async function getHealthSettings(orgId: string) {
  const stored = await storedOf(orgId);
  return {
    projects: await workspaceProjectRules(orgId),
    customers: await customerRules(orgId),
    defaults: { projects: PROJECT_HEALTH_DEFAULTS, customers: CUSTOMER_HEALTH_DEFAULTS },
    changed: { projects: Object.keys(stored.projects ?? {}), customers: Object.keys(stored.customers ?? {}) },
    /** The overdue share belongs to the risk radar and is changed there. */
    overdueShareFrom: 'radar',
  };
}

function whole(value: unknown, key: string): number {
  const [min, max] = LIMITS[key];
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw new ApiError(400, `${key} must be a whole number from ${min} to ${max}`);
  return n;
}

/** Clean a set of changes against the defaults: only values that differ are kept. */
export function cleanRules<T extends object>(input: Record<string, unknown>, defaults: T, current: Partial<T> = {}, opts: { keepDefaults?: boolean } = {}): Partial<T> {
  const out: Record<string, unknown> = { ...current };
  for (const [key, def] of Object.entries(defaults)) {
    if (!(key in input)) continue;
    const raw = input[key];
    if (raw === null) {
      delete out[key];
      continue;
    }
    const value = typeof def === 'boolean' ? raw === true : whole(raw, key);
    if (!opts.keepDefaults && value === def) delete out[key];
    else out[key] = value;
  }
  return out as Partial<T>;
}

export async function saveHealthSettings(orgId: string, userId: string, input: { projects?: Record<string, unknown>; customers?: Record<string, unknown> }) {
  const before = await storedOf(orgId);
  if (input.projects && 'overdueSharePct' in input.projects) throw new ApiError(400, 'The overdue share is set in the risk radar (Overdue work)');
  const next: Stored = {
    projects: input.projects ? cleanRules(input.projects, PROJECT_HEALTH_DEFAULTS, before.projects) : before.projects ?? {},
    customers: input.customers ? cleanRules(input.customers, CUSTOMER_HEALTH_DEFAULTS, before.customers) : before.customers ?? {},
  };
  await HealthSettings.findOneAndUpdate({ taskflowOrganizationId: oid(orgId) }, { $set: next }, { upsert: true });
  logAudit({ userId, action: 'dashboard.health.update', resourceType: 'health_settings', resourceId: orgId, meta: { workspaceId: orgId, before, after: next } });
  return getHealthSettings(orgId);
}

/** A project's own rules: values set here win over the workspace's. `null` takes a value back to the workspace's. */
export async function saveProjectHealthRules(projectId: string, userId: string, input: Record<string, unknown>) {
  const project = await Project.findById(projectId).select('healthRules taskflowOrganizationId').lean();
  if (!project) throw new ApiError(404, 'Project not found');
  if ('overdueSharePct' in input && input.overdueSharePct !== null) whole(input.overdueSharePct, 'overdueSharePct');
  const before = ((project as { healthRules?: Partial<ProjectHealthRules> }).healthRules ?? {}) as Partial<ProjectHealthRules>;
  const next = cleanRules(input, PROJECT_HEALTH_DEFAULTS, before, { keepDefaults: true });
  await Project.updateOne({ _id: projectId }, { $set: { healthRules: next } });
  logAudit({ userId, action: 'project.health.update', resourceType: 'project', resourceId: projectId, meta: { before, after: next } });
  return rulesForProject(await workspaceProjectRules(project.taskflowOrganizationId), { healthRules: next });
}
