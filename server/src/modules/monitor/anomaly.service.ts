import mongoose from 'mongoose';
import { MonitorAlertRule, MonitorApp, MonitorErrorEvent, MonitorHourlyStat, MonitorHttpCall } from './monitor.models';
import { evaluateMonitorAlerts } from './alert.service';
import { CoreCompanySettings } from '../core/models/coreCompanySettings.model';
import { isValidTimeZone } from '../issues/recurring/recurrenceSchedule';

/**
 * Anomaly detection (AUT-427). Each hour Monitor stores every app's totals for the hour (requests, errors, failed
 * HTTP calls, average duration). Its baseline for an hour is the same hour on the same weekday in earlier weeks, or,
 * while fewer than three of those exist, the same hour on the previous days. The `anomaly` trigger fires when an hour
 * is far outside its baseline (a spike or a drop), once the app has a learning period (7 days by default) behind it.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export type AnomalyMetric = 'requests' | 'errors' | 'failedHttp' | 'avgDurationMs';
export const ANOMALY_METRICS: AnomalyMetric[] = ['requests', 'errors', 'failedHttp', 'avgDurationMs'];
export type Sensitivity = 'low' | 'medium' | 'high';
const K: Record<Sensitivity, number> = { low: 4, medium: 3, high: 2 };
/** Below these, a change is too small to matter (a spike of 3 errors is not news). */
const MIN_VALUE: Record<AnomalyMetric, number> = { requests: 20, errors: 5, failedHttp: 5, avgDurationMs: 200 };

export const METRIC_LABEL: Record<AnomalyMetric, string> = {
  requests: 'requests',
  errors: 'errors',
  failedHttp: 'failed HTTP calls',
  avgDurationMs: 'average response time',
};

export function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** Median and a robust spread (MAD scaled to match a standard deviation), with a floor so a flat history still works. */
export function baseline(values: number[]) {
  const med = median(values);
  const mad = median(values.map((v) => Math.abs(v - med))) * 1.4826;
  return { median: med, spread: Math.max(mad, med * 0.1, 1), samples: values.length };
}

export type Verdict = { anomalous: false } | { anomalous: true; direction: 'spike' | 'drop'; ratio: number; expected: number };

export function judge(value: number, history: number[], metric: AnomalyMetric, sensitivity: Sensitivity, direction: 'both' | 'spike' | 'drop' = 'both'): Verdict {
  if (history.length < 3) return { anomalous: false };
  const b = baseline(history);
  const k = K[sensitivity] ?? 3;
  const ratio = b.median > 0 ? value / b.median : value > 0 ? Infinity : 1;
  if (direction !== 'drop' && value >= MIN_VALUE[metric] && value > b.median + k * b.spread && ratio >= 1.5) {
    return { anomalous: true, direction: 'spike', ratio, expected: b.median };
  }
  // Drops only matter for traffic, and only when there is normally enough of it.
  if (direction !== 'spike' && metric === 'requests' && b.median >= MIN_VALUE.requests && value < b.median - k * b.spread && ratio <= 0.5) {
    return { anomalous: true, direction: 'drop', ratio, expected: b.median };
  }
  return { anomalous: false };
}

function localParts(ms: number, tz: string) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', weekday: 'long', hour: 'numeric' });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { weekday: String(p.weekday), hour: Number(p.hour) % 24 };
}

/** "errors are 6x the normal for a Tuesday at 3 PM" */
export function describe(metric: AnomalyMetric, value: number, v: Extract<Verdict, { anomalous: true }>, hourStart: Date, tz: string) {
  const { weekday, hour } = localParts(hourStart.getTime(), tz);
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  const when = `a ${weekday} at ${h12} ${hour < 12 ? 'AM' : 'PM'}`;
  const unit = metric === 'avgDurationMs' ? ' ms' : '';
  const shown = (n: number) => `${Math.round(n)}${unit}`;
  if (v.direction === 'drop') {
    return `${METRIC_LABEL[metric]} dropped to ${shown(value)}, ${Math.round((1 - v.ratio) * 100)}% below the normal ${shown(v.expected)} for ${when}`;
  }
  const times = Number.isFinite(v.ratio) ? `${v.ratio >= 10 ? Math.round(v.ratio) : Math.round(v.ratio * 10) / 10}x` : 'far above';
  return `${METRIC_LABEL[metric]} are ${times} the normal for ${when} (${shown(value)} against about ${shown(v.expected)})`;
}

/** The hours to compare with: the same hour in earlier weeks, or the same hour on earlier days. */
export function comparisonHours(hourStart: Date, weeks = 8, days = 14) {
  const byWeek = Array.from({ length: weeks }, (_, i) => new Date(hourStart.getTime() - (i + 1) * 7 * DAY));
  const byDay = Array.from({ length: days }, (_, i) => new Date(hourStart.getTime() - (i + 1) * DAY));
  return { byWeek, byDay };
}

async function companyTz(orgId: unknown): Promise<string> {
  const s = await CoreCompanySettings.findOne({ taskflowOrganizationId: orgId }).select('timezone').lean();
  const tz = (s as { timezone?: string } | null)?.timezone;
  return tz && isValidTimeZone(tz) ? tz : 'UTC';
}

/** Totals for one app and hour. */
async function hourTotals(appId: mongoose.Types.ObjectId, from: Date) {
  const to = new Date(from.getTime() + HOUR);
  const [errors, http] = await Promise.all([
    MonitorErrorEvent.countDocuments({ appId, timestamp: { $gte: from, $lt: to } }),
    MonitorHttpCall.aggregate<{ requests: number; failed: number; avg: number | null }>([
      { $match: { appId, timestamp: { $gte: from, $lt: to } } },
      { $group: { _id: null, requests: { $sum: 1 }, failed: { $sum: { $cond: [{ $gte: ['$status', 500] }, 1, 0] } }, avg: { $avg: '$durationMs' } } },
    ]),
  ]);
  return { errors, requests: http[0]?.requests ?? 0, failedHttp: http[0]?.failed ?? 0, avgDurationMs: Math.round(http[0]?.avg ?? 0) };
}

type Rule = { _id: unknown; projectId: unknown; appId?: unknown; conditions?: Record<string, unknown> };

/**
 * Stores the last complete hour for each app that has an anomaly rule, then checks it against its baseline.
 * Safe to call often: an hour is stored and checked once.
 */
export async function runAnomalyCheck(now = new Date()) {
  const rules = (await MonitorAlertRule.find({ enabled: true, trigger: 'anomaly' }).select('projectId appId conditions taskflowOrganizationId').lean()) as unknown as Array<Rule & { taskflowOrganizationId: unknown }>;
  if (!rules.length) return;
  const hourStart = new Date(Math.floor(now.getTime() / HOUR) * HOUR - HOUR);
  const projectIds = [...new Set(rules.map((r) => String(r.projectId)))];
  const apps = await MonitorApp.find({ projectId: { $in: projectIds }, revokedAt: { $exists: false } }).select('projectId environmentId taskflowOrganizationId createdAt').lean();
  for (const app of apps) {
    const claim = await MonitorHourlyStat.updateOne(
      { appId: app._id, hourStart },
      { $setOnInsert: { taskflowOrganizationId: app.taskflowOrganizationId, projectId: app.projectId, appId: app._id, hourStart, checked: false } },
      { upsert: true }
    );
    if (!claim.upsertedCount) continue;
    const totals = await hourTotals(app._id as mongoose.Types.ObjectId, hourStart);
    await MonitorHourlyStat.updateOne({ appId: app._id, hourStart }, { $set: { ...totals, checked: true } });

    const appRules = rules.filter((r) => String(r.projectId) === String(app.projectId) && (!r.appId || String(r.appId) === String(app._id)));
    if (!appRules.length) continue;
    const first = await MonitorHourlyStat.findOne({ appId: app._id }).sort({ hourStart: 1 }).select('hourStart').lean();
    const { byWeek, byDay } = comparisonHours(hourStart);
    const history = await MonitorHourlyStat.find({ appId: app._id, hourStart: { $in: [...byWeek, ...byDay] }, checked: true }).lean();
    const weekly = history.filter((h) => byWeek.some((d) => d.getTime() === new Date(h.hourStart).getTime()));
    const pool = weekly.length >= 3 ? weekly : history.filter((h) => byDay.some((d) => d.getTime() === new Date(h.hourStart).getTime()));
    const tz = await companyTz(app.taskflowOrganizationId);

    const fired = new Set<string>();
    for (const rule of appRules) {
      const c = rule.conditions ?? {};
      const learningDays = Math.max(1, Number(c.learningDays ?? 7));
      if (!first || hourStart.getTime() - new Date(first.hourStart).getTime() < learningDays * DAY) continue;
      const metrics = (Array.isArray(c.anomalyMetrics) && c.anomalyMetrics.length ? c.anomalyMetrics : ANOMALY_METRICS).filter((m): m is AnomalyMetric =>
        ANOMALY_METRICS.includes(m as AnomalyMetric)
      );
      const sensitivity = (['low', 'medium', 'high'].includes(String(c.sensitivity)) ? c.sensitivity : 'medium') as Sensitivity;
      const direction = (['spike', 'drop'].includes(String(c.anomalyDirection)) ? c.anomalyDirection : 'both') as 'both' | 'spike' | 'drop';
      for (const metric of metrics) {
        const value = totals[metric];
        const v = judge(value, pool.map((h) => Number((h as unknown as Record<string, unknown>)[metric] ?? 0)), metric, sensitivity, direction);
        if (!v.anomalous) continue;
        const key = `${metric}:${v.direction}:${sensitivity}`;
        if (fired.has(key)) continue;
        fired.add(key);
        evaluateMonitorAlerts({
          kind: 'anomaly',
          orgId: String(app.taskflowOrganizationId),
          projectId: String(app.projectId),
          environmentId: String(app.environmentId),
          appId: String(app._id),
          fields: {
            metric,
            direction: v.direction,
            sensitivity,
            value: String(value),
            expected: String(Math.round(v.expected)),
            hourStart: hourStart.toISOString(),
            message: describe(metric, value, v, hourStart, tz),
          },
        });
      }
    }
  }
}
