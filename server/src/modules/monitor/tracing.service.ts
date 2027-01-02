import mongoose from 'mongoose';
import { ApiError } from '../../utils/ApiError';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { summarizeSpans, type Span, type SpanOp } from '../../shared/monitorTracing';
import { MonitorTransaction } from './monitor.models';
import { assertProjectInWorkspace } from './setup.service';

/** Transaction spans (AUT-425): cleaning what apps send, one transaction's waterfall, and p50/p95 per endpoint. */

const MAX_SPANS = 100;
const OPS: SpanOp[] = ['db', 'http', 'custom'];

export function sanitizeSpans(raw: unknown): Span[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, MAX_SPANS).flatMap((s) => {
    if (!s || typeof s !== 'object') return [];
    const r = s as Record<string, unknown>;
    const op = (OPS.includes(String(r.op) as SpanOp) ? String(r.op) : 'custom') as SpanOp;
    const durationMs = Number(r.durationMs);
    if (!Number.isFinite(durationMs) || durationMs < 0) return [];
    const startMs = Number.isFinite(Number(r.startMs)) ? Math.max(0, Number(r.startMs)) : 0;
    return [{ op, description: String(r.description ?? op).slice(0, 300), startMs: Math.round(startMs), durationMs: Math.round(durationMs), ...(r.status ? { status: String(r.status).slice(0, 20) } : {}) }];
  });
}

/** What to store beside a transaction's spans so lists can show the split without reading every span. */
export function spanFields(rawSpans: unknown, durationMs: number, traceId?: unknown) {
  const spans = sanitizeSpans(rawSpans);
  if (!spans.length) return traceId ? { traceId: String(traceId).slice(0, 64) } : {};
  const sum = summarizeSpans(spans, durationMs);
  return {
    traceId: traceId ? String(traceId).slice(0, 64) : undefined,
    spans,
    spanTotals: sum.byOp,
    topOp: sum.topOp,
    slowestSpan: sum.slowest,
  };
}

export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export async function getTransaction(workspaceId: string | null | undefined, projectId: string, txId: string) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  if (!mongoose.Types.ObjectId.isValid(txId)) throw new ApiError(404, 'Transaction not found');
  const tx = await MonitorTransaction.findOne({ _id: txId, taskflowOrganizationId: toOrgOid(orgId), projectId }).lean();
  if (!tx) throw new ApiError(404, 'Transaction not found');
  const spans = ((tx as { spans?: Span[] }).spans ?? []) as Span[];
  return { ...tx, summary: spans.length ? summarizeSpans(spans, tx.durationMs) : null };
}

type Row = { name: string; durationMs: number; status?: string; spanTotals?: Record<string, number> };

/** p50, p95 and the span type that takes the most time, per endpoint, over the last day (or the range asked). */
export function summarizeEndpoints(rows: Row[]) {
  const groups = new Map<string, Row[]>();
  for (const r of rows) groups.set(r.name, [...(groups.get(r.name) ?? []), r]);
  return [...groups.entries()]
    .map(([name, list]) => {
      const d = list.map((r) => r.durationMs).sort((a, b) => a - b);
      const totals: Record<string, number> = {};
      for (const r of list) for (const [op, ms] of Object.entries(r.spanTotals ?? {})) totals[op] = (totals[op] ?? 0) + ms;
      const top = Object.entries(totals).sort((a, b) => b[1] - a[1])[0];
      const traced = list.filter((r) => r.spanTotals).length;
      return {
        name,
        count: list.length,
        p50: percentile(d, 50),
        p95: percentile(d, 95),
        avg: Math.round(d.reduce((a, b) => a + b, 0) / d.length),
        errors: list.filter((r) => Number(r.status) >= 500).length,
        topOp: top?.[0] ?? null,
        topOpShare: top && traced ? Math.round((top[1] / list.filter((r) => r.spanTotals).reduce((a, r) => a + r.durationMs, 0)) * 100) : null,
      };
    })
    .sort((a, b) => b.p95 - a.p95);
}

export async function endpointSummary(workspaceId: string | null | undefined, projectId: string, q: { from?: string; to?: string; appId?: string; environmentId?: string }) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: toOrgOid(orgId), projectId: new mongoose.Types.ObjectId(projectId) };
  if (q.appId && mongoose.Types.ObjectId.isValid(q.appId)) filter.appId = new mongoose.Types.ObjectId(q.appId);
  if (q.environmentId && mongoose.Types.ObjectId.isValid(q.environmentId)) filter.environmentId = new mongoose.Types.ObjectId(q.environmentId);
  filter.timestamp = { $gte: q.from ? new Date(q.from) : new Date(Date.now() - 86_400_000), ...(q.to ? { $lte: new Date(q.to) } : {}) };
  const rows = (await MonitorTransaction.find(filter).sort({ timestamp: -1 }).limit(5000).select('name durationMs status spanTotals').lean()) as unknown as Row[];
  return summarizeEndpoints(rows);
}
