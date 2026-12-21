import { useState } from 'react';
import { useAuth } from '../../contexts/useAuth';
import { releaseNotesApi, type PortalReleaseNote } from '../../lib/api';
import { useLoad } from '../../lib/useLoad';
import { fmtDate } from '../../components/crudFormat';
import { ReleaseNotesMarkdownBody } from '../../components/ReleaseNotesMarkdown';

/** What's new in each release of the customer's projects, and what it fixed for them (AUT-118). */
export default function PortalReleaseNotes() {
  const { token } = useAuth();
  const [rows, setRows] = useState<PortalReleaseNote[]>([]);
  const [error, setError] = useState('');
  const { loading } = useLoad(token ?? null, async (active) => {
    const r = await releaseNotesApi.portal(token!);
    if (!active()) return;
    if (r.success) setRows(r.data ?? []);
    else setError(r.message ?? 'Failed to load');
  });
  return (
    <div className="p-4 md:p-8 max-w-3xl space-y-4">
      <h1 className="text-xl font-semibold">Release notes</h1>
      {error && <p className="text-sm text-rose-500">{error}</p>}
      {!loading && rows.length === 0 && !error && <p className="text-sm text-[color:var(--text-muted)]">No release notes have been published yet.</p>}
      {rows.map((n) => (
        <article key={n.id} className="rounded-2xl border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-5 space-y-3">
          <header className="flex flex-wrap items-baseline gap-2">
            <span className="font-semibold">
              {n.project} {n.version}
            </span>
            {n.environment && <span className="text-xs text-[color:var(--text-muted)]">{n.environment}</span>}
            <span className="ml-auto text-[11px] text-[color:var(--text-muted)]">{fmtDate(n.publishedAt)}</span>
          </header>
          {(n.forYou.fixed.length > 0 || n.forYou.delivered.length > 0) && (
            <section className="rounded-xl bg-emerald-500/10 p-3 text-sm">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-300">For you</h3>
              <ul className="mt-1 list-disc pl-5">
                {n.forYou.fixed.map((f, i) => (
                  <li key={`f${i}`}>
                    Fixed: {f.subject}, which you reported on {fmtDate(f.reportedAt)}
                  </li>
                ))}
                {n.forYou.delivered.map((d) => (
                  <li key={d.key}>
                    Delivers {d.key} {d.title}, which you signed off
                  </li>
                ))}
              </ul>
            </section>
          )}
          <ReleaseNotesMarkdownBody notes={n.notes} />
        </article>
      ))}
    </div>
  );
}
