import { useEffect, useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../../contexts/useAuth';
import { userHasPermission } from '../../utils/permissions';
import { CUSTOMER_PERMISSIONS } from '@shared/constants/permissions';
import { absoluteApiUrl, portalAgreementsApi, type PortalAgreementDetail, type PortalAgreementSummary } from '../../lib/api';

/**
 * Portal "My agreements" (AUT-141): the organisation's contracts with status, term, renewal and notice dates,
 * SLA targets, hours used this period and before, the signed copy and the invoices. A renewal or change can be
 * asked for here; it goes to the account manager.
 */

const STATUS: Record<string, string> = { active: 'Active', expired: 'Expired', cancelled: 'Cancelled' };
const PRIORITY: Record<string, string> = { urgent: 'Urgent', high: 'High', medium: 'Medium', low: 'Low' };
const INVOICE: Record<string, string> = { sent: 'Due', overdue: 'Overdue', paid: 'Paid' };
const OBLIGATION: Record<string, string> = { upcoming: 'Upcoming', due_soon: 'Due soon', missed: 'Missed', done: 'Done' };

function monthName(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function day(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function money(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
  } catch {
    return `${currency} ${amount.toFixed(2)}`;
  }
}

function duration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = minutes / 60;
  if (h < 48) return `${Number.isInteger(h) ? h : h.toFixed(1)} h`;
  return `${Math.round(h / 24)} days`;
}

function href(url: string): string {
  return url.startsWith('http') ? url : absoluteApiUrl(url.replace(/^\/api/, ''));
}

function Badge({ children }: { children: ReactNode }) {
  return <span className="rounded-full border border-[color:var(--border-subtle)] px-2.5 py-0.5 text-xs">{children}</span>;
}

function KeyDates({ a }: { a: PortalAgreementSummary }) {
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-4">
      <div>
        <dt className="text-xs text-[color:var(--text-muted)]">Term</dt>
        <dd>
          {day(a.startDate)} to {a.endDate ? day(a.endDate) : 'open-ended'}
        </dd>
      </div>
      <div>
        <dt className="text-xs text-[color:var(--text-muted)]">Renewal</dt>
        <dd>
          {day(a.renewalDate)}
          {a.autoRenew ? ' (renews automatically)' : ''}
        </dd>
      </div>
      <div>
        <dt className="text-xs text-[color:var(--text-muted)]">Notice by</dt>
        <dd>{a.noticeDeadline ? day(a.noticeDeadline) : 'No notice period'}</dd>
      </div>
      <div>
        <dt className="text-xs text-[color:var(--text-muted)]">Value</dt>
        <dd>
          {money(a.value, a.currency)}
          {a.billingCycle !== 'one_time' ? ` · billed ${a.billingCycle}` : ''}
        </dd>
      </div>
    </dl>
  );
}

function Hours({ hours, history }: { hours: NonNullable<PortalAgreementSummary['hours']>; history: boolean }) {
  const top = Math.max(hours.included, ...hours.history.map((h) => h.used), 1);
  return (
    <section className="space-y-2" aria-label="Hours">
      <p className="text-sm">
        <strong>{hours.remaining} h left</strong> of {hours.included} h this period ({hours.used} h used, {day(hours.periodStart)} to{' '}
        {hours.periodEnd ? day(hours.periodEnd) : 'now'})
      </p>
      <div className="h-2 w-full overflow-hidden rounded-full bg-[color:var(--bg-muted,rgba(127,127,127,0.15))]">
        <div
          className={`h-full ${hours.percentUsed >= 100 ? 'bg-rose-500' : hours.percentUsed >= 80 ? 'bg-amber-500' : 'bg-emerald-500'}`}
          style={{ width: `${Math.min(100, hours.percentUsed)}%` }}
        />
      </div>
      {history && hours.history.length > 1 && (
        <ul className="space-y-1 pt-2" aria-label="Hours used by period">
          {hours.history.map((h) => (
            <li key={h.periodStart} className="flex items-center gap-3 text-xs">
              <span className="w-24 shrink-0 text-[color:var(--text-muted)]">{day(h.periodStart)}</span>
              <span className="h-2 rounded bg-[color:var(--accent)]" style={{ width: `${Math.max(2, (h.used / top) * 60)}%` }} />
              <span>{h.used} h</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Sla({ sla }: { sla: NonNullable<PortalAgreementSummary['sla']> }) {
  return (
    <section aria-label="Service levels">
      <h3 className="text-sm font-semibold">Service levels: {sla.name}</h3>
      <table className="mt-1 w-full max-w-md text-sm">
        <thead className="text-xs text-[color:var(--text-muted)]">
          <tr>
            <th className="py-1 text-left font-normal">Priority</th>
            <th className="py-1 text-left font-normal">First response</th>
            <th className="py-1 text-left font-normal">Resolution</th>
          </tr>
        </thead>
        <tbody>
          {sla.targets.map((t) => (
            <tr key={t.priority}>
              <td className="py-0.5">{PRIORITY[t.priority] ?? t.priority}</td>
              <td className="py-0.5">{duration(t.firstResponseMinutes)}</td>
              <td className="py-0.5">{duration(t.resolutionMinutes)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function RequestBox({ agreement, token }: { agreement: PortalAgreementDetail; token: string }) {
  const [type, setType] = useState<'renewal' | 'change' | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState('');
  const [error, setError] = useState('');

  async function send() {
    if (!type) return;
    setBusy(true);
    setError('');
    const r = await portalAgreementsApi.request(agreement._id, { type, message: message.trim() }, token);
    setBusy(false);
    if (r.success) {
      setDone(type === 'renewal' ? 'We’ve asked your account manager about the renewal.' : 'We’ve sent your change request to your account manager.');
      setType(null);
      setMessage('');
    } else setError(r.message ?? 'Something went wrong');
  }

  if (done) return <p className="text-sm text-emerald-600">{done}</p>;
  return (
    <section className="space-y-2 border-t border-[color:var(--border-subtle)] pt-3">
      {type ? (
        <>
          <textarea
            className="w-full rounded-lg border border-[color:var(--border-subtle)] bg-transparent px-3 py-2 text-sm"
            rows={3}
            placeholder={type === 'renewal' ? 'Anything we should know about the renewal (optional)' : 'What would you like to change?'}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            aria-label="Your message"
          />
          {error && <p className="text-sm text-red-400" role="alert">{error}</p>}
          <div className="flex gap-2">
            <button type="button" className="btn-primary rounded-lg px-3 py-1.5 text-sm" disabled={busy || (type === 'change' && message.trim().length < 5)} onClick={() => void send()}>
              Send request
            </button>
            <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setType(null)}>
              Back
            </button>
          </div>
        </>
      ) : (
        <div className="flex flex-wrap gap-2">
          {agreement.status !== 'cancelled' && (
            <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setType('renewal')}>
              Ask about renewal
            </button>
          )}
          <button type="button" className="btn-secondary rounded-lg px-3 py-1.5 text-sm" onClick={() => setType('change')}>
            Request a change
          </button>
        </div>
      )}
    </section>
  );
}

/** SLA reports worth showing, newest first: months with tickets due or a credit (AUT-303). */
export function slaMonthsShown(reports: PortalAgreementDetail['slaReports']) {
  return [...(reports ?? [])].reverse().filter((r) => r.tickets > 0 || r.creditAmount > 0);
}

function Detail({ a, token, canRequest }: { a: PortalAgreementDetail; token: string; canRequest: boolean }) {
  const slaMonths = slaMonthsShown(a.slaReports);
  return (
    <article className="space-y-5 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="text-base font-semibold">{a.title}</h2>
        <Badge>{STATUS[a.status] ?? a.status}</Badge>
      </div>
      <KeyDates a={a} />
      {a.hours && <Hours hours={a.hours} history />}
      {a.sla && <Sla sla={a.sla} />}
      <section>
        <h3 className="text-sm font-semibold">Documents</h3>
        {a.documents.length ? (
          <ul className="mt-1 space-y-1 text-sm">
            {a.documents.map((d) => (
              <li key={d.url}>
                <a href={href(d.url)} target="_blank" rel="noreferrer" className="text-[color:var(--accent)] hover:underline">
                  {d.label}: {d.originalName}
                </a>
                {d.version ? <span className="text-[color:var(--text-muted)]"> (version {d.version})</span> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-[color:var(--text-muted)]">No signed copy yet.</p>
        )}
      </section>
      <section>
        <h3 className="text-sm font-semibold">Invoices</h3>
        {a.invoices.length ? (
          <table className="mt-1 w-full text-sm">
            <thead className="text-xs text-[color:var(--text-muted)]">
              <tr>
                <th className="py-1 text-left font-normal">Invoice</th>
                <th className="py-1 text-left font-normal">Date</th>
                <th className="py-1 text-right font-normal">Total</th>
                <th className="py-1 text-right font-normal">Left to pay</th>
                <th className="py-1 text-left font-normal pl-3">Status</th>
              </tr>
            </thead>
            <tbody>
              {a.invoices.map((i) => (
                <tr key={i._id}>
                  <td className="py-0.5">{i.number}</td>
                  <td className="py-0.5">{day(i.issueDate)}</td>
                  <td className="py-0.5 text-right">{money(i.total, i.currency)}</td>
                  <td className="py-0.5 text-right">{money(i.balance, i.currency)}</td>
                  <td className="py-0.5 pl-3">
                    {INVOICE[i.status] ?? i.status}
                    {i.status !== 'paid' && i.dueDate ? ` by ${day(i.dueDate)}` : ''}
                    {i.payUrl && (
                      <a href={i.payUrl} target="_blank" rel="noreferrer" className="ml-2 text-[color:var(--accent)] hover:underline">
                        Pay
                      </a>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="text-sm text-[color:var(--text-muted)]">No invoices yet.</p>
        )}
      </section>
      {a.obligations && a.obligations.length > 0 && (
        <section>
          <h3 className="text-sm font-semibold">What each side promised</h3>
          <ul className="mt-1 space-y-1 text-sm" aria-label="Obligations">
            {a.obligations.map((o) => (
              <li key={o._id} className="flex flex-wrap justify-between gap-2">
                <span>
                  {o.title} <span className="text-[color:var(--text-muted)]">· {o.party === 'us' ? 'from us' : 'from you'}</span>
                </span>
                <span className="text-xs text-[color:var(--text-muted)]">
                  {OBLIGATION[o.state] ?? o.state}
                  {o.state !== 'done' ? ` · due ${day(o.dueDate)}` : ''}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {slaMonths.length > 0 && (
        <section aria-label="SLA report">
          <h3 className="text-sm font-semibold">Service level report</h3>
          <p className="text-xs text-[color:var(--text-muted)]">The past year, newest first. Months with no tickets due are left out.</p>
          <ul className="mt-1 space-y-1 text-sm">
            {slaMonths.map((r) => (
              <li key={r.month}>
                <span className="font-medium">{monthName(r.month)}</span>
                {r.ended ? '' : ' (so far)'}: {r.tickets} ticket{r.tickets === 1 ? '' : 's'} due, {r.breaches.length} missed the target
                {r.creditAmount > 0 ? `, service credit ${money(r.creditAmount, r.currency)}${r.creditStatus === 'applied' ? ' (credited)' : ''}` : ''}
              </li>
            ))}
          </ul>
        </section>
      )}
      {canRequest && <RequestBox agreement={a} token={token} />}
    </article>
  );
}

export default function PortalMyAgreements() {
  const { id } = useParams<{ id?: string }>();
  const { token, user } = useAuth();
  const [list, setList] = useState<PortalAgreementSummary[] | null>(null);
  const [detail, setDetail] = useState<PortalAgreementDetail | null>(null);
  const [error, setError] = useState('');
  const canRequest = Boolean(user?.isOrgAdmin || userHasPermission(user?.customerPermissions ?? [], CUSTOMER_PERMISSIONS.CONTRACT.CONTRACT.REQUEST));

  useEffect(() => {
    if (!token) return;
    let active = true;
    setError('');
    if (id) {
      setDetail(null);
      void portalAgreementsApi.get(id, token).then((r) => {
        if (!active) return;
        if (r.success && r.data) setDetail(r.data);
        else setError(r.message ?? 'Could not load this agreement');
      });
    } else {
      void portalAgreementsApi.list(token).then((r) => {
        if (!active) return;
        if (r.success && r.data) setList(r.data);
        else setError(r.message ?? 'Could not load your agreements');
      });
    }
    return () => {
      active = false;
    };
  }, [token, id]);

  return (
    <div className="p-4 md:p-8 animate-fade-in space-y-6 max-w-4xl">
      <div>
        {id && (
          <Link to="/portal/my-agreements" className="text-xs text-[color:var(--accent)] hover:underline">
            ← All agreements
          </Link>
        )}
        <h1 className="text-xl font-semibold">My agreements</h1>
        <p className="text-sm text-[color:var(--text-muted)] mt-1">Your contracts with us: dates, hours, service levels and invoices.</p>
      </div>
      {error ? (
        <div className="rounded-xl border border-red-500/30 bg-red-500/10 p-6 text-sm text-red-400">{error}</div>
      ) : id ? (
        detail ? <Detail a={detail} token={token!} canRequest={canRequest} /> : <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
      ) : list === null ? (
        <p className="text-sm text-[color:var(--text-muted)]">Loading…</p>
      ) : list.length === 0 ? (
        <div className="rounded-xl border border-[color:var(--border-subtle)] p-12 text-center text-sm text-[color:var(--text-muted)]">No agreements yet.</div>
      ) : (
        list.map((a) => (
          <article key={a._id} className="space-y-3 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <Link to={`/portal/my-agreements/${a._id}`} className="text-base font-semibold hover:underline">
                {a.title}
              </Link>
              <Badge>{STATUS[a.status] ?? a.status}</Badge>
            </div>
            <KeyDates a={a} />
            {a.hours && <Hours hours={a.hours} history={false} />}
            {a.sla && <p className="text-sm text-[color:var(--text-muted)]">Service levels: {a.sla.name}</p>}
          </article>
        ))
      )}
    </div>
  );
}
