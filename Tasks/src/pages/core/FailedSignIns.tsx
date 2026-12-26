import { useEffect, useState } from 'react';
import { api } from '../../lib/api';

type Row = { userId: string; name: string; email: string; count: number; lastAt: string; lastIp: string | null; lastBrowser: string | null; reasons: string[] };

const REASON: Record<string, string> = {
  wrong_password: 'wrong password',
  wrong_two_factor_code: 'wrong code',
  account_disabled: 'account disabled',
  oauth_failed: 'single sign-on failed',
};

/** Core → Security (AUT-178): who in this workspace had failed sign-ins in the last 7 days. */
export default function FailedSignIns({ token }: { token: string }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  useEffect(() => {
    void api.get<Row[]>('/core/security/failed-sign-ins?days=7', token).then((r) => setRows(r.success ? (r.data ?? []) : []));
  }, [token]);
  if (rows === null) return null;
  return (
    <div className="rounded-xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-2">
      <h3 className="text-sm font-medium">Failed sign-ins, last 7 days</h3>
      {rows.length === 0 ? (
        <p className="text-sm text-[color:var(--text-muted)]">No failed sign-ins.</p>
      ) : (
        <ul className="divide-y divide-[color:var(--border-subtle)] text-sm">
          {rows.map((r) => (
            <li key={r.userId} className="flex flex-wrap items-baseline justify-between gap-2 py-2">
              <span>
                <span className="font-medium">{r.name}</span> <span className="text-[color:var(--text-muted)]">{r.email}</span>
              </span>
              <span className="text-xs text-[color:var(--text-muted)]">
                {r.count} failed · {r.reasons.map((x) => REASON[x] ?? x.replace(/_/g, ' ')).join(', ')} · last {new Date(r.lastAt).toLocaleString()}
                {r.lastIp ? ` from ${r.lastIp}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
