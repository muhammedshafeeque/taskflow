import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { salesCopilotApi, type LeadScoreExplained } from '../../lib/api';

/** The lead's score; a click shows why (AUT-114): learned from this workspace's wins and losses, or from filled-in fields. */
export function LeadScoreWhy({ leadId, score, className }: { leadId: string; score?: number | null; className?: string }) {
  const { token } = useAuth();
  const [why, setWhy] = useState<LeadScoreExplained | null>(null);
  const [error, setError] = useState('');
  const load = async (open: boolean) => {
    if (!open || why || !token) return;
    const r = await salesCopilotApi.leadScore(leadId, token);
    if (r.success && r.data) setWhy(r.data);
    else setError(r.message ?? 'Could not load why');
  };
  return (
    <details className="relative" onToggle={(e) => void load((e.target as HTMLDetailsElement).open)}>
      <summary className={`cursor-pointer list-none text-sm font-semibold ${className ?? ''}`}>Score {why?.score ?? score ?? 0}</summary>
      <div className="absolute z-20 mt-2 w-80 space-y-2 rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-3 text-[13px] shadow-lg">
        {error && <p className="text-red-500">{error}</p>}
        {!why && !error && <p className="text-[color:var(--text-muted)]">Loading…</p>}
        {why?.source === 'learned' && (
          <>
            <p className="text-[color:var(--text-muted)]">Learned from {why.closed} closed leads; {why.baseRate}% of them were won.</p>
            {why.reasons.length ? (
              <ul className="space-y-1">
                {why.reasons.map((r) => <li key={`${r.factor}:${r.value}`} className={r.direction === 'up' ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}>{r.direction === 'up' ? '▲' : '▼'} {r.text}</li>)}
              </ul>
            ) : <p>Nothing about this lead stands out from past leads yet.</p>}
          </>
        )}
        {why?.source === 'rules' && (
          <p className="text-[color:var(--text-muted)]">Counted from the fields filled in. Once {why.needed} leads are closed as won or lost ({why.closed} so far), the score is learned from your own wins.</p>
        )}
      </div>
    </details>
  );
}
