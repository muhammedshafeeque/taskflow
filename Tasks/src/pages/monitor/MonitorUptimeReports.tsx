import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { canAny } from '../../utils/moduleAccess';
import { monitorApi, type MonitorClientUptimeReport } from '../../lib/api';
import { monitorInputClass } from './MonitorWorkspace';
import { ModuleHeader } from '../../components/moduleKit';
import SectionCard from '../../components/SectionCard';
import { useLoad } from '../../lib/useLoad';
import { thisMonth } from './sloMonth';

const pct = (v: number | null) => (v == null ? 'No data' : `${Number(v.toFixed(3))}%`);

/** Monthly uptime report per client (AUT-431): every check of the projects linked to a CRM account, as a page, a PDF or an email. */
export default function MonitorUptimeReports() {
  const { token, user } = useAuth();
  const canSend = canAny(user, 'taskflow.monitor.uptime.manage');
  const [clients, setClients] = useState<Array<{ _id: string; name: string }>>([]);
  const [clientId, setClientId] = useState('');
  const [month, setMonth] = useState(thisMonth());
  const [report, setReport] = useState<MonitorClientUptimeReport | null>(null);
  const [to, setTo] = useState('');
  const [note, setNote] = useState('');
  const [msg, setMsg] = useState('');

  useLoad(token ? `${token}|uptime-clients` : null, async (active) => {
    const r = await monitorApi.uptimeReportClients(token!);
    if (active() && r.success && Array.isArray(r.data)) {
      setClients(r.data);
      if (r.data[0]) setClientId((c) => c || r.data![0]._id);
    }
  });
  useLoad(token && clientId ? `${token}|uptime-report|${clientId}|${month}` : null, async (active) => {
    const r = await monitorApi.clientUptimeReport(clientId, month, token!);
    if (!active()) return;
    setReport(r.success && r.data ? r.data : null);
    if (!r.success) setMsg(r.message || 'Could not load the report');
  });

  const send = async () => {
    if (!token || !clientId) return;
    const list = to.split(',').map((x) => x.trim()).filter(Boolean);
    if (!list.length) {
      setMsg('Add at least one email address');
      return;
    }
    const r = await monitorApi.emailClientUptimeReport(clientId, { to: list, month, ...(note.trim() ? { message: note.trim() } : {}) }, token);
    setMsg(r.success ? `Sent to ${list.join(', ')}` : r.message || 'Sending failed');
  };

  return (
    <div className="w-full animate-fade-in space-y-5 px-4 py-8 sm:px-6 lg:px-8">
      <ModuleHeader eyebrow="Monitor" title="Client uptime reports" subtitle="Uptime, incidents and downtime for each client's monitored projects, by month." accent="#34d399" />
      <SectionCard title="Report" description="A client's projects come from the CRM account set on each project.">
        {clients.length === 0 ? (
          <p className="py-6 text-center text-[13px] text-[color:var(--text-muted)]">No client has a monitored project yet. Link a project to a CRM account and connect it to Monitor.</p>
        ) : (
          <div className="flex flex-wrap items-center gap-2 text-[12px]">
            <select className={monitorInputClass} value={clientId} onChange={(e) => setClientId(e.target.value)} aria-label="Client">
              {clients.map((c) => (
                <option key={c._id} value={c._id}>
                  {c.name}
                </option>
              ))}
            </select>
            <input type="month" className={monitorInputClass} value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Month" />
            <button
              type="button"
              className="btn-primary btn-primary-sm"
              onClick={() => token && monitorApi.downloadClientUptimeReport(clientId, month, token).then((r) => !r.success && setMsg(r.message || 'Download failed'))}
            >
              Download PDF
            </button>
            {msg && <span className="text-[color:var(--text-muted)]">{msg}</span>}
          </div>
        )}
      </SectionCard>
      {report && (
        <>
          <SectionCard title={`${report.client.name}, ${report.month}`} description={report.ended ? `Times in ${report.timeZone}.` : `The month is still running, so these figures are so far. Times in ${report.timeZone}.`}>
            <div className="grid grid-cols-3 gap-3 text-center">
              <div>
                <p className="text-xl font-semibold">{pct(report.uptimePercent)}</p>
                <p className="text-[11px] text-[color:var(--text-muted)]">Uptime</p>
              </div>
              <div>
                <p className="text-xl font-semibold">{report.downMinutes} min</p>
                <p className="text-[11px] text-[color:var(--text-muted)]">Downtime</p>
              </div>
              <div>
                <p className="text-xl font-semibold">{report.incidentCount}</p>
                <p className="text-[11px] text-[color:var(--text-muted)]">Incidents</p>
              </div>
            </div>
            <table className="mt-4 w-full text-left text-[12px]">
              <thead>
                <tr className="text-[color:var(--text-muted)]">
                  <th className="py-1">Check</th>
                  <th className="py-1">Uptime</th>
                  <th className="py-1">Downtime</th>
                  <th className="py-1">Incidents</th>
                </tr>
              </thead>
              <tbody>
                {report.checks.map((c) => (
                  <tr key={c.checkId} className="border-t border-[color:var(--border-subtle)]">
                    <td className="py-1">
                      {c.name} <span className="text-[color:var(--text-muted)]">{c.project}</span>
                    </td>
                    <td className="py-1">{pct(c.uptimePercent)}</td>
                    <td className="py-1">{c.downMinutes} min</td>
                    <td className="py-1">{c.incidents}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {report.slos.length > 0 && (
              <ul className="mt-4 space-y-1 text-[12px]">
                {report.slos.map((s) => (
                  <li key={s.sloId}>
                    {s.name}: {s.objective} · {pct(s.value)}{' '}
                    <span className={s.met === false ? 'text-rose-400' : 'text-emerald-400'}>{s.met === false ? 'missed' : s.met ? 'met' : ''}</span>
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
          <SectionCard title="Incidents" description="From the first failed check to the next passing one.">
            {report.incidents.length === 0 ? (
              <p className="text-[12px] text-[color:var(--text-muted)]">No incidents this month.</p>
            ) : (
              <ul className="space-y-1 text-[12px]">
                {report.incidents.map((i, n) => (
                  <li key={n}>
                    {new Date(i.startedAt).toLocaleString()} to {i.endedAt ? new Date(i.endedAt).toLocaleString() : 'ongoing'} · {i.check} · {i.minutes} min
                    {i.reason && <span className="text-[color:var(--text-muted)]"> · {i.reason}</span>}
                  </li>
                ))}
              </ul>
            )}
          </SectionCard>
          {canSend && (
            <SectionCard title="Email the report" description="The PDF goes to the addresses you give, with your company's branding.">
              <form
                className="grid gap-2 text-[12px]"
                onSubmit={(e) => {
                  e.preventDefault();
                  void send();
                }}
              >
                <input className={monitorInputClass} placeholder="client@example.com, ops@example.com" value={to} onChange={(e) => setTo(e.target.value)} aria-label="Email addresses" />
                <textarea className={monitorInputClass} rows={3} placeholder="A note above the summary (optional)" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Note" />
                <div>
                  <button type="submit" className="btn-primary btn-primary-sm">
                    Send report
                  </button>
                </div>
              </form>
            </SectionCard>
          )}
        </>
      )}
    </div>
  );
}
