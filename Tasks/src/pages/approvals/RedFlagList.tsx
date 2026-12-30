import type { ApprovalRedFlag } from '../../lib/api';

/** The red flags a contract approval is about: clause, why, and the wording to propose (AUT-304). */
export function RedFlagList({ flags }: { flags: ApprovalRedFlag[] }) {
  if (!flags.length) return <p className="text-xs text-[color:var(--text-muted)]">The review these red flags came from is no longer kept.</p>;
  return (
    <div>
      <p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-[color:var(--text-muted)]">Red flags</p>
      <ul className="space-y-2">
        {flags.map((f, i) => (
          <li key={i} className="rounded-xl border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-sm">
            <p className="font-medium">{f.ruleTitle}{f.page ? <span className="ml-1 text-xs font-normal text-[color:var(--text-muted)]">page {f.page}</span> : null}</p>
            {f.clause && <blockquote className="mt-1 border-l-2 border-rose-400/60 pl-2 text-xs italic">{f.clause}</blockquote>}
            {f.explanation && <p className="mt-1 text-xs">{f.explanation}</p>}
            {f.fallback && <p className="mt-1 text-xs"><span className="font-medium">Suggested wording: </span>{f.fallback}</p>}
          </li>
        ))}
      </ul>
    </div>
  );
}
