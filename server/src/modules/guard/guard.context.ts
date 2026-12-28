/** What the detectors of one workspace share during a run, each loaded at most once. */
import { AuditLog, type IAuditLog } from '../auditLogs/auditLog.model';
import { User } from '../auth/user.model';
import { HrmsEmployee } from '../hrms/models/hrmsEmployee.model';
import { OrganizationMember } from '../organizations/organizationMember.model';
import type mongoose from 'mongoose';
import { DAY } from './guard.registry';
import { PRODUCT_NAME } from '../../config/brand';

export type AuditRow = Pick<IAuditLog, 'action' | 'resourceType' | 'resourceId' | 'createdAt'> & { _id: mongoose.Types.ObjectId; user?: mongoose.Types.ObjectId; meta?: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

function once<T>(load: () => Promise<T>): () => Promise<T> {
  let p: Promise<T> | undefined;
  return () => (p ??= load());
}

export class GuardContext {
  readonly since: Date;
  constructor(
    readonly orgId: string,
    readonly orgOid: mongoose.Types.ObjectId,
    readonly now: Date,
    lookbackDays: number,
    readonly moneyPermissions: string[]
  ) {
    this.since = new Date(now.getTime() - lookbackDays * DAY);
  }

  /** Everyone who is or was in the workspace. */
  members = once(async () => new Set((await OrganizationMember.find({ organization: this.orgOid }).distinct('user')).map(String)));

  /** Everyone with an HR record, those who left included. */
  employees = once(async () => {
    const rows = await HrmsEmployee.find({ taskflowOrganizationId: this.orgOid }).select('name userId exitDate location currency').lean();
    return new Map(rows.map((e) => [String(e._id), { id: String(e._id), name: e.name, userId: e.userId ? String(e.userId) : null, exitDate: e.exitDate ?? null, location: e.location ?? '' }]));
  });

  private names = new Map<string, string>();
  /** Names for these accounts; call before `name`. */
  async learn(ids: unknown[]): Promise<void> {
    const missing = [...new Set(ids.filter(Boolean).map(String))].filter((id) => !this.names.has(id));
    if (!missing.length) return;
    for (const u of await User.find({ _id: { $in: missing } }).select('name').lean()) this.names.set(String(u._id), u.name);
  }
  name = (id: unknown): string => (id ? (this.names.get(String(id)) ?? 'Someone who was removed') : `${PRODUCT_NAME}`);

  /**
   * Audit entries of these actions, oldest first. The log has no workspace, so only what members of this one did
   * counts, and callers check that the record belongs here too.
   */
  async audits(actions: string[], more: Record<string, unknown> = {}): Promise<AuditRow[]> {
    const members = await this.members();
    const rows = await AuditLog.find({ action: { $in: actions }, createdAt: { $gte: this.since, $lte: this.now }, ...more }).sort({ createdAt: 1 }).limit(20_000).lean<AuditRow[]>();
    return rows.filter((r) => r.user && members.has(String(r.user)));
  }
}

export const ymd = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
export const money = (n: number, currency?: string | null) => `${currency ? `${currency} ` : ''}${n.toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
export const pct = (from: number, to: number) => (from ? Math.round(((to - from) / Math.abs(from)) * 100) : 0);
