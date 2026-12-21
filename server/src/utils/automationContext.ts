import { AsyncLocalStorage } from 'async_hooks';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';

/**
 * What an automation's own request carries (AUT-105): which run caused it, and the automations that led up to it.
 * Events raised while handling that request see it, so an automation can't set itself off again.
 */
export type AutomationCause = { runId: string; chain: string[] };
export type AutomationClaims = AutomationCause & { sub: string; activeOrganizationId: string };

const PURPOSE = 'automation';
const storage = new AsyncLocalStorage<AutomationCause>();

export const automationCause = () => storage.getStore();
export const withAutomationCause = <T>(cause: AutomationCause, fn: () => T): T => storage.run(cause, fn);

/** A sign-in for one automation's service account, only ever used by the server to call itself. */
export function automationToken(claims: AutomationClaims): string {
  return jwt.sign({ ...claims, purpose: PURPOSE }, env.jwtSecret, { expiresIn: '10m' });
}

export function readAutomationClaims(decoded: unknown): AutomationClaims | null {
  const d = decoded as Partial<AutomationClaims> & { purpose?: string };
  if (d?.purpose !== PURPOSE || !d.sub || !d.activeOrganizationId) return null;
  return { sub: d.sub, activeOrganizationId: d.activeOrganizationId, runId: String(d.runId), chain: Array.isArray(d.chain) ? d.chain : [] };
}
