import { useState } from 'react';
import { Link } from 'react-router-dom';
import { autopilotApi, type AutopilotMetrics } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';

const FIELD = { priority: 'Priority', queue: 'Queue', project: 'Project', level: 'Support level' };
const minutes = (m: number | null) => (m === null ? '—' : m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 6) / 10} h` : `${Math.round(m / 144) / 10} days`);
const pct = (v: number | null) => (v === null ? '—' : `${v}%`);

/** Service dashboard: what the support autopilot brings (AUT-112). Hidden until it was used. */
export default function AutopilotCard({ token }: { token: string }) {
  const [days, setDays] = useState(90);
  const [data, setData] = useState<AutopilotMetrics | null>(null);
  useLoad(`${token}|${days}`, async (active) => {
    const r = await autopilotApi.metrics(days, token);
    if (active() && r.success && r.data) setData(r.data);
  });
  if (!data || (!data.compare && !data.articles.drafted)) return null;
  const { answers, triage, articles, compare } = data;
  return (
    <section aria-label="Support autopilot" className="space-y-4 rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Support autopilot</h2>
        <select aria-label="Period" className="rounded-md border border-[color:var(--border-subtle)] bg-[color:var(--bg-page)] px-2 py-1 text-xs" value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
          <option value={365}>Last 12 months</option>
        </select>
      </div>
      <div className="grid gap-5 md:grid-cols-3">
        <div>
          <p className="text-3xl font-semibold">{pct(answers.rate)}</p>
          <p className="text-xs text-[color:var(--text-muted)]">solved without a request</p>
          <p className="mt-2 text-xs">{answers.shown} answers shown: {answers.solved} solved it, {answers.raised} sent the request anyway, {answers.left} left without saying.</p>
        </div>
        <div>
          <p className="text-3xl font-semibold">{pct(triage.accuracy)}</p>
          <p className="text-xs text-[color:var(--text-muted)]">of triage suggestions were right</p>
          <ul className="mt-2 space-y-0.5 text-xs">
            {triage.fields.filter((f) => f.suggested > 0).map((f) => <li key={f.field} className="flex justify-between gap-2"><span>{FIELD[f.field]}</span><span className="text-[color:var(--text-muted)]">{pct(f.accuracy)} · {f.suggested} suggested</span></li>)}
          </ul>
        </div>
        <div>
          <p className="text-3xl font-semibold">{articles.published}</p>
          <p className="text-xs text-[color:var(--text-muted)]">help articles published from tickets</p>
          <p className="mt-2 text-xs">{articles.drafted} drafted. {articles.waiting > 0 && <Link to="/service/kb" className="text-[color:var(--accent)] hover:underline">{articles.waiting} waiting to be checked</Link>}</p>
        </div>
      </div>
      {compare && (
        <table className="w-full text-left text-xs">
          <thead className="text-[color:var(--text-muted)]">
            <tr><th className="py-1 font-normal">Since {new Date(compare.start).toLocaleDateString()}</th><th className="font-normal">Before</th><th className="font-normal">After</th></tr>
          </thead>
          <tbody>
            <tr className="border-t border-[color:var(--border-subtle)]"><td className="py-1.5">Tickets</td><td>{compare.before.tickets}</td><td>{compare.after.tickets}</td></tr>
            <tr className="border-t border-[color:var(--border-subtle)]"><td className="py-1.5">Time to first reply (median)</td><td>{minutes(compare.before.firstResponseMinutes)}</td><td>{minutes(compare.after.firstResponseMinutes)}</td></tr>
            <tr className="border-t border-[color:var(--border-subtle)]"><td className="py-1.5">Customer rating</td><td>{compare.before.csat ?? '—'} ({compare.before.ratings})</td><td>{compare.after.csat ?? '—'} ({compare.after.ratings})</td></tr>
          </tbody>
        </table>
      )}
    </section>
  );
}
