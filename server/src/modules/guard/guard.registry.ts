/**
 * Control guard (AUT-110): rules that read money and access records after the fact and raise alerts people can check.
 * A detector only describes what it found, with the records behind it; the service stores it, hides it from everyone
 * involved, and keeps what was decided.
 */
import type { ModuleId } from '../../shared/constants/moduleAccess';
import type { GuardContext } from './guard.context';

export const GUARD_AREAS = ['expenses', 'payroll', 'access', 'sales'] as const;
export type GuardArea = (typeof GUARD_AREAS)[number];
export const GUARD_LEVELS = ['high', 'medium', 'low'] as const;
export type GuardLevel = (typeof GUARD_LEVELS)[number];

export interface GuardEvidence {
  /** Stable id of the record or event. A closed alert opens again when evidence with a new id turns up. */
  ref: string;
  text: string;
  link?: string;
  at?: Date | null;
}

export interface GuardFinding {
  /** Stable within the detector: the same situation found again updates the same alert. */
  key: string;
  summary: string;
  /** Everyone involved. They never see the alert, and can't decide on it. */
  people: Array<unknown>;
  /** Payroll: whose pay it is, so a reviewer who only reaches some people sees only theirs. */
  employeeId?: string;
  evidence: GuardEvidence[];
  /** Audit log entries behind it. */
  audit?: Array<unknown>;
  level?: GuardLevel;
}

export interface GuardParam {
  key: string;
  label: string;
  default: number;
  min: number;
  max: number;
}

export interface GuardDetector {
  key: string;
  area: GuardArea;
  module: ModuleId;
  label: string;
  description: string;
  level: GuardLevel;
  params: GuardParam[];
  collect(ctx: GuardContext, param: (key: string) => number): Promise<GuardFinding[]>;
}

const detectors = new Map<string, GuardDetector>();
export function registerDetector(d: GuardDetector): void {
  detectors.set(d.key, d);
}
export function unregisterDetector(key: string): void {
  detectors.delete(key);
}

let loaded: Promise<unknown> | null = null;
/** Loaded on first use: the detectors import models from many modules. */
export async function guardDetectors(): Promise<GuardDetector[]> {
  loaded ??= Promise.all([import('./detectors/expenses'), import('./detectors/payroll'), import('./detectors/access'), import('./detectors/sales')]);
  await loaded;
  return [...detectors.values()];
}

export const DAY = 86_400_000;
export const HOUR = 3_600_000;
/** Permissions that move or show money, by prefix. The workspace can change the list. */
export const DEFAULT_MONEY_PERMISSIONS = ['taskflow.accounts.', 'taskflow.billing.', 'taskflow.hr.payroll.', 'taskflow.hr.salary.', 'taskflow.crm.commission.', 'taskflow.crm.quote.approve_margin', 'taskflow.procurement.'];
