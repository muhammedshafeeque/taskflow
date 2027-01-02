import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { monitorApi, type MonitorSecurityFlag, type MonitorSecurityOverview } from '../../lib/api';
import { useMonitorWorkspace } from './monitorWorkspaceContext';
import { monitorInputClass } from './MonitorWorkspace';
import { ModuleHeader } from '../../components/moduleKit';
import SectionCard from '../../components/SectionCard';
import { useLoad } from '../../lib/useLoad';

const KIND_LABEL: Record<MonitorSecurityFlag['kind'], string> = {
  failed_logins_user: 'Failed logins for one user',
  failed_logins_ip: 'Failed logins from one IP',
  new_country: 'Sign-in from a new country',
  new_ip_range: 'Sign-in from a new IP range',
  http_denied_burst: 'Burst of 401 or 403',
};

const RANGES = [
  { hours: 24, label: 'Last day' },
  { hours: 24 * 7, label: 'Last week' },
  { hours: 24 * 30, label: 'Last 30 days' },
];

/** Security view (AUT-434): failed logins, new sign-in locations and 401/403 bursts flagged per client app. */
export default function MonitorSecurity() {
  const { token, user } = useAuth();
  const { projectId, project, apps } = useMonitorWorkspace();
  const canManage = canAny(user, 'taskflow.monitor.alert.manage');
  const [hours, setHours] = useState(24);
  const [appId, setAppId] = useState('');
  const [showDismissed, setShowDismissed] = useState(false);
  const [data, setData] = useState<MonitorSecurityOverview | null>(null);
  const [msg, setMsg] = useState('');

  const { reload } = useLoad(token && projectId ? `${token}|${projectId}|security|${hours}|${appId}` : null, async (active) => {
    const r = await monitorApi.security(projectId, token!, { hours: String(hours), appId: appId || undefined });
    if (active() && r.success && r.data) setData(r.data);
  });

  const flags = (data?.flags ?? []).filter((f) => showDismissed || f.status === 'open');
  const d = data?.defaults;

  return (
    <div className="w-full animate-fade-in space-y-5 px-4 py-8 sm:px-6 lg:px-8">
      <ModuleHeader
        eyebrow={project?.key ?? 'Monitor'}
        title="Security"
        subtitle="Repeated failed logins, sign-ins from new places and bursts of 401 or 403 in your client apps."
        accent="#f43f5e"
      />
      <div className="flex flex-wrap items-center gap-3 text-[12px]">
        {RANGES.map((r) => (
          <button key={r.hours} type="button" className={r.hours === hours ? 'font-semibold text-cyan-300' : 'text-[color:var(--text-muted)]'} onClick={() => setHours(r.hours)}>
            {r.label}
          </button>
        ))}
        <select className={`${monitorInputClass} w-48`} value={appId} onChange={(e) => setAppId(e.target.value)} aria-label="App">
          <option value="">All apps</option>
          {apps.map((a) => (
            <option key={a._id} value={a._id}>
              {a.name}
            </option>
          ))}
        </select>
      </div>
      <SectionCard title="By app" description="Sign-in events the apps sent in this period.">
        {!data || data.apps.length === 0 ? (
          <p className="py-3 text-[12px] text-[color:var(--text-muted)]">No apps yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[12px]">
              <thead className="text-[color:var(--text-muted)]">
                <tr>
                  <th className="py-1 pr-3 font-medium">App</th>
                  <th className="py-1 pr-3 font-medium">Logins</th>
                  <th className="py-1 pr-3 font-medium">Failed logins</th>
                  <th className="py-1 pr-3 font-medium">Password resets</th>
                  <th className="py-1 pr-3 font-medium">Open flags</th>
                </tr>
              </thead>
              <tbody>
                {data.apps.map((a) => (
                  <tr key={a.appId} className="border-t border-[color:var(--border-subtle)]">
                    <td className="py-1 pr-3">{a.app}</td>
                    <td className="py-1 pr-3 tabular-nums">{a.logins}</td>
                    <td className="py-1 pr-3 tabular-nums">{a.failedLogins}</td>
                    <td className="py-1 pr-3 tabular-nums">{a.passwordResets}</td>
                    <td className={`py-1 pr-3 tabular-nums ${a.openFlags ? 'text-rose-400' : ''}`}>{a.openFlags}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>
      <SectionCard
        title="Flagged activity"
        description={
          d
            ? `Flagged at ${d.failedLoginsPerUser.count} failed logins for a user or ${d.failedLoginsPerIp.count} from an IP in ${d.failedLoginsPerIp.windowMinutes} minutes, ${d.deniedPerIp.count} responses of 401 or 403 to an IP in ${d.deniedPerIp.windowMinutes} minutes, and a sign-in from a country or IP range the user hasn't used. Alert rules set their own thresholds.`
            : undefined
        }
      >
        <label className="mb-3 flex items-center gap-2 text-[12px]">
          <input type="checkbox" checked={showDismissed} onChange={(e) => setShowDismissed(e.target.checked)} />
          Show dismissed
        </label>
        {flags.length === 0 ? (
          <p className="py-3 text-[12px] text-[color:var(--text-muted)]">Nothing flagged in this period.</p>
        ) : (
          <ul className="space-y-2">
            {flags.map((f) => (
              <li key={f._id} className="rounded-lg border border-[color:var(--border-subtle)] px-3 py-2 text-[12px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className={`font-medium ${f.status === 'open' ? 'text-rose-300' : 'text-[color:var(--text-muted)]'}`}>{KIND_LABEL[f.kind] ?? f.kind}</span>
                  {canManage && token && (
                    <button
                      type="button"
                      className="text-cyan-300"
                      onClick={() =>
                        monitorApi.setSecurityFlag(projectId, f._id, f.status === 'open' ? 'dismissed' : 'open', token).then((r) => {
                          setMsg(r.success ? '' : r.message || 'Could not change the flag');
                          if (r.success) reload();
                        })
                      }
                    >
                      {f.status === 'open' ? 'Dismiss' : 'Open again'}
                    </button>
                  )}
                </div>
                <p className="mt-1">{f.detail}</p>
                <p className="mt-1 text-[11px] text-[color:var(--text-muted)]">
                  {f.app} · {f.userId ? `user ${f.userId} · ` : ''}
                  {f.ip ? `IP ${f.ip} · ` : ''}
                  {f.country ? `${f.country} · ` : ''}
                  {f.count} time{f.count === 1 ? '' : 's'} · last {new Date(f.lastAt).toLocaleString()}
                </p>
              </li>
            ))}
          </ul>
        )}
        {msg && <p className="mt-2 text-[12px] text-rose-400">{msg}</p>}
      </SectionCard>
      <SectionCard title="IPs with the most failed logins">
        {!data || data.topFailingIps.length === 0 ? (
          <p className="py-3 text-[12px] text-[color:var(--text-muted)]">No failed logins with an IP in this period.</p>
        ) : (
          <ul className="space-y-1 text-[12px]">
            {data.topFailingIps.map((t) => (
              <li key={`${t.appId}|${t.ip}`}>
                <span className="font-mono">{t.ip}</span>{' '}
                <span className="text-[color:var(--text-muted)]">
                  {t.app} · {t.failures} failed · {t.users} user{t.users === 1 ? '' : 's'} · last {new Date(t.last).toLocaleString()}
                </span>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
      <SectionCard title="Sending sign-in events" description="From the app's server, with its Monitor key. Send the caller's ip on incoming HTTP calls to catch 401 and 403 bursts.">
        <pre className="overflow-x-auto rounded-lg bg-black/30 p-3 text-[11px]">{`POST /api/monitor/ingest/auth
x-monitor-key: <app key>
{ "event": "login_failure", "userId": "asha@example.com", "ip": "203.0.113.9", "userAgent": "...", "country": "IN" }

# event is login_success, login_failure or password_reset.
# Or send a custom event named auth.login_failure with the same fields in props.`}</pre>
      </SectionCard>
    </div>
  );
}
