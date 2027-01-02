import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { runAiJson, type AiActor, type AiNote } from '../ai/layer/ai.layer';
import { usable } from '../ai/layer/ai.layer';
import { getProjectPermissionsForUser, hasProjectFullAccess } from '../../middleware/requireProjectPermission';
import { PROJECT_PERMISSIONS } from '../../shared/constants/permissions';
import {
  MonitorDeploy,
  MonitorErrorEvent,
  MonitorErrorGroup,
  MonitorHttpCall,
  MonitorLog,
  MonitorProject,
  MonitorRelease,
  MonitorUptimeCheck,
  MonitorUptimeSample,
} from './monitor.models';

/**
 * AI root-cause summary for an error group (AUT-430). It reads the sample stack, the breadcrumbs of the latest event,
 * warnings and errors logged around the first event, recent releases and deploys, failing HTTP calls and the uptime
 * checks, and says the likely cause, who is affected and a fix to try, marked as written by AI. It uses the AI
 * provider set up for the workspace (Core, AI) and is not offered when none is.
 */

const MIN = 60_000;

export type RootCause = { likelyCause: string; affected: string; suggestedFix: string; confidence: 'low' | 'medium' | 'high' };

const cut = (s: unknown, n: number) => String(s ?? '').replace(/\s+\n/g, '\n').slice(0, n);

/** Keeps a breadcrumb short and drops fields that often hold personal data. */
export function crumbLine(b: unknown): string {
  if (!b || typeof b !== 'object') return cut(b, 160);
  const r = b as Record<string, unknown>;
  const parts = [r.timestamp ?? r.at, r.category ?? r.type, r.level, r.message ?? r.url ?? r.name].filter((x) => x !== undefined && x !== null && x !== '');
  return cut(parts.map(String).join(' · '), 200);
}

export function parseRootCause(data: unknown): RootCause {
  const d = (data ?? {}) as Record<string, unknown>;
  const confidence = ['low', 'medium', 'high'].includes(String(d.confidence)) ? (String(d.confidence) as RootCause['confidence']) : 'low';
  return {
    likelyCause: cut(d.likelyCause ?? d.cause, 1500) || 'Not clear from the data.',
    affected: cut(d.affected ?? d.whoIsAffected, 800) || 'Not clear from the data.',
    suggestedFix: cut(d.suggestedFix ?? d.fix, 1500) || 'Not clear from the data.',
    confidence,
  };
}

/** The summary as Markdown, for a ticket comment or a postmortem. */
export function rootCauseMarkdown(rc: RootCause, note?: { provider?: string; model?: string }) {
  return [
    `**Likely cause** (${rc.confidence} confidence): ${rc.likelyCause}`,
    `**Who is affected:** ${rc.affected}`,
    `**Fix to try:** ${rc.suggestedFix}`,
    `_Written by AI${note?.model ? ` (${note.model})` : ''} from Monitor data. Check it before acting on it._`,
  ].join('\n\n');
}

export async function rootCauseAvailable(actor: AiActor) {
  return usable(actor, 'monitor_summary');
}

async function context(orgOid: mongoose.Types.ObjectId, projectId: string, groupId: string) {
  const group = await MonitorErrorGroup.findOne({ _id: groupId, projectId, taskflowOrganizationId: orgOid }).lean();
  if (!group) throw new ApiError(404, 'Error group not found');
  const first = new Date(group.firstSeen);
  const last = new Date(group.lastSeen);
  const pid = new mongoose.Types.ObjectId(projectId);
  const [project, latest, logs, releases, deploys, http, checks] = await Promise.all([
    MonitorProject.findById(pid).select('name').lean(),
    MonitorErrorEvent.findOne({ appId: group.appId, fingerprint: group.fingerprint }).sort({ timestamp: -1 }).select('breadcrumbs userAgent release kind').lean(),
    MonitorLog.find({ projectId: pid, appId: group.appId, level: { $in: ['warn', 'warning', 'error', 'fatal'] }, timestamp: { $gte: new Date(first.getTime() - 5 * MIN), $lte: new Date(first.getTime() + 5 * MIN) } })
      .sort({ timestamp: 1 })
      .limit(30)
      .select('level message timestamp')
      .lean(),
    MonitorRelease.find({ projectId: pid, appId: group.appId }).sort({ firstSeen: -1 }).limit(5).select('version firstSeen').lean(),
    MonitorDeploy.find({ projectId: pid, deployedAt: { $lte: last } }).sort({ deployedAt: -1 }).limit(3).select('sha branch message deployedAt').lean(),
    MonitorHttpCall.find({ projectId: pid, status: { $gte: 500 }, timestamp: { $gte: new Date(last.getTime() - 60 * MIN) } })
      .sort({ timestamp: -1 })
      .limit(10)
      .select('method url status durationMs timestamp')
      .lean(),
    MonitorUptimeCheck.find({ projectId: pid }).select('name url').limit(10).lean(),
  ]);
  const samples = await Promise.all(checks.map((c) => MonitorUptimeSample.findOne({ checkId: c._id }).sort({ timestamp: -1 }).select('ok status').lean()));
  return { group, project, latest, logs, releases, deploys, http, checks: checks.map((c, i) => ({ name: c.name, url: c.url, ok: samples[i]?.ok, status: samples[i]?.status })) };
}

export function promptFor(c: Awaited<ReturnType<typeof context>>): string {
  const g = c.group;
  const lines = [
    `Project: ${c.project?.name ?? 'app'}`,
    `Error: ${g.type ?? 'Error'}: ${cut(g.message, 500)}`,
    `Kind: ${g.kind} · Seen ${g.count} times · first ${new Date(g.firstSeen).toISOString()} · last ${new Date(g.lastSeen).toISOString()} · status ${g.status}${g.regressedAt ? ' · regressed' : ''}`,
    `Stack (sample):\n${cut(g.sampleStack, 3000) || '(none)'}`,
    `Breadcrumbs before the latest event:\n${((c.latest?.breadcrumbs as unknown[]) ?? []).slice(-20).map(crumbLine).join('\n') || '(none)'}`,
    `Client: ${cut(c.latest?.userAgent, 200) || 'unknown'} · release ${c.latest?.release ?? 'unknown'}`,
    `Warnings and errors logged within 5 minutes of the first event:\n${c.logs.map((l) => `${new Date(l.timestamp).toISOString()} ${l.level}: ${cut(l.message, 300)}`).join('\n') || '(none)'}`,
    `Recent releases: ${c.releases.map((r) => `${r.version} (${new Date(r.firstSeen).toISOString().slice(0, 16)})`).join(', ') || '(none)'}`,
    `Recent deploys: ${c.deploys.map((d) => `${String(d.sha).slice(0, 7)} ${d.branch ?? ''} "${cut(d.message, 100)}" at ${new Date(d.deployedAt).toISOString().slice(0, 16)}`).join('; ') || '(none)'}`,
    `Failing HTTP calls in the last hour:\n${c.http.map((h) => `${h.method} ${cut(h.url, 200)} → ${h.status} (${h.durationMs ?? '?'} ms)`).join('\n') || '(none)'}`,
    `Uptime checks: ${c.checks.map((k) => `${k.name}: ${k.ok === undefined ? 'no data' : k.ok ? 'up' : `down (${k.status ?? 'no answer'})`}`).join('; ') || '(none)'}`,
  ];
  return lines.join('\n\n');
}

export async function summarizeErrorGroup(workspaceId: string | null | undefined, projectId: string, groupId: string, actor: AiActor): Promise<{ summary: RootCause; markdown: string; ai: AiNote }> {
  const orgOid = toOrgOid(requireWorkspaceId(workspaceId));
  if (!mongoose.Types.ObjectId.isValid(groupId)) throw new ApiError(404, 'Error group not found');
  const c = await context(orgOid, projectId, groupId);
  const { data, ai } = await runAiJson<Record<string, unknown>>(actor, {
    feature: 'monitor_summary',
    records: [],
    used: ['The error, its sample stack and breadcrumbs', `${c.logs.length} log lines around the first event`, 'Recent releases, deploys, failing HTTP calls and uptime checks'],
    system:
      'You help developers find the cause of a production error. From the data given only, reply with one JSON object with the keys likelyCause (what most likely went wrong and where, citing the stack frame or log line), affected (who or what is affected: which users, pages, devices or endpoints, as far as the data shows), suggestedFix (a concrete fix or the next check to make), and confidence ("low", "medium" or "high"). Say when the data is not enough. Do not invent file names, people or numbers.',
    user: promptFor(c),
    maxTokens: 1200,
  });
  const summary = parseRootCause(data);
  await MonitorErrorGroup.updateOne(
    { _id: groupId },
    { $set: { aiSummary: { ...summary, at: new Date(), aiId: ai.id, provider: ai.provider, model: ai.model } } }
  );
  return { summary, markdown: rootCauseMarkdown(summary, ai), ai };
}

/** Adds the stored summary to the error group's linked ticket as a comment. */
export async function summaryToTicket(workspaceId: string | null | undefined, projectId: string, groupId: string, user: { id: string; permissions?: string[] }) {
  const orgId = requireWorkspaceId(workspaceId);
  const orgOid = toOrgOid(orgId);
  const group = await MonitorErrorGroup.findOne({ _id: groupId, projectId, taskflowOrganizationId: orgOid }).lean();
  if (!group) throw new ApiError(404, 'Error group not found');
  const stored = (group as { aiSummary?: RootCause & { model?: string } }).aiSummary;
  if (!stored) throw new ApiError(400, 'Summarize the error first');
  if (!group.linkedIssueId) throw new ApiError(400, 'This error group has no ticket yet');
  // The same check as commenting on the ticket yourself.
  const perms = user.permissions ?? [];
  if (!hasProjectFullAccess(perms)) {
    const held = await getProjectPermissionsForUser(String(group.linkedProjectId), user.id, perms, orgId);
    if (!held.includes(PROJECT_PERMISSIONS.ISSUE.COMMENT.CREATE)) throw new ApiError(403, 'You cannot comment on that ticket');
  }
  const md = rootCauseMarkdown(stored, stored);
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = md
    .split('\n\n')
    .map((p) => `<p>${esc(p).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/_(.+)_/g, '<em>$1</em>')}</p>`)
    .join('');
  const comments = await import('../comments/comments.service');
  await comments.create(String(group.linkedIssueId), user.id, html);
  return { ok: true, issueKey: group.linkedIssueKey };
}
