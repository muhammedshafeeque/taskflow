import { useEffect, useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { salesCopilotApi, type CopilotStatus } from '../../lib/api';
import { btnSecondary, errorOf } from './crmFormat';

const ACTION_LABEL: Record<string, string> = {
  find_decision_maker: 'Find the decision maker', demo_decision_maker: 'Demo for the decision maker', resend_quote: 'Resend the quotation',
  restart: 'Call a quiet deal', new_close_date: 'Agree a new close date', send_quote: 'Send a quotation', case_study: 'Send a case study', next_step: 'Book the next step',
};

/** How the learned lead score and the copilot's suggestions are doing (AUT-114). */
export default function LeadScoreSection({ onError }: { onError: (m: string) => void }) {
  const { token } = useAuth();
  const [status, setStatus] = useState<CopilotStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  useEffect(() => {
    if (!token) return;
    void salesCopilotApi.status(token).then((r) => (r.success && r.data ? setStatus(r.data) : onError(errorOf(r, 'Could not load the lead score.'))));
  }, [token, onError]);

  if (!status) return null;
  const s = status.score;

  const retrain = async () => {
    setBusy(true);
    const r = await salesCopilotApi.retrain(token!);
    setBusy(false);
    if (!r.success || !r.data) return onError(errorOf(r, 'Could not retrain the lead score.'));
    setNote(r.data.usable ? `Learned from ${r.data.closed} closed leads; ${r.data.rescored} open leads have a new score.` : `${r.data.closed} closed leads so far; the score is learned from ${s.needed}.`);
    const fresh = await salesCopilotApi.status(token!);
    if (fresh.success && fresh.data) setStatus(fresh.data);
  };

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="font-semibold">Lead score</h2>
          <p className="text-xs text-[color:var(--text-muted)]">
            {s.source === 'learned'
              ? `Learned from your own ${s.closed} closed leads (${s.won} won), retrained every night.`
              : `Counted from the fields filled in until ${s.needed} leads are closed as won or lost (${s.closed} so far).`}
          </p>
        </div>
        <button type="button" className={btnSecondary} disabled={busy} onClick={() => void retrain()}>{busy ? 'Retraining…' : 'Retrain now'}</button>
      </div>
      {note && <p className="text-xs text-[color:var(--text-muted)]">{note}</p>}
      {s.quality && s.source === 'learned' && (
        <div className="text-sm space-y-1">
          {s.quality.auc != null && <p>A won lead scores above a lost one {Math.round(s.quality.auc * 100)}% of the time (checked on leads the score did not learn from).</p>}
          <table className="text-[13px]">
            <thead><tr className="text-left text-[color:var(--text-muted)]"><th className="pr-4">Score</th><th className="pr-4">Closed leads</th><th>Won</th></tr></thead>
            <tbody>{s.quality.bands.map((b) => <tr key={b.band}><td className="pr-4">{b.from}-{b.to}</td><td className="pr-4">{b.leads}</td><td>{b.winRate == null ? '—' : `${b.winRate}%`}</td></tr>)}</tbody>
          </table>
        </div>
      )}
      {status.actions.length > 0 && (
        <div className="text-sm">
          <p className="text-xs font-semibold text-[color:var(--text-muted)]">Suggested next actions taken</p>
          <ul className="text-[13px]">{status.actions.map((a) => <li key={a.key}>{ACTION_LABEL[a.key] ?? a.key}: {a.accepted} of {a.shown} shown{a.acceptRate != null ? ` (${a.acceptRate}%)` : ''}</li>)}</ul>
        </div>
      )}
    </section>
  );
}
