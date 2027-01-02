import mongoose from 'mongoose';
import { requireWorkspaceId, toOrgOid } from '../crm/crmWorkspace';
import { MonitorVital } from './monitor.models';
import { assertProjectInWorkspace } from './setup.service';
import { endpointName } from '../../shared/monitorTracing';
import { percentile } from './tracing.service';

/**
 * Real user monitoring (AUT-429). Vitals and page loads carry the page route, device type, browser and connection,
 * so the page-performance view can list pages by p75 load time and vitals with good / needs improvement / poor
 * shares, filtered by device, browser and release.
 */

export const RUM_VITALS = ['lcp', 'inp', 'cls', 'ttfb', 'fcp', 'load'] as const;
export type RumVital = (typeof RUM_VITALS)[number];

/** Google's thresholds for good and poor (load uses 3 s and 6 s). */
export const THRESHOLDS: Record<RumVital, [number, number]> = {
  lcp: [2500, 4000],
  inp: [200, 500],
  cls: [0.1, 0.25],
  ttfb: [800, 1800],
  fcp: [1800, 3000],
  load: [3000, 6000],
};

export type Rating = 'good' | 'needs_improvement' | 'poor';

export function rate(name: RumVital, value: number): Rating {
  const [good, poor] = THRESHOLDS[name];
  return value <= good ? 'good' : value <= poor ? 'needs_improvement' : 'poor';
}

/** The route of a page without its query, hash or ids: /courses/6b38…/videos?x=1 → /courses/:id/videos. */
export function pageRoute(raw: unknown): string | undefined {
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  let path = s;
  try {
    path = new URL(s, 'http://x').pathname;
  } catch {
    path = s.split(/[?#]/)[0];
  }
  return endpointName(path).slice(0, 300) || '/';
}

export function deviceFromUserAgent(ua: string): 'mobile' | 'tablet' | 'desktop' | 'unknown' {
  if (!ua) return 'unknown';
  if (/iPad|Tablet|PlayBook|Silk|(Android(?!.*Mobile))/i.test(ua)) return 'tablet';
  if (/Mobi|iPhone|iPod|Android|BlackBerry|Opera Mini|IEMobile/i.test(ua)) return 'mobile';
  return 'desktop';
}

export function browserFromUserAgent(ua: string): string {
  if (!ua) return 'unknown';
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/SamsungBrowser/.test(ua)) return 'Samsung Internet';
  if (/Firefox\//.test(ua)) return 'Firefox';
  if (/Chrome\/|CriOS/.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Other';
}

/** The context a vital is stored with. */
export function vitalContext(body: Record<string, unknown>) {
  const ua = String(body.userAgent ?? '').slice(0, 500);
  const device = ['mobile', 'tablet', 'desktop'].includes(String(body.device)) ? String(body.device) : deviceFromUserAgent(ua);
  const connection = body.connection ? String(body.connection).slice(0, 20) : undefined;
  return { page: pageRoute(body.page), device, browser: body.browser ? String(body.browser).slice(0, 40) : browserFromUserAgent(ua), connection };
}

type Filter = { device?: string; browser?: string; release?: string; from?: string; to?: string; appId?: string; environmentId?: string };

type VitalRow = { name: RumVital; value: number; page?: string };

/** Pages by p75 load time (or LCP when no load time was sent), with each vital's p75 and rating shares. */
export function summarizePages(rows: VitalRow[]) {
  const pages = new Map<string, VitalRow[]>();
  for (const r of rows) {
    const p = r.page || '(unknown page)';
    pages.set(p, [...(pages.get(p) ?? []), r]);
  }
  return [...pages.entries()]
    .map(([page, list]) => {
      const vitals: Partial<Record<RumVital, { p75: number; count: number; good: number; needsImprovement: number; poor: number }>> = {};
      for (const name of RUM_VITALS) {
        const values = list.filter((r) => r.name === name).map((r) => r.value).sort((a, b) => a - b);
        if (!values.length) continue;
        const ratings = values.map((v) => rate(name, v));
        const share = (x: Rating) => Math.round((ratings.filter((r) => r === x).length / values.length) * 100);
        vitals[name] = { p75: percentile(values, 75), count: values.length, good: share('good'), needsImprovement: share('needs_improvement'), poor: share('poor') };
      }
      const samples = Math.max(...Object.values(vitals).map((v) => v!.count), 0);
      return { page, samples, vitals };
    })
    .sort((a, b) => (b.vitals.load?.p75 ?? b.vitals.lcp?.p75 ?? 0) - (a.vitals.load?.p75 ?? a.vitals.lcp?.p75 ?? 0));
}

export async function pagePerformance(workspaceId: string | null | undefined, projectId: string, q: Filter) {
  const orgId = requireWorkspaceId(workspaceId);
  await assertProjectInWorkspace(projectId, orgId);
  const filter: Record<string, unknown> = { taskflowOrganizationId: toOrgOid(orgId), projectId: new mongoose.Types.ObjectId(projectId) };
  if (q.device) filter.device = q.device;
  if (q.browser) filter.browser = q.browser;
  if (q.release) filter.release = q.release;
  if (q.appId && mongoose.Types.ObjectId.isValid(q.appId)) filter.appId = new mongoose.Types.ObjectId(q.appId);
  if (q.environmentId && mongoose.Types.ObjectId.isValid(q.environmentId)) filter.environmentId = new mongoose.Types.ObjectId(q.environmentId);
  filter.timestamp = { $gte: q.from ? new Date(q.from) : new Date(Date.now() - 7 * 86_400_000), ...(q.to ? { $lte: new Date(q.to) } : {}) };
  const [rows, devices, browsers, releases] = await Promise.all([
    MonitorVital.find(filter).sort({ timestamp: -1 }).limit(20_000).select('name value page').lean(),
    MonitorVital.distinct('device', { projectId: filter.projectId }),
    MonitorVital.distinct('browser', { projectId: filter.projectId }),
    MonitorVital.distinct('release', { projectId: filter.projectId }),
  ]);
  return {
    pages: summarizePages(rows as unknown as VitalRow[]).slice(0, 200),
    filters: { devices: devices.filter(Boolean), browsers: browsers.filter(Boolean), releases: releases.filter(Boolean).slice(-50) },
    thresholds: THRESHOLDS,
  };
}
