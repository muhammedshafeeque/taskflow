import { dispatchWebhook } from '../crm/ecosystem/ecosystem.service';
import { Project } from '../projects/project.model';

/**
 * Events a workspace webhook can subscribe to. Payloads are signed with the
 * webhook's secret (HMAC-SHA256 hex in `X-Atrium-Signature`, and in `X-TaskFlow-Signature` until 2027-06-30: AUT-247).
 */
export const WORKSPACE_WEBHOOK_EVENTS = [
  'lead.converted',
  'deal.won',
  'quote.sent',
  'quote.accepted',
  'quote.rejected',
  'issue.created',
  'issue.updated',
  'issue.status_changed',
  'ticket.created',
  'ticket.updated',
  'ticket.resolved',
  'ticket.commented',
  'invoice.sent',
  'invoice.paid',
  'invoice.overdue',
  'invoice.void',
  'invoice.payment_recorded',
  'invoice.payment_reversed',
  'invoice.reminder_sent',
  'project.created',
  'milestone.missed',
  'sla.at_risk',
] as const;

export type WorkspaceWebhookEvent = (typeof WORKSPACE_WEBHOOK_EVENTS)[number];

/**
 * Something happened that only automations hear about (AUT-105). HR events come this way, so they never reach the
 * addresses that CRM webhooks are sent to.
 */
export function raiseForAutomations(workspaceId: string | null | undefined, event: string, payload: Record<string, unknown>): void {
  if (!workspaceId) return;
  // Loaded on demand: automations read every module, and most modules raise events.
  import('../automations/automations.engine').then((m) => m.raise(String(workspaceId), event, payload)).catch((err) => console.error(`[automations] ${event}`, err));
}

/** Fire-and-forget: webhook delivery must never slow down or fail the request that caused it. */
export function emitWorkspaceEvent(
  workspaceId: string | null | undefined,
  event: WorkspaceWebhookEvent,
  payload: Record<string, unknown>
): void {
  if (!workspaceId) return;
  raiseForAutomations(workspaceId, event, payload);
  dispatchWebhook(String(workspaceId), event, payload).catch((err) =>
    console.error(`[webhooks] ${event} dispatch failed:`, err)
  );
}

/** Issues belong to projects; resolve the workspace from the project. */
export function emitIssueEvent(projectId: string, event: WorkspaceWebhookEvent, payload: Record<string, unknown>): void {
  Project.findById(projectId)
    .select('taskflowOrganizationId key')
    .lean()
    .then((p) => {
      if (p?.taskflowOrganizationId) {
        emitWorkspaceEvent(String(p.taskflowOrganizationId), event, { projectId, projectKey: p.key, ...payload });
      }
    })
    .catch(() => undefined);
}
