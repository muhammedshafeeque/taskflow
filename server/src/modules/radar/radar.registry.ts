/**
 * Company risk radar (AUT-106). Each module registers the risk signals it knows about in its `riskSignals.ts`;
 * the radar only runs them, adds them up per record and decides who may see which. A signal always says why in
 * plain words, so a score is never a black box.
 */
import type mongoose from 'mongoose';
import type { ModuleId } from '../../shared/constants/moduleAccess';
import type { RecordType } from '../links/recordTypes';
import type { RadarContext } from './radar.context';

export const RINGS = ['projects', 'customers', 'people', 'cash'] as const;
export type Ring = (typeof RINGS)[number];

/** A record on the radar. `company` is the workspace itself (its cash as a whole). */
export type RiskRef = { type: RecordType | 'company'; id: string };

export interface RiskHit {
  ref: RiskRef;
  /** 0 (nothing) to 1 (as bad as this signal gets); multiplied by the signal's weight. */
  severity: number;
  /** Why, as shown: "3 tickets past their SLA". */
  reason: string;
}

export interface RiskParam {
  key: string;
  label: string;
  default: number;
  min: number;
  max: number;
}

export interface RiskSignal {
  /** Unique, letters and underscores only, e.g. `project_over_budget`. */
  key: string;
  ring: Ring;
  module: ModuleId;
  label: string;
  description: string;
  /** Points at full severity, until the workspace changes it. 0 turns it off. */
  weight: number;
  params?: RiskParam[];
  /** The viewer must also be able to open this kind of record, e.g. tickets for "tickets past SLA". */
  sees?: RecordType;
  /** Any one of these workspace permissions, on top of being able to open the record. */
  needs?: string[];
  /** Project signals: this permission in the project itself. */
  projectNeeds?: string;
  /** People signals: the person's managers see it without HR permissions. False for anything about pay. */
  managers?: boolean;
  collect(ctx: RadarContext, param: (key: string) => number): Promise<RiskHit[]>;
}

const signals = new Map<string, RiskSignal>();
export function registerRiskSignal(signal: RiskSignal): void {
  signals.set(signal.key, signal);
}
export function unregisterRiskSignal(key: string): void {
  signals.delete(key);
}

let loaded: Promise<unknown> | null = null;
/** Loaded on first use: the modules import much of the app themselves. */
export async function riskSignals(): Promise<RiskSignal[]> {
  loaded ??= (async () => {
    await import('../projects/riskSignals');
    await import('../customer360/riskSignals');
    await import('../hrms/riskSignals');
    await import('../insights/riskSignals');
  })();
  await loaded;
  return [...signals.values()];
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
export type Oid = mongoose.Types.ObjectId;
