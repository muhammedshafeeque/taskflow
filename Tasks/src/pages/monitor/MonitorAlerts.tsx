import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { monitorApi, type MonitorAlertDelivery, type MonitorAlertRule } from '../../lib/api';
import { monitorInputClass } from './MonitorWorkspace';
import { useMonitorWorkspace } from './monitorWorkspaceContext';
import { ModuleHeader, StatusPill } from '../../components/moduleKit';
import SectionCard from '../../components/SectionCard';
import OnCallCard from '../../components/monitor/OnCallCard';
import WhatsappAlertsCard from '../../components/monitor/WhatsappAlertsCard';

const TRIGGERS: Array<{ id: MonitorAlertRule['trigger']; label: string; hint: string }> = [
  { id: 'error_new', label: 'New error group', hint: 'First time this stack fingerprint is seen' },
  { id: 'error_spike', label: 'Error spike', hint: 'Too many errors in a time window' },
  { id: 'log_level', label: 'Log level', hint: 'error / fatal / warn (configurable)' },
  { id: 'http_status', label: 'HTTP status', hint: 'Status code in a range (default 500–599)' },
  { id: 'transaction_slow', label: 'Slow transaction', hint: 'Duration above a millisecond threshold' },
  { id: 'vital_threshold', label: 'Web vital', hint: 'LCP / INP / CLS / TTFB above a value' },
  { id: 'uptime_down', label: 'Uptime down', hint: 'Failed platform ping (optional streak)' },
  { id: 'event_name', label: 'Custom event', hint: 'Named analytics event' },
  { id: 'new_release', label: 'New release', hint: 'First time a version is ingested' },
  { id: 'heartbeat_missed', label: 'Job heartbeat late or failed', hint: 'A heartbeat ping is later than its grace period or a job reports a failure; also says when pings resume' },
  { id: 'anomaly', label: 'Unusual traffic, errors or speed', hint: 'An hour far from this app’s normal for that weekday and hour (after 7 days of learning)' },
  { id: 'server_metric', label: 'Server disk, CPU or memory high', hint: 'Disk above a percent, or CPU or memory above a percent for N minutes' },
  { id: 'server_silent', label: 'Server stopped reporting', hint: 'The monitor agent has not reported for N minutes; also says when it is back' },
  { id: 'security_failed_logins', label: 'Repeated failed logins', hint: 'Failed logins for one user or from one IP within a window (apps send sign-in events to /ingest/auth)' },
  { id: 'security_new_location', label: 'Sign-in from a new country or IP range', hint: 'A user who has signed in before signs in from a country or IP range they have not used' },
  { id: 'security_http_burst', label: 'Burst of 401 or 403 from one IP', hint: 'Incoming calls answered 401 or 403 to one IP within a window (send the caller ip on incoming HTTP calls)' },
  { id: 'cert_expiry', label: 'Certificate or domain expiry', hint: 'Days before an uptime check’s SSL certificate or domain expires, and when the certificate is invalid' },
];

const emptyForm = () => ({
  name: '',
  enabled: true,
  trigger: 'error_new' as MonitorAlertRule['trigger'],
  environmentId: '',
  appId: '',
  recipients: '',
  emailOn: true,
  whatsappOn: false,
  groupingOn: true,
  summaryMinutes: '60',
  autoTicketOn: false,
  autoTicketMin: '10',
  cooldownMinutes: '15',
  subjectTemplate: '[Monitor] {{project}} · {{trigger}}',
  bodyTemplate: '',
  logLevels: 'error,fatal',
  messageContains: '',
  minCount: '10',
  windowMinutes: '5',
  httpStatusMin: '500',
  httpStatusMax: '599',
  durationMs: '2000',
  vitalName: 'lcp',
  vitalGte: '2500',
  vitalPage: '',
  eventName: '',
  uptimeFailStreak: '1',
  expiryDays: '30,14,7,1',
  expirySsl: true,
  expiryDomain: true,
  alertInvalid: true,
  metric: 'disk',
  thresholdPercent: '90',
  forMinutes: '5',
  silentMinutes: '5',
  sensitivity: 'medium',
  anomalyDirection: 'both',
  anomalyMetrics: 'requests,errors,failedHttp,avgDurationMs',
  learningDays: '7',
  failedPer: 'both',
  failedMin: '5',
  failedWindow: '10',
  locationCountry: true,
  locationRange: true,
  deniedMin: '30',
  deniedWindow: '5',
});

type FormState = ReturnType<typeof emptyForm>;

function conditionsFromForm(f: FormState): Record<string, unknown> {
  return {
    logLevels: f.logLevels.split(/[,\s]+/).filter(Boolean),
    messageContains: f.messageContains,
    minCount: Number(f.minCount),
    windowMinutes: Number(f.windowMinutes),
    httpStatusMin: Number(f.httpStatusMin),
    httpStatusMax: Number(f.httpStatusMax),
    durationMs: Number(f.durationMs),
    vitalName: f.vitalName,
    vitalGte: Number(f.vitalGte),
    page: f.vitalPage.trim(),
    eventName: f.eventName,
    uptimeFailStreak: Number(f.uptimeFailStreak),
    expiryDays: f.expiryDays.split(/[,\s]+/).map(Number).filter((n) => Number.isFinite(n) && n > 0),
    expiryKinds: [f.expirySsl ? 'ssl' : '', f.expiryDomain ? 'domain' : ''].filter(Boolean),
    alertInvalid: f.alertInvalid,
    metric: f.metric,
    thresholdPercent: Number(f.thresholdPercent),
    forMinutes: Number(f.forMinutes),
    silentMinutes: Number(f.silentMinutes),
    sensitivity: f.sensitivity,
    anomalyDirection: f.anomalyDirection,
    anomalyMetrics: f.anomalyMetrics.split(',').filter(Boolean),
    learningDays: Number(f.learningDays),
    // Security triggers keep their own count and window (AUT-434).
    ...(f.trigger === 'security_failed_logins' ? { per: f.failedPer, minCount: Number(f.failedMin), windowMinutes: Number(f.failedWindow) } : {}),
    ...(f.trigger === 'security_http_burst' ? { minCount: Number(f.deniedMin), windowMinutes: Number(f.deniedWindow), statuses: [401, 403] } : {}),
    locationKinds: [f.locationCountry ? 'country' : '', f.locationRange ? 'ip_range' : ''].filter(Boolean),
  };
}

function formFromRule(rule: MonitorAlertRule): FormState {
  const c = rule.conditions ?? {};
  return {
    name: rule.name,
    enabled: rule.enabled !== false,
    trigger: rule.trigger,
    environmentId: typeof rule.environmentId === 'string' ? rule.environmentId : '',
    appId: typeof rule.appId === 'string' ? rule.appId : '',
    recipients: (rule.recipients ?? []).join(', '),
    emailOn: rule.channels?.email !== false,
    whatsappOn: rule.channels?.whatsapp === true,
    groupingOn: rule.grouping?.enabled !== false,
    summaryMinutes: String(rule.grouping?.summaryMinutes ?? 60),
    autoTicketOn: rule.autoTicket?.enabled === true,
    autoTicketMin: String(rule.autoTicket?.minCount ?? 10),
    cooldownMinutes: String(rule.cooldownMinutes ?? 15),
    subjectTemplate: rule.subjectTemplate || '[Monitor] {{project}} · {{trigger}}',
    bodyTemplate: rule.bodyTemplate || '',
    logLevels: Array.isArray(c.logLevels) ? c.logLevels.join(',') : 'error,fatal',
    messageContains: String(c.messageContains ?? ''),
    minCount: String(c.minCount ?? 10),
    windowMinutes: String(c.windowMinutes ?? 5),
    httpStatusMin: String(c.httpStatusMin ?? 500),
    httpStatusMax: String(c.httpStatusMax ?? 599),
    durationMs: String(c.durationMs ?? 2000),
    vitalName: String(c.vitalName ?? 'lcp'),
    vitalGte: String(c.vitalGte ?? 2500),
    vitalPage: String(c.page ?? ''),
    eventName: String(c.eventName ?? ''),
    uptimeFailStreak: String(c.uptimeFailStreak ?? 1),
    expiryDays: Array.isArray(c.expiryDays) && c.expiryDays.length ? c.expiryDays.join(',') : '30,14,7,1',
    expirySsl: !Array.isArray(c.expiryKinds) || c.expiryKinds.length === 0 || c.expiryKinds.includes('ssl'),
    expiryDomain: !Array.isArray(c.expiryKinds) || c.expiryKinds.length === 0 || c.expiryKinds.includes('domain'),
    alertInvalid: c.alertInvalid !== false,
    metric: String(c.metric ?? 'disk'),
    thresholdPercent: String(c.thresholdPercent ?? 90),
    forMinutes: String(c.forMinutes ?? 5),
    silentMinutes: String(c.silentMinutes ?? 5),
    sensitivity: String(c.sensitivity ?? 'medium'),
    anomalyDirection: String(c.anomalyDirection ?? 'both'),
    anomalyMetrics: Array.isArray(c.anomalyMetrics) && c.anomalyMetrics.length ? c.anomalyMetrics.join(',') : 'requests,errors,failedHttp,avgDurationMs',
    learningDays: String(c.learningDays ?? 7),
    failedPer: String(c.per ?? 'both'),
    failedMin: String(rule.trigger === 'security_failed_logins' ? (c.minCount ?? 5) : 5),
    failedWindow: String(rule.trigger === 'security_failed_logins' ? (c.windowMinutes ?? 10) : 10),
    locationCountry: !Array.isArray(c.locationKinds) || c.locationKinds.length === 0 || c.locationKinds.includes('country'),
    locationRange: !Array.isArray(c.locationKinds) || c.locationKinds.length === 0 || c.locationKinds.includes('ip_range'),
    deniedMin: String(rule.trigger === 'security_http_burst' ? (c.minCount ?? 30) : 30),
    deniedWindow: String(rule.trigger === 'security_http_burst' ? (c.windowMinutes ?? 5) : 5),
  };
}

function payload(f: FormState) {
  return {
    name: f.name,
    enabled: f.enabled,
    trigger: f.trigger,
    environmentId: f.environmentId || undefined,
    appId: f.appId || undefined,
    recipients: f.emailOn ? f.recipients : '',
    channels: { email: f.emailOn, whatsapp: f.whatsappOn },
    grouping: { enabled: f.groupingOn, summaryMinutes: Number(f.summaryMinutes) },
    autoTicket: { enabled: f.autoTicketOn && (f.trigger === 'error_new' || f.trigger === 'error_spike'), minCount: Number(f.autoTicketMin) },
    cooldownMinutes: Number(f.cooldownMinutes),
    subjectTemplate: f.subjectTemplate,
    bodyTemplate: f.bodyTemplate,
    conditions: conditionsFromForm(f),
  };
}

export default function MonitorAlerts() {
  const { token, user } = useAuth();
  const { projectId, project, envs, apps } = useMonitorWorkspace();
  const canManage = canAny(user, 'taskflow.monitor.alert.manage');
  const [rules, setRules] = useState<MonitorAlertRule[]>([]);
  const [deliveries, setDeliveries] = useState<MonitorAlertDelivery[]>([]);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(() => {
    if (!token || !projectId) return;
    Promise.all([monitorApi.listAlerts(projectId, token), monitorApi.alertDeliveries(projectId, token)]).then(([r, d]) => {
      if (r.success) setRules((r.data as MonitorAlertRule[]) ?? []);
      else setError(r.message || 'Could not load alert rules');
      if (d.success) setDeliveries((d.data as MonitorAlertDelivery[]) ?? []);
    });
  }, [token, projectId]);

  useEffect(() => {
    load();
  }, [load]);

  const save = () => {
    if (!token) return;
    setError('');
    setNotice('');
    const body = payload(form);
    const req = editingId
      ? monitorApi.updateAlert(projectId, editingId, body, token)
      : monitorApi.createAlert(projectId, body, token);
    req.then((res) => {
      if (!res.success) {
        setError(res.message || 'Could not save rule');
        return;
      }
      setForm(emptyForm());
      setEditingId(null);
      load();
    });
  };

  return (
    <div className="w-full animate-fade-in space-y-6 px-4 py-8 sm:px-6 lg:px-8">
      <ModuleHeader
        eyebrow="Alerts"
        title="Email and WhatsApp notifications"
        subtitle={`${project?.name ?? ''} · Rules fire automatically from ingest and uptime, by email and through the WhatsApp bot.`.trim()}
        accent="#f59e0b"
      />
      {projectId && <OnCallCard projectId={projectId} canManage={canManage} />}
      {projectId && <WhatsappAlertsCard projectId={projectId} />}
      {error && <p className="text-sm text-rose-400">{error}</p>}
      {notice && <p className="text-sm text-emerald-400">{notice}</p>}

      {canManage && token && (
        <SectionCard
          title={editingId ? 'Edit rule' : 'New rule'}
          description="Choose a trigger, optional filters, recipients, cooldown, and email copy. Placeholders: {{project}} {{trigger}} {{message}} {{app}} {{environment}} {{url}} {{status}} {{durationMs}} {{level}} {{release}} {{eventName}} {{vitalName}} {{vitalValue}} {{openUrl}}."
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block sm:col-span-2">
              <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Name</span>
              <input className={monitorInputClass} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <label className="block sm:col-span-2">
              <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Trigger</span>
              <select className={monitorInputClass} value={form.trigger} onChange={(e) => setForm({ ...form, trigger: e.target.value as FormState['trigger'] })}>
                {TRIGGERS.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
              <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">{TRIGGERS.find((t) => t.id === form.trigger)?.hint}</p>
            </label>
            <label className="block">
              <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Environment</span>
              <select className={monitorInputClass} value={form.environmentId} onChange={(e) => setForm({ ...form, environmentId: e.target.value })}>
                <option value="">Any</option>
                {envs.map((env) => (
                  <option key={env._id} value={env._id}>
                    {env.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">App</span>
              <select className={monitorInputClass} value={form.appId} onChange={(e) => setForm({ ...form, appId: e.target.value })}>
                <option value="">Any</option>
                {apps.map((app) => (
                  <option key={app._id} value={app._id}>
                    {app.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="flex flex-wrap gap-4 sm:col-span-2 text-[13px]">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={form.emailOn} onChange={(e) => setForm({ ...form, emailOn: e.target.checked })} /> Email
              </label>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={form.whatsappOn} onChange={(e) => setForm({ ...form, whatsappOn: e.target.checked })} /> WhatsApp (chats in WhatsApp alerts above)
              </label>
            </div>
            {form.emailOn && (
              <label className="block sm:col-span-2">
                <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Email recipients (comma-separated)</span>
                <input className={monitorInputClass} placeholder="ops@example.com, oncall@example.com" value={form.recipients} onChange={(e) => setForm({ ...form, recipients: e.target.value })} />
              </label>
            )}
            <label className="block">
              <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Cooldown (minutes)</span>
              <input className={monitorInputClass} value={form.cooldownMinutes} onChange={(e) => setForm({ ...form, cooldownMinutes: e.target.value })} />
            </label>
            <label className="flex items-end gap-2 pb-1">
              <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
              <span className="text-[13px]">Enabled</span>
            </label>
            <div className="flex flex-wrap items-center gap-3 sm:col-span-2 text-[13px]">
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={form.groupingOn} onChange={(e) => setForm({ ...form, groupingOn: e.target.checked })} />
                One alert per incident
              </label>
              {form.groupingOn && (
                <label className="flex items-center gap-1 text-[12px] text-[color:var(--text-muted)]">
                  then a summary every
                  <input className={`${monitorInputClass} w-16`} value={form.summaryMinutes} onChange={(e) => setForm({ ...form, summaryMinutes: e.target.value })} />
                  minutes while it goes on
                </label>
              )}
            </div>
            {(form.trigger === 'error_new' || form.trigger === 'error_spike') && (
              <div className="flex flex-wrap items-center gap-2 sm:col-span-2 text-[13px]">
                <label className="flex items-center gap-2">
                  <input type="checkbox" checked={form.autoTicketOn} onChange={(e) => setForm({ ...form, autoTicketOn: e.target.checked })} />
                  Raise a ticket in the linked project when a new error group reaches
                </label>
                <input className={`${monitorInputClass} w-20`} value={form.autoTicketMin} onChange={(e) => setForm({ ...form, autoTicketMin: e.target.value })} aria-label="Events before a ticket is raised" />
                <span className="text-[12px] text-[color:var(--text-muted)]">events</span>
              </div>
            )}
            {form.trigger === 'log_level' && (
              <label className="block sm:col-span-2">
                <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Log levels</span>
                <input className={monitorInputClass} value={form.logLevels} onChange={(e) => setForm({ ...form, logLevels: e.target.value })} />
              </label>
            )}
            {form.trigger === 'error_spike' && (
              <>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Min errors</span>
                  <input className={monitorInputClass} value={form.minCount} onChange={(e) => setForm({ ...form, minCount: e.target.value })} />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Window (minutes)</span>
                  <input className={monitorInputClass} value={form.windowMinutes} onChange={(e) => setForm({ ...form, windowMinutes: e.target.value })} />
                </label>
              </>
            )}
            {form.trigger === 'http_status' && (
              <>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Status min</span>
                  <input className={monitorInputClass} value={form.httpStatusMin} onChange={(e) => setForm({ ...form, httpStatusMin: e.target.value })} />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Status max</span>
                  <input className={monitorInputClass} value={form.httpStatusMax} onChange={(e) => setForm({ ...form, httpStatusMax: e.target.value })} />
                </label>
              </>
            )}
            {form.trigger === 'transaction_slow' && (
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Duration ≥ ms</span>
                <input className={monitorInputClass} value={form.durationMs} onChange={(e) => setForm({ ...form, durationMs: e.target.value })} />
              </label>
            )}
            {form.trigger === 'vital_threshold' && (
              <>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Vital</span>
                  <select className={monitorInputClass} value={form.vitalName} onChange={(e) => setForm({ ...form, vitalName: e.target.value })}>
                    <option value="lcp">LCP</option>
                    <option value="inp">INP</option>
                    <option value="cls">CLS</option>
                    <option value="ttfb">TTFB</option>
                    <option value="fcp">FCP</option>
                    <option value="load">Page load</option>
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Value ≥</span>
                  <input className={monitorInputClass} value={form.vitalGte} onChange={(e) => setForm({ ...form, vitalGte: e.target.value })} />
                </label>
                <label className="block sm:col-span-2">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Page (optional, e.g. /courses/:id or /courses/*)</span>
                  <input className={monitorInputClass} value={form.vitalPage} onChange={(e) => setForm({ ...form, vitalPage: e.target.value })} />
                </label>
              </>
            )}
            {form.trigger === 'event_name' && (
              <label className="block sm:col-span-2">
                <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Event name (blank = any)</span>
                <input className={monitorInputClass} value={form.eventName} onChange={(e) => setForm({ ...form, eventName: e.target.value })} />
              </label>
            )}
            {form.trigger === 'security_failed_logins' && (
              <>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Count failures for</span>
                  <select className={monitorInputClass} value={form.failedPer} onChange={(e) => setForm({ ...form, failedPer: e.target.value })}>
                    <option value="both">One user or one IP</option>
                    <option value="user">One user</option>
                    <option value="ip">One IP</option>
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Failed logins</span>
                  <input className={monitorInputClass} value={form.failedMin} onChange={(e) => setForm({ ...form, failedMin: e.target.value })} />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Window (minutes)</span>
                  <input className={monitorInputClass} value={form.failedWindow} onChange={(e) => setForm({ ...form, failedWindow: e.target.value })} />
                </label>
              </>
            )}
            {form.trigger === 'security_new_location' && (
              <div className="flex flex-wrap gap-3 sm:col-span-2 text-[13px]">
                <label className="flex items-center gap-1">
                  <input type="checkbox" checked={form.locationCountry} onChange={(e) => setForm({ ...form, locationCountry: e.target.checked })} />
                  New country
                </label>
                <label className="flex items-center gap-1">
                  <input type="checkbox" checked={form.locationRange} onChange={(e) => setForm({ ...form, locationRange: e.target.checked })} />
                  New IP range
                </label>
              </div>
            )}
            {form.trigger === 'security_http_burst' && (
              <>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">401 or 403 responses</span>
                  <input className={monitorInputClass} value={form.deniedMin} onChange={(e) => setForm({ ...form, deniedMin: e.target.value })} />
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Window (minutes)</span>
                  <input className={monitorInputClass} value={form.deniedWindow} onChange={(e) => setForm({ ...form, deniedWindow: e.target.value })} />
                </label>
              </>
            )}
            {form.trigger === 'anomaly' && (
              <>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Sensitivity</span>
                  <select className={monitorInputClass} value={form.sensitivity} onChange={(e) => setForm({ ...form, sensitivity: e.target.value })}>
                    <option value="low">Low (only big changes)</option>
                    <option value="medium">Medium</option>
                    <option value="high">High (smaller changes too)</option>
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Alert on</span>
                  <select className={monitorInputClass} value={form.anomalyDirection} onChange={(e) => setForm({ ...form, anomalyDirection: e.target.value })}>
                    <option value="both">Spikes and traffic drops</option>
                    <option value="spike">Spikes only</option>
                    <option value="drop">Traffic drops only</option>
                  </select>
                </label>
                <div className="flex flex-wrap gap-3 sm:col-span-2 text-[13px]">
                  {([
                    ['requests', 'Requests'],
                    ['errors', 'Errors'],
                    ['failedHttp', 'Failed HTTP calls'],
                    ['avgDurationMs', 'Average response time'],
                  ] as const).map(([id, label]) => {
                    const list = form.anomalyMetrics.split(',').filter(Boolean);
                    return (
                      <label key={id} className="flex items-center gap-1">
                        <input
                          type="checkbox"
                          checked={list.includes(id)}
                          onChange={() => setForm({ ...form, anomalyMetrics: (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]).join(',') })}
                        />
                        {label}
                      </label>
                    );
                  })}
                </div>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Learning days</span>
                  <input className={monitorInputClass} value={form.learningDays} onChange={(e) => setForm({ ...form, learningDays: e.target.value })} />
                </label>
              </>
            )}
            {form.trigger === 'server_metric' && (
              <>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Metric</span>
                  <select className={monitorInputClass} value={form.metric} onChange={(e) => setForm({ ...form, metric: e.target.value })}>
                    <option value="disk">Disk</option>
                    <option value="cpu">CPU</option>
                    <option value="memory">Memory</option>
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Above %</span>
                  <input className={monitorInputClass} value={form.thresholdPercent} onChange={(e) => setForm({ ...form, thresholdPercent: e.target.value })} />
                </label>
                {form.metric !== 'disk' && (
                  <label className="block">
                    <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">For minutes</span>
                    <input className={monitorInputClass} value={form.forMinutes} onChange={(e) => setForm({ ...form, forMinutes: e.target.value })} />
                  </label>
                )}
              </>
            )}
            {form.trigger === 'server_silent' && (
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Silent for minutes</span>
                <input className={monitorInputClass} value={form.silentMinutes} onChange={(e) => setForm({ ...form, silentMinutes: e.target.value })} />
              </label>
            )}
            {form.trigger === 'cert_expiry' && (
              <>
                <label className="block">
                  <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Days before expiry</span>
                  <input className={monitorInputClass} value={form.expiryDays} onChange={(e) => setForm({ ...form, expiryDays: e.target.value })} />
                </label>
                <div className="flex flex-wrap items-end gap-3 pb-1 text-[13px]">
                  <label className="flex items-center gap-1">
                    <input type="checkbox" checked={form.expirySsl} onChange={(e) => setForm({ ...form, expirySsl: e.target.checked })} /> SSL certificate
                  </label>
                  <label className="flex items-center gap-1">
                    <input type="checkbox" checked={form.expiryDomain} onChange={(e) => setForm({ ...form, expiryDomain: e.target.checked })} /> Domain
                  </label>
                  <label className="flex items-center gap-1">
                    <input type="checkbox" checked={form.alertInvalid} onChange={(e) => setForm({ ...form, alertInvalid: e.target.checked })} /> Invalid certificate
                  </label>
                </div>
              </>
            )}
            {form.trigger === 'uptime_down' && (
              <label className="block">
                <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Fail streak</span>
                <input className={monitorInputClass} value={form.uptimeFailStreak} onChange={(e) => setForm({ ...form, uptimeFailStreak: e.target.value })} />
              </label>
            )}
            <label className="block sm:col-span-2">
              <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Message contains (optional)</span>
              <input className={monitorInputClass} value={form.messageContains} onChange={(e) => setForm({ ...form, messageContains: e.target.value })} />
            </label>
            <label className="block sm:col-span-2">
              <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Subject template</span>
              <input className={monitorInputClass} value={form.subjectTemplate} onChange={(e) => setForm({ ...form, subjectTemplate: e.target.value })} />
            </label>
            <label className="block sm:col-span-2">
              <span className="mb-1 block text-[11px] font-medium text-[color:var(--text-muted)]">Body template (optional plain text)</span>
              <textarea className={`${monitorInputClass} h-24 py-2`} value={form.bodyTemplate} onChange={(e) => setForm({ ...form, bodyTemplate: e.target.value })} />
            </label>
          </div>
          <div className="mt-4 flex gap-2">
            <button type="button" className="btn-primary btn-primary-sm" onClick={save}>
              {editingId ? 'Save changes' : 'Create rule'}
            </button>
            {editingId && (
              <button
                type="button"
                className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-1.5 text-[13px]"
                onClick={() => {
                  setEditingId(null);
                  setForm(emptyForm());
                }}
              >
                Cancel
              </button>
            )}
          </div>
        </SectionCard>
      )}

      <SectionCard title="Rules" description="Each rule is independent. Cooldown stops duplicate messages on every channel.">
        {rules.length === 0 ? (
          <p className="py-8 text-center text-[13px] text-[color:var(--text-muted)]">No alert rules yet.</p>
        ) : (
          <ul className="space-y-2">
            {rules.map((rule) => (
              <li
                key={rule._id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-3 py-2.5"
              >
                <div>
                  <p className="text-[13px] font-medium">
                    {rule.name}{' '}
                    <span className="ml-2 font-mono text-[11px] text-[color:var(--text-muted)]">{rule.trigger}</span>
                  </p>
                  <p className="text-[11px] text-[color:var(--text-muted)]">
                    {[(rule.channels?.email !== false ? (rule.recipients ?? []).join(', ') : ''), rule.channels?.whatsapp ? 'WhatsApp' : ''].filter(Boolean).join(' · ')} · cooldown {rule.cooldownMinutes}m · fired {rule.fireCount ?? 0}
                    {rule.heldBackCount ? ` · ${rule.heldBackCount} held back by grouping` : ''}
                    {rule.autoTicket?.enabled ? ` · tickets at ${rule.autoTicket.minCount ?? 10} events` : ''}
                    {rule.lastError ? ` · ${rule.lastError}` : ''}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <StatusPill label={rule.enabled ? 'On' : 'Off'} tone={rule.enabled ? 'green' : 'slate'} />
                  {canManage && token && (
                    <>
                      <button
                        type="button"
                        className="text-[12px] text-cyan-300"
                        onClick={() => {
                          setEditingId(rule._id);
                          setForm(formFromRule(rule));
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="text-[12px] text-cyan-300"
                        onClick={() =>
                          monitorApi.testAlert(projectId, rule._id, token).then((r) => {
                            if (r.success) setNotice('Test alert sent');
                            else setError(r.message || 'Test failed');
                            load();
                          })
                        }
                      >
                        Test
                      </button>
                      <button type="button" className="text-[12px] text-rose-400" onClick={() => monitorApi.deleteAlert(projectId, rule._id, token).then(load)}>
                        Delete
                      </button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      <SectionCard title="Recent deliveries" description="Last 100 sends for this project (kept ~30 days).">
        {deliveries.length === 0 ? (
          <p className="py-8 text-center text-[13px] text-[color:var(--text-muted)]">Nothing sent yet.</p>
        ) : (
          <ul className="space-y-2">
            {deliveries.map((row) => (
              <li key={row._id} className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-[12px]">
                <span className={row.ok ? 'text-emerald-400' : 'text-rose-400'}>{row.ok ? 'Sent' : 'Failed'}</span>
                {' · '}
                <span className="text-[color:var(--text-muted)]">{row.channel === 'whatsapp' ? 'WhatsApp' : 'Email'}</span>
                {' · '}
                {row.subject}
                {row.heldBack ? <span className="text-amber-400">{` · ${row.heldBack} held back by the hourly limit`}</span> : null}
                {row.stillHappening ? <span className="text-amber-400">{` · still happening, ${row.groupedCount ?? 0} held back by grouping`}</span> : null}
                <span className="block text-[11px] text-[color:var(--text-muted)]">
                  {(row.recipients ?? []).join(', ')} · {row.timestamp ? new Date(row.timestamp).toLocaleString() : ''}
                  {row.error ? ` · ${row.error}` : ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </div>
  );
}
